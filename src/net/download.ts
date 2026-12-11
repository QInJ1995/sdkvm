import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { httpFetch } from './http.js';
import { SdkvmError } from '../util/errors.js';
import { renameWithRetry } from '../util/rename.js';

/** 下载流上累计的摘要算法。sha1 只在校验旁路降级后对已落盘文件补算。 */
export type DownloadHash = 'sha256' | 'sha512';

export interface DownloadResult {
  file: string;
  /** 下载时累计的摘要，算法见 algorithm */
  digest: string;
  algorithm: DownloadHash;
  /**
   * algorithm 为 sha256 时与 digest 相同。
   * sha512 下载不算 sha256，此字段为空，调用方用 digest。
   */
  sha256: string;
  bytes: number;
  /** 服务端声明的 content-length（压缩传输或缺失时为 null） */
  total: number | null;
}

/** 流式下载到 .part（边下边算 sha256），完成后原子 rename。
 * 超时语义是「空闲」而非总时长：每个 chunk 刷新计时器，避免大归档（Flutter ~2GB）被总时长掐断。 */
const IDLE_TIMEOUT_MS = 60_000;

/** 写盘失败或 destroy 进行中的回调会在 WriteStream 上 emit error。没人听就会变成未处理错误，把进程打崩。 */
function watchWriteStream(out: fs.WriteStream): { error: () => Error | null } {
  let streamError: Error | null = null;
  out.on('error', (err: Error) => {
    streamError ??= err;
  });
  return { error: () => streamError };
}

/**
 * 背压时等 drain。磁盘错误会先 destroy 写流且不再发 drain，只等 drain 会一直挂住。
 */
function waitForDrain(out: fs.WriteStream, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abortReason = (): Error =>
      signal.reason instanceof Error ? signal.reason : new Error('aborted');
    if (signal.aborted) {
      reject(abortReason());
      return;
    }
    if (out.destroyed || out.closed) {
      reject(new Error('write stream closed before drain'));
      return;
    }
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      out.off('drain', onDrain);
      out.off('error', onError);
      out.off('close', onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('write stream closed before drain'));
    };
    const onAbort = () => {
      cleanup();
      reject(abortReason());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    out.once('drain', onDrain);
    out.once('error', onError);
    out.once('close', onClose);
  });
}

/** 底层 open(2)/close 卡死（NFS/SMB/FIFO）时 'close' 永远不来。
 *  有界等待后强制 destroy 放行，让清理路径（rm .part）能继续。 */
const CLOSE_TIMEOUT_MS = 15_000;

async function closeWriteStream(out: fs.WriteStream): Promise<void> {
  if (out.closed) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      out.destroy();
      resolve();
    }, CLOSE_TIMEOUT_MS);
    out.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    if (!out.destroyed) out.destroy();
  });
}

export async function downloadFile(
  url: string,
  destFile: string,
  onProgress?: (bytes: number, total: number | null) => void,
  algorithm: DownloadHash = 'sha256',
): Promise<DownloadResult> {
  // .part 带进程号：下载在锁外进行，同 URL 并发下载各写各的临时文件，
  // 完成时各自原子 rename 到 dest（同 URL 内容相同，先后覆盖无害）
  const partFile = `${destFile}.tmp-${process.pid}.part`;
  // Maven 的官方旁路是 sha512。下载时按目标算法累计，避免落盘后再把归档整份读一遍。
  const hash = crypto.createHash(algorithm);
  const out = fs.createWriteStream(partFile);
  const stream = watchWriteStream(out);
  let bytes = 0;
  let total: number | null = null;
  let encoded = false;
  let stalled = false;
  const ac = new AbortController();
  // 空闲计时从响应头到达后才开始。429 的 Retry-After 发生在 httpFetch 内部，
  // 若此刻就计时，退避还没结束就会被误判成断流。连接阶段由 httpFetch 的每次尝试超时兜住。
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armIdle = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      ac.abort();
    }, IDLE_TIMEOUT_MS);
  };

  const throwIfStreamError = (): void => {
    const err = stream.error();
    if (err) throw err;
  };

  try {
    // 显式 identity：部分 CDN 边缘会对归档做透明 gzip，解压后字节数与 content-length 不可比
    const res = await httpFetch(url, {
      signal: ac.signal,
      headers: { 'accept-encoding': 'identity' },
    });
    armIdle();
    total = Number(res.headers.get('content-length')) || null;
    // identity / 缺省表示未压缩，必须核对 content-length。
    // 只有真实压缩（gzip/br/deflate，undici 会解压）才让长度与声明值不可比。
    encoded = isCompressedEncoding(res.headers.get('content-encoding'));
    if (!res.body) throw new SdkvmError(`Empty response body: ${url}`);
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      armIdle();
      throwIfStreamError();
      // Node fetch / undici 会复用 body 缓冲区；fs.write 在回调返回前仍持有这块内存。
      // 不拷贝的话，下一块数据会在写盘完成前覆盖上一块，归档和摘要一起坏掉。
      const data = Buffer.from(chunk);
      hash.update(data);
      bytes += data.length;
      if (!out.write(data)) {
        await waitForDrain(out, ac.signal);
        // 背压等待期间收不到 chunk，计时器会空转误报"无数据"——drain 回来即刷新
        armIdle();
      }
      throwIfStreamError();
      // 压缩后的 content-length 不是解压体大小，拿来当进度分母会提前停在 100%
      onProgress?.(bytes, encoded ? null : total);
    }
    throwIfStreamError();
    await new Promise<void>((resolve, reject) => {
      // end 回调同样可能因底层句柄卡死而不来（closeWriteStream 同理），有界等待
      const flushTimer = setTimeout(
        () => reject(new SdkvmError('Timed out flushing the download to disk', { hint: url })),
        CLOSE_TIMEOUT_MS,
      );
      out.end((err?: Error | null) => {
        clearTimeout(flushTimer);
        if (err) reject(err);
        else resolve();
      });
    });
  } catch (err) {
    // 停掉还在推的响应体，避免失败后连接挂到对端超时
    ac.abort();
    // destroy 会让还在飞的 write 回调发出 ERR_STREAM_DESTROYED；上面的 error 监听负责接住
    await closeWriteStream(out);
    try {
      fs.rmSync(partFile, { force: true });
    } catch {
      // Windows 上句柄仍被卡死的流占用时删不掉：留给安装时的按龄清扫
    }
    if (stalled) {
      throw new SdkvmError(`Download stalled: no data for ${IDLE_TIMEOUT_MS / 1000}s (${bytes} bytes so far)`, {
        hint: url,
      });
    }
    if (err instanceof SdkvmError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SdkvmError(`Download failed after ${bytes} bytes: ${detail}`, { hint: url });
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (bytes === 0 || (total !== null && !encoded && bytes !== total)) {
    // 清理失败不能盖掉真正的失败原因（Windows 上杀软可能正锁着 .part）：
    // 与上面 catch 路径一致吞掉，残留交给安装时的按龄清扫
    try {
      fs.rmSync(partFile, { force: true });
    } catch {
      // 留给安装时的按龄清扫
    }
    throw new SdkvmError(
      bytes === 0 ? `Download incomplete: 0 bytes` : `Download incomplete: ${bytes}/${total} bytes`,
      { hint: url },
    );
  }
  // 与安装目录落位一致：Windows 上杀毒可能短暂锁住刚写完的 .part
  await renameWithRetry(partFile, destFile);
  const digest = hash.digest('hex');
  return {
    file: destFile,
    digest,
    algorithm,
    sha256: algorithm === 'sha256' ? digest : '',
    bytes,
    // 压缩正文的 content-length 是压缩后大小，不能证明解压结果完整
    total: encoded ? null : total,
  };
}

/** `identity` 和缺省都表示正文未压缩。其余编码（gzip/br/deflate）由客户端解压，不能拿 content-length 比字节数。 */
function isCompressedEncoding(value: string | null): boolean {
  if (!value) return false;
  return value
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .some((part) => part !== '' && part !== 'identity');
}

export function cacheFileName(url: string): string {
  const safe = path.basename(new URL(url).pathname).replace(/[^\w.+-]/g, '_');
  return safe || `download-${Date.now()}`;
}
