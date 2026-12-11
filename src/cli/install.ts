import fs from 'node:fs';
import path from 'node:path';
import { detectPlatform, type Platform } from '../core/platform.js';
import { loadConfig } from '../core/config.js';
import { withLock, isProcessAlive } from '../core/lock.js';
import { listInstalled } from '../core/registry.js';
import { ensureLayout, paths } from '../core/paths.js';
import { envGet } from '../core/env.js';
import { getSdkType } from '../sdk/index.js';
import type { SdkTypeId } from '../sdk/types.js';
import { getVendor, resolveVendorId } from '../vendor/index.js';
import { applyMirrorDetail, MIRROR_REWRITE_VENDORS } from '../vendor/mirror.js';
import { parseMirrorRootUrl } from './mirror-presets.js';
import { downloadFile, cacheFileName } from '../net/download.js';
import { HttpError } from '../net/http.js';
import { preflightChecksum, verifyChecksum } from '../net/checksum.js';
import { extractArchive, tmpExtractDir } from '../fs/extract.js';
import { assertInstallerPrefix, runSilentInstaller } from '../fs/installer.js';
import { assertContained, normalizeExtracted } from '../fs/layout.js';
import { SdkvmError } from '../util/errors.js';
import { renameWithRetry } from '../util/rename.js';
import { log } from '../ui/log.js';
import { createProgress } from '../ui/progress.js';
import type { SdkVersion } from '../core/version.js';
import { cmdPath } from './cmdname.js';

/** 变更阶段的锁等待预算：等另一个安装/卸载的换位收尾（秒级），
 *  远好过下载几百 MB 后发现锁被占、整次下载作废 */
const LOCK_WAIT_MS = 60_000;

/**
 * 安装成功后提示的 `use` 参数。
 * java/node 用 major；go 以及稳定的 flutter/maven/python 用 minor 线。
 * 预发布只能写完整版本：`use 3.14` / `use 4.0` 会跳过它，或切到同线的正式版。
 * miniconda 同一条 minor 线上有多个 Python，也写完整版本。
 */
export function installUseHint(type: SdkTypeId, version: SdkVersion): string {
  const sdk = getSdkType(type);
  if (version.extra && (type === 'python' || type === 'maven' || type === 'flutter')) {
    return sdk.formatVersion(version);
  }
  if (type === 'miniconda') return sdk.formatVersion(version);
  if (type === 'java' || type === 'node') return String(version.major);
  return `${version.major}.${version.minor}`;
}

/**
 * 安装成功后的 use 提示。java/node 的 `use <major>` 会选中该 major 下最新的已装版本；
 * 刚装的不是最新（之前装过更新的）时退回完整版本号，避免提示把用户切到别的版本。
 */
export function refinedUseHint(type: SdkTypeId, version: SdkVersion, hint: string): string {
  if (type !== 'java' && type !== 'node') return hint;
  const sdk = getSdkType(type);
  // `use <major>` 不带 vendor 前缀：跨 vendor 取该 major 最新。任何更新的已装版本都会让提示切走，
  // 此时给带 vendor 的完整规格才指得回刚装的这份
  const newerPeer = listInstalled(type).some(
    (j) => j.version.major === version.major && sdk.compareVersions(j.version, version) > 0,
  );
  return newerPeer ? `${version.vendor}-${sdk.formatVersion(version)}` : hint;
}

/** 持锁期间删整棵安装目录。同步 rm 堵住事件循环后心跳停掉，5 分钟锁会被抢走。 */
function rmTree(target: string): Promise<void> {
  return fs.promises.rm(target, { recursive: true, force: true });
}

/** 安装已就位后清理备份失败不应让这次安装报失败 */
async function removeBackupQuietly(bak: string): Promise<void> {
  try {
    await rmTree(bak);
  } catch (err) {
    log.warn(
      `installed, but could not remove the old backup ${bak}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** 安装到达 finalDir 的方式，恢复语义不同：
 *  installer（sh/exe 直接写 finalDir）中断后 finalDir 一律是半成品；
 *  archive（tmp 解压后单次原子 rename 换位）换位完成后 finalDir 就是完好的新安装 */
type InstallMode = 'installer' | 'archive';

/** 写 .incomplete 标记。内容记录"当时是否移走了旧目录"与安装方式：恢复时据此区分
 *  finalDir 是半成品（新装）还是从未被动过的旧安装（换位前被中断）。 */
function writeIncompleteMarker(incomplete: string, replacing: boolean, mode: InstallMode): void {
  fs.writeFileSync(incomplete, JSON.stringify({ startedAt: Date.now(), replacing, mode }));
}

/** 安装成功后撤下标记。先把标记改写成 settled:true，再尝试删除。
 *  删文件可能被杀软拒绝，但覆盖通常还能成功：恢复路径看到 settled 就只清标记、不回滚。
 *  若连覆盖也失败，降级尝试直接删——删掉后 registry 同样可见。 */
function settleMarkerQuietly(incomplete: string, mode: InstallMode): void {
  try {
    fs.writeFileSync(incomplete, JSON.stringify({ startedAt: Date.now(), replacing: true, mode, settled: true }));
  } catch (err) {
    log.warn(`could not mark ${incomplete} settled: ${(err as Error).message}`);
    // 写 settled 失败时仍尽量删掉进行中标记，避免完好安装被 registry 永久隐藏
    try {
      fs.rmSync(incomplete, { force: true });
    } catch {
      // 删也失败：只能留下，下次恢复再认
    }
    return;
  }
  try {
    fs.rmSync(incomplete, { force: true });
  } catch {
    // settled 标记留在盘上：registry 仍把它视为已安装
  }
}

/** 安装器成功收尾戳：只在 runSilentInstaller + normalize 都通过后写入。
 *  恢复时认这个戳，不认裸 bin——安装器中途被杀时 conda 往往已落盘但环境不完整。 */
const INSTALLER_OK_STAMP = '.sdkvm-installed';

function writeInstallerOkStamp(finalDir: string): void {
  fs.writeFileSync(path.join(finalDir, INSTALLER_OK_STAMP), `${Date.now()}\n`);
}

function installerOkStampPresent(finalDir: string): boolean {
  try {
    return fs.existsSync(path.join(finalDir, INSTALLER_OK_STAMP));
  } catch {
    return false;
  }
}

/**
 * 处理被硬中断（kill -9/断电）的安装：安装器直接写 finalDir、归档换位也可能停在半途，
 * 半成品目录会被 existsSync 误判成"已安装"。按 .incomplete 标记恢复 .bak 里的旧安装
 * 或清掉半成品；标记缺失时把 finalDir 原样保留（宁可信其完好）。
 */
async function recoverInterrupted(finalDir: string, type: SdkTypeId): Promise<void> {
  const incomplete = `${finalDir}.incomplete`;
  if (!fs.existsSync(incomplete)) return;
  const bak = `${finalDir}.bak`;
  const name = path.basename(finalDir);
  // 新格式标记带 replacing/mode；纯时间戳的旧格式无法判断语义，按保守路径处理
  let replacing = false;
  let mode: InstallMode | null = null;
  let settled = false;
  let legacy = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(incomplete, 'utf8')) as {
      replacing?: unknown;
      mode?: unknown;
      settled?: unknown;
    };
    if (parsed && typeof parsed === 'object' && typeof parsed.replacing === 'boolean') {
      replacing = parsed.replacing;
      legacy = false;
      if (parsed.mode === 'installer' || parsed.mode === 'archive') mode = parsed.mode;
      settled = parsed.settled === true;
    }
  } catch {
    // 保留 legacy 判定
  }
  try {
    if (settled) {
      // 上次安装其实成功了，只是标记删不掉：finalDir 完好，只清残留
      settleMarkerQuietly(incomplete, mode ?? 'archive');
      await removeBackupQuietly(bak);
      return;
    }
    // 凡是"保留 finalDir 可见"的分支，标记必须先 settled 再删：
    // 裸 rm 被杀软拒绝时，未 settled 的 .incomplete 会让 registry 继续把完好安装藏起来
    let keepVisible = false;
    if (fs.existsSync(bak)) {
      if (mode === 'archive' && fs.existsSync(finalDir)) {
        // 归档换位是一次原子 rename：finalDir 在即新装已完整落位，
        // 中断只发生在收尾清理。保留新装、清掉 bak
        log.warn(`an earlier install of ${name} had completed; kept it and dropped the leftover backup`);
        await removeBackupQuietly(bak);
        keepVisible = true;
      } else if (mode === 'installer' && installerOkStampPresent(finalDir)) {
        // 成功戳在：installer 已完整收尾，只是 settle 标记没清掉
        log.warn(`an earlier installer run of ${name} had finished; kept it and dropped the leftover backup`);
        await removeBackupQuietly(bak);
        keepVisible = true;
      } else {
        // installer 无成功戳（半成品）或其它失败：有 bak 时优先回滚旧好安装
        await rmTree(finalDir);
        fs.renameSync(bak, finalDir);
        log.warn(`recovered the previous ${name} after an interrupted install`);
        // 回滚后的旧装同样必须对 registry 可见
        keepVisible = true;
      }
    } else if (mode === 'installer' && fs.existsSync(finalDir) && installerOkStampPresent(finalDir)) {
      // 首次 installer（无 bak）在成功戳写入之后、settle 之前被打断：保留完好新装
      log.warn(`an earlier installer run of ${name} had finished; kept the installed directory`);
      keepVisible = true;
    } else if (fs.existsSync(finalDir) && (replacing || legacy)) {
      // 换位从未发生（或旧格式无法判断）：finalDir 是完好的旧版本，只清标记
      log.warn(`an earlier install of ${name} was interrupted before it made changes; kept the existing directory`);
      keepVisible = true;
    } else {
      await rmTree(finalDir);
      log.warn(`removed the interrupted install of ${name}; reinstalling`);
    }
    if (keepVisible) {
      // settled 后再删：删失败时 registry 仍认 settled，不会把完好安装藏起来
      settleMarkerQuietly(incomplete, mode ?? 'archive');
    } else {
      try {
        fs.rmSync(incomplete, { force: true });
      } catch {
        // 半成品已删、标记留着：下次扫到无 finalDir 的标记会再走清理
      }
    }
  } catch (err) {
    log.warn(`could not clean up the interrupted install of ${name}: ${(err as Error).message}`);
  }
}

/** 安装失败后按实际落盘状态决定 .incomplete 标记的去留：只有仍需下次恢复的残留才保留。
 *  标记多留一刻，registry 就把完好的安装多隐藏一刻，还会被下次 recoverInterrupted 当半成品删掉。 */
function settleIncompleteMarker(
  finalDir: string,
  incomplete: string,
  bak: string,
  existed: boolean,
  moved: boolean,
): void {
  // 旧版本完好：换位从未发生，或回滚已成功
  const finalDirGood = existed && (!moved || (fs.existsSync(finalDir) && !fs.existsSync(bak)));
  const allGone = !fs.existsSync(finalDir) && !fs.existsSync(bak);
  if (finalDirGood || allGone) {
    try {
      fs.rmSync(incomplete, { force: true });
    } catch {
      // 删不掉只能留下，下次恢复时清理
    }
  }
}

/** 该类型安装根下是否还有待 recover 的 .incomplete / 孤儿 .bak（只读探测，供早退前判断） */
export function hasInterruptedResidue(type: SdkTypeId): boolean {
  const root = paths.sdks(type);
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return false;
  }
  for (const name of names) {
    if (name.endsWith('.incomplete')) return true;
    if (!name.endsWith('.bak')) continue;
    const finalDir = path.join(root, name.slice(0, -'.bak'.length));
    if (!fs.existsSync(finalDir) && !fs.existsSync(`${finalDir}.incomplete`)) return true;
  }
  return false;
}

/**
 * 清扫该类型安装根目录里的硬中断残留：逐个恢复带 .incomplete 标记的半成品，
 * 换回没有任何归属的孤儿 .bak（标记与 finalDir 都不在——上次换位刚改一半就没了）。
 */
export async function recoverInterruptedInstalls(type: SdkTypeId): Promise<void> {
  const root = paths.sdks(type);
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return; // 该类型还没有安装目录
  }
  for (const name of names) {
    if (name.endsWith('.incomplete')) {
      await recoverInterrupted(path.join(root, name.slice(0, -'.incomplete'.length)), type);
    }
  }
  for (const name of names) {
    if (!name.endsWith('.bak')) continue;
    const finalDir = path.join(root, name.slice(0, -'.bak'.length));
    // 标记在 → 上面一轮已处理；finalDir 在 → 上次换位其实成功了，只是 bak 没清掉
    if (fs.existsSync(`${finalDir}.incomplete`) || fs.existsSync(finalDir)) continue;
    try {
      fs.renameSync(path.join(root, name), finalDir);
      log.warn(`recovered ${path.basename(finalDir)} from a leftover .bak after an interrupted swap`);
    } catch {
      // 换不回去就留着，不影响本次安装
    }
  }
}

/** .part 残留（kill -9 / Windows 上被杀软锁住删不掉）按龄清扫：下载在锁外进行，
 *  别的进程可能正在写自己的 .part——活跃下载每个 chunk 都会刷新 mtime，不会误伤。
 *  现行下载落在 tmp/（install / upgrade）；cache/ 仅清扫历史布局残留。 */
const PART_STALE_MS = 60 * 60 * 1000;

async function sweepStalePartsIn(dir: string): Promise<void> {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - PART_STALE_MS;
  const jobs: Promise<void>[] = [];
  for (const f of names) {
    if (!f.endsWith('.part')) continue;
    const file = path.join(dir, f);
    try {
      // 半截归档可以到 GB；同步删会把进程冻住，换位和成功提示都要等它
      if (fs.statSync(file).mtimeMs < cutoff) jobs.push(rmTree(file).catch(() => undefined));
    } catch {
      // 恰好消失或被占用：跳过
    }
  }
  await Promise.all(jobs);
}

export function sweepStaleParts(): Promise<void> {
  return Promise.all([sweepStalePartsIn(paths.cache()), sweepStalePartsIn(paths.tmp())]).then(() => undefined);
}

/** 安装目录内的架构戳：目录名不含 arch（`vendor-版本`），跨架构共享 SDKVM_HOME 时
 *  （dotfiles 同步、Intel→Apple Silicon 迁移）同版本目录会被误判"已安装"，
 *  current 指向的其实是另一架构的构建。旧安装没有戳：不拦截 */
const ARCH_STAMP = '.sdkvm-arch';

function writeArchStamp(finalDir: string, platform: Platform): void {
  try {
    fs.writeFileSync(path.join(finalDir, ARCH_STAMP), `${platform.os}-${platform.arch}\n`);
  } catch {
    // 写不上只影响下次的跨架构校验，不影响本次安装
  }
}

function archStampMismatch(finalDir: string, platform: Platform): string | null {
  try {
    const recorded = fs.readFileSync(path.join(finalDir, ARCH_STAMP), 'utf8').trim();
    return recorded && recorded !== `${platform.os}-${platform.arch}` ? recorded : null;
  } catch {
    return null;
  }
}

/**
 * 下载落到 tmp/ 的文件名。并发安装各写各的文件，所以带 pid。
 * sh/exe 安装器按 $0 的扩展名决定能不能跑：Miniconda 要求以 .sh 结尾，
 * Windows 安装器也要 .exe。pid 放在扩展名前面，sweepStaleTmp 仍能认出它。
 */
export function downloadDestName(downloadUrl: string, archive: string, pid = process.pid): string {
  const base = cacheFileName(downloadUrl);
  if (archive === 'sh' || archive === 'exe') {
    const ext = `.${archive}`;
    const stem = base.toLowerCase().endsWith(ext) ? base.slice(0, -ext.length) : base;
    return `${stem}.${pid}${ext}`;
  }
  return `${base}.${pid}`;
}

/** tmp/ 残留（kill -9/断电留下的 extract-* 解压目录与安装期归档）清扫。
 *  归档/解压都在锁外进行且文件名带 pid：优先按 pid 存活判断——活跃进程的文件绝不动
 *  （大归档解压超过按龄阈值也不能误删），pid 已死则不论新旧立即清；
 *  名字里解析不出 pid 的旧格式条目退回按龄（目录 mtime 只反映直接子项变动，阈值放宽一倍）。 */
const TMP_STALE_MS = 2 * 60 * 60 * 1000;

export async function sweepStaleTmp(): Promise<void> {
  let names: string[];
  try {
    names = fs.readdirSync(paths.tmp());
  } catch {
    return;
  }
  const cutoff = Date.now() - TMP_STALE_MS;
  const jobs: Promise<void>[] = [];
  for (const name of names) {
    const p = path.join(paths.tmp(), name);
    // 名字以 .pid / -pid 结尾（可选 .part，或安装器的 .pid.sh / .pid.exe）：
    // 归档下载 `${cacheFileName}.${pid}`、解压目录 extract-<ts>-<pid>、
    // 历史 .tmp-<pid>.part 一并覆盖
    const pidMatch = /(?:^|[.-])(\d+)(?:\.(?:sh|exe))?(?:\.part)?$/.exec(name);
    try {
      if (pidMatch) {
        const pid = Number(pidMatch[1]);
        // 目录 mtime 只反映直接子项变动：正被写入深层文件的 extract 目录 mtime 可能很旧，
        // 但其主人活着就绝不能碰
        if (isProcessAlive(pid)) continue;
        jobs.push(rmTree(p).catch(() => undefined));
        continue;
      }
      if (fs.statSync(p).mtimeMs < cutoff) jobs.push(rmTree(p).catch(() => undefined));
    } catch {
      // 恰好消失或被占用：跳过
    }
  }
  await Promise.all(jobs);
}

export async function installCommand(
  type: SdkTypeId,
  specInput: string,
  opts: { vendor?: string; force?: boolean },
): Promise<void> {
  const platform = detectPlatform();
  const config = loadConfig();
  const sdk = getSdkType(type);
  const { vendor: specVendor, spec } = sdk.parseUserSpec(specInput);
  const vendorId = resolveVendorId(type, specVendor ?? opts.vendor, config);
  const vendor = getVendor(type, vendorId);

  log.info(`resolving ${vendor.label} ${specInput} for ${platform.os}/${platform.arch} ...`);
  const resolved = await vendor.resolve(spec, platform);
  // SDKVM_MIRROR 环境变量与旧配置没有经过 mirror set 的校验：读时兜底校验/规范化，
  // 带空格、query、fragment 的坏值不再被原样拼进下载 URL
  const rawMirror = envGet('SDKVM_MIRROR') ?? config.mirror[vendorId] ?? null;
  let mirrorRoot: string | null = null;
  if (rawMirror) {
    try {
      mirrorRoot = parseMirrorRootUrl(rawMirror);
    } catch (err) {
      log.warn(`ignoring invalid mirror root "${rawMirror}": ${(err as Error).message}`);
    }
  }
  const { artifact, applied } = applyMirrorDetail(resolved, platform, mirrorRoot);
  if (applied && /^http:\/\//i.test(mirrorRoot ?? '')) {
    // 明文镜像只丢机密性（完整性仍由官方源哈希兜底），但用户应当知情
    log.warn(`mirror root is plain http:// — downloads from it are not encrypted`);
  }
  if (mirrorRoot?.trim() && !applied) {
    if (!MIRROR_REWRITE_VENDORS.has(vendorId)) {
      log.warn(
        `mirror is set but ${vendorId} downloads are not mirrored; using the official URL`,
      );
    } else {
      log.warn(
        `mirror root did not rewrite the download URL for ${vendorId}; using the official source`,
      );
    }
  }

  const finalDir = path.join(paths.sdks(type), artifact.dirName);
  const hintVersion = installUseHint(type, artifact.version);
  const installerMode = artifact.archive === 'sh' || artifact.archive === 'exe';
  const reportAlreadyInstalled = (): void => {
    const foreign = archStampMismatch(finalDir, platform);
    if (foreign) {
      throw new SdkvmError(
        `${artifact.dirName} was installed for ${foreign}, not ${platform.os}/${platform.arch}`,
        {
          hint: `The install directory name does not carry the arch. Reinstall for this machine with --force.`,
        },
      );
    }
    log.warn(`${artifact.displayName} is already installed`);
    // 与成功路径一致：`use <major>` 命中更新的已装版本时退回完整规格
    log.info(`run: ${cmdPath(type)} use ${refinedUseHint(type, artifact.version, hintVersion)}`);
  };

  // ---- 锁外阶段：只读全局状态、只写 tmp/ 下的私有文件 ----
  // 下载/校验/解压不再持全局锁，长下载不再阻塞 use/uninstall/ls 和别的安装
  ensureLayout();
  if (installerMode) {
    // 安装器把 prefix 写进载荷：prefix 不可用就别白下载几百 MB
    assertInstallerPrefix(finalDir, platform.os);
  }

  // 安装器（sh/exe）下载后要以用户权限执行：无论是否走镜像，都必须有可核对的哈希。
  // 走镜像时同样严格：期望哈希只能来自官方源（checksum.ts 不再接受镜像旁路）
  const strict = applied || installerMode;
  // strict 且哈希还要事后取时先取：官方校验源不通就别白下载几百 MB
  const prefetched = await preflightChecksum(artifact, strict);

  // 咨询式预检（只读）：已安装且无中断标记就别白下载。
  // 竞态窗口内另一进程可能正在装同一版本，锁内还有权威检查兜底。
  // 但同类型其它版本的 .incomplete / 孤儿 .bak 仍要清：否则只对已装版本
  // 再 install 早退时，中断残留会永远躲在 registry 后面
  if (!opts.force && fs.existsSync(finalDir) && !fs.existsSync(`${finalDir}.incomplete`)) {
    if (hasInterruptedResidue(type)) {
      await withLock(async () => {
        await recoverInterruptedInstalls(type);
      }, { waitMs: LOCK_WAIT_MS });
    }
    reportAlreadyInstalled();
    return;
  }

  // 标记在 = 上次同版本安装被硬中断。先持锁恢复并复查：完好的旧安装就地返回，
  // 不再白下载几百 MB（旧流程只有下载完进锁后才发现已装好）
  if (fs.existsSync(`${finalDir}.incomplete`)) {
    let recoveredInstalled = false;
    await withLock(
      async () => {
        await recoverInterruptedInstalls(type);
        if (!opts.force && fs.existsSync(finalDir)) {
          reportAlreadyInstalled();
          recoveredInstalled = true;
        }
      },
      { waitMs: LOCK_WAIT_MS },
    );
    if (recoveredInstalled) return;
  }

  // dest 放 tmp/ 并带 pid：并发装同版本时各写各的归档，先完成方的 finally 清理
  // 不会删掉后来者正在校验/解压的文件（cache/ 按文件名共享时实测会撞）
  const dest = path.join(paths.tmp(), downloadDestName(artifact.downloadUrl, artifact.archive));
  const progress = createProgress(`↓ ${artifact.displayName}`);
  log.info(`downloading ${artifact.downloadUrl}`);
  let dl: Awaited<ReturnType<typeof downloadFile>>;
  try {
    // sha512（Maven）在下载流上累计；sha1 降级仍由 verifyChecksum 对落盘文件补算
    const hashAlg = artifact.checksum?.kind === 'sha512' ? 'sha512' : 'sha256';
    dl = await downloadFile(artifact.downloadUrl, dest, (b, t) => progress.update(b, t), hashAlg);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404 && vendorId === 'temurin') {
      // full 版本拼出的 asset 名可能不存在（早期 JDK 命名差异）
      throw new SdkvmError(`Temurin has no asset for ${specInput}`, {
        hint: `Check real builds at https://github.com/adoptium/temurin${artifact.version.major}-binaries, or install the line: ${cmdPath(type)} install ${artifact.version.major}`,
      });
    }
    throw err;
  }
  progress.done(dl.bytes, dl.total);

  const actual = dl.digest;

  const tmp = tmpExtractDir(paths.tmp());
  // 清扫在换位之前启动、在 finally 里才等完：死进程留下的 Flutter/JDK 树在线程池里删，
  // 不挡本次换位，成功提示也不必等它
  let sweeping: Promise<unknown> = Promise.resolve();
  try {
    // 无 Content-Length 时无法用字节数证明完整：校验若再被 skip，会装上截断包
    await verifyChecksum(artifact, actual, {
      strict,
      file: dest,
      prefetched,
      lengthKnown: dl.total != null,
    });

    // 解压到私有 tmp 同样在锁外：不碰安装目录，2GB 的 Flutter 解压几十秒也不占锁
    let preparedRoot: string | null = null;
    if (artifact.archive !== 'sh' && artifact.archive !== 'exe') {
      log.info('extracting ...');
      await extractArchive(dest, artifact.archive, tmp, platform);
      const normalizedRoot = normalizeExtracted(tmp, platform, type).root;
      // 改名进安装目录前审计解压结果：条目不得逃逸 tmp、符号链接不得外指
      assertContained(tmp, normalizedRoot);
      preparedRoot = normalizedRoot;
    }

    // 清扫放在锁外：删掉别人留下的大解压目录可能要几秒，不应挡住 use/uninstall。
    // 按 pid 跳过活进程，本次 extract 目录的主人还活着，不会被这次清扫删掉。
    // .part 的 mtime 随每个分块刷新，进行中的下载也不会被按龄清掉。
    // 安装器还要读归档，先清完再跑，避免和它抢磁盘；普通归档换位很快，清扫与换位重叠。
    if (installerMode) await Promise.all([sweepStaleParts(), sweepStaleTmp()]);
    else sweeping = Promise.all([sweepStaleParts(), sweepStaleTmp()]);

    // ---- 变更阶段：锁只覆盖安装目录的换位与安装器执行 ----
    // 变更阶段紧跟长下载：他人持锁时有界等待（旧流程下载完才发现锁被占，
    // 整次下载作废），等到或超时（LockBusyError）才放弃
    await withLock(
      async () => {
        await recoverInterruptedInstalls(type);
        if (fs.existsSync(finalDir)) {
          if (!opts.force) {
            reportAlreadyInstalled();
            return;
          }
          log.warn(`--force: removing existing ${artifact.dirName}`);
        }

        const bak = `${finalDir}.bak`;
        const incomplete = `${finalDir}.incomplete`;
        if (artifact.archive === 'sh' || artifact.archive === 'exe') {
          // 安装器把 prefix 写进 shebang / conda-meta。先装到临时目录再改名会留下错误路径。
          // 目录名旁的 .incomplete 标记用于识别被硬中断（kill -9/断电）的半成品：
          // 安装器直接写 finalDir，没有 tmp+rename 的原子性
          const existed = fs.existsSync(finalDir);
          let moved = false;
          try {
            await rmTree(bak);
            writeIncompleteMarker(incomplete, existed, 'installer');
            if (existed) {
              // 换位的"旧目录"一半同样可能被杀软/索引器短暂锁住：它比新解压的
              // 文件更大更老，更易被持有；瞬时失败重试，别作废整次下载
              await renameWithRetry(finalDir, bak);
              moved = true;
            }
            log.info('running installer ...');
            await runSilentInstaller(dest, artifact.archive, finalDir, platform.os);
            const normalized = normalizeExtracted(finalDir, platform, type);
            if (path.resolve(normalized.root) !== path.resolve(finalDir)) {
              throw new SdkvmError(`Miniconda installer did not populate ${finalDir}`, {
                hint: `expected the prefix itself, found ${normalized.root}`,
              });
            }
            // 成功戳先于 settle：中断窗口内恢复认戳，不认裸 bin（半成品常已有 conda）
            writeInstallerOkStamp(finalDir);
            // 成功路径的标记删除也可能失败（杀软）：绝不能让一次成功安装报错
            settleMarkerQuietly(incomplete, 'installer');
            await removeBackupQuietly(bak);
          } catch (err) {
            if (moved || !existed) {
              try {
                await rmTree(finalDir);
              } catch {
                // 删不掉半成品时保留 bak，把安装器的错误抛回去
              }
            }
            if (moved && fs.existsSync(bak) && !fs.existsSync(finalDir)) {
              try {
                await renameWithRetry(bak, finalDir);
              } catch {
                // 回滚失败时保留 bak
              }
            }
            settleIncompleteMarker(finalDir, incomplete, bak, existed, moved);
            throw err;
          }
        } else if (preparedRoot !== null) {
          const existed = fs.existsSync(finalDir);
          let moved = false;
          try {
            await rmTree(bak);
            if (existed) {
              // 标记先于换位写入：finalDir 被改名移走后，只有它能证明 bak 的归属
              writeIncompleteMarker(incomplete, true, 'archive');
              await renameWithRetry(finalDir, bak);
              moved = true;
            }
            await renameWithRetry(preparedRoot, finalDir);
            settleMarkerQuietly(incomplete, 'archive');
            await removeBackupQuietly(bak);
          } catch (err) {
            if (moved && fs.existsSync(bak) && !fs.existsSync(finalDir)) {
              try {
                await renameWithRetry(bak, finalDir);
              } catch {
                // 回滚失败时保留 bak
              }
            }
            settleIncompleteMarker(finalDir, incomplete, bak, existed, moved);
            throw err;
          }
        }

        writeArchStamp(finalDir, platform);
        log.ok(`installed ${artifact.displayName} → ${finalDir}`);
        log.info(`switch to it: ${cmdPath(type)} use ${refinedUseHint(type, artifact.version, hintVersion)}`);
      },
      { waitMs: LOCK_WAIT_MS },
    );
  } finally {
    await sweeping;
    // 校验或安装任一环节失败都清掉已下载归档；清不掉（杀软短暂锁文件）只警告，
    // 不把已成功的安装报成失败。残留由 tmp/ 的按 pid/龄清扫兜底
    try {
      await rmTree(dest);
    } catch (err) {
      log.warn(`could not remove the downloaded archive ${dest}: ${(err as Error).message}`);
    }
    // 只清自己的 tmp：解压在锁外进行，tmp/ 下可能还有别的进程在用的兄弟目录
    if (!installerMode) {
      try {
        await rmTree(tmp);
      } catch {
        // 留下的 tmp 下次安装以新名字重建（tmpExtractDir 带时间戳），无害
      }
    }
  }
}
