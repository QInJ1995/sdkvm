import fs from 'node:fs';
import { findInstalled, currentSdk } from '../core/registry.js';
import { withLock } from '../core/lock.js';
import { clearCurrent } from '../fs/link.js';
import { getSdkType } from '../sdk/index.js';
import type { SdkTypeId } from '../sdk/types.js';
import { detectPlatform } from '../core/platform.js';
import { detectRcFile, rcCandidates } from '../shell/detect.js';
import { rememberedRcPaths, removeRcBlockFromFile } from '../shell/rc.js';
import { removeFromUserPathWin, removeEnvWin, sdkPathEntries } from '../shell/winenv.js';
import { log } from '../ui/log.js';
import { recoverInterruptedInstalls } from './install.js';
import { cmdPath } from './cmdname.js';

export async function uninstallCommand(
  type: SdkTypeId,
  specInput: string,
  opts: { vendor?: string },
): Promise<void> {
  const spec = getSdkType(type);
  const platform = detectPlatform();
  await withLock(async () => {
    // 与 install 相同的清扫：硬中断的半成品带着 .incomplete 标记时会被 findInstalled
    // 当成"未安装"，先恢复/清掉才能正常卸载
    await recoverInterruptedInstalls(type);
    // 查找放进锁内（与 useCommand 一致）：避免锁外 find 之后被并发安装/卸载改掉目标
    const installed = findInstalled(type, specInput, opts.vendor);
    // 先判 current 再删目录：删完之后 listInstalled 里已没有它，
    // currentSdk 会把"当前版本"误判成"不是当前"，跳过链接与 rc 清理
    const wasCurrent = currentSdk(type)?.dirPath === installed.dirPath;
    // 异步删：同步 rm 会堵住心跳，大目录超过 5 分钟时锁会被别的 sdkvm 抢走
    await fs.promises.rm(installed.dirPath, { recursive: true, force: true });
    // 兄弟残留一并清掉：只删目录名本身的话，旁边的 .bak 会被 install 的恢复扫描
    // 当成"孤儿备份"换回 finalDir——刚卸载的版本又复活了。
    // 目录已删成功，这里的清残留失败（杀软锁 .bak）不能把卸载报成失败并
    // 跳过下面的 current/rc 清理；复活风险降级为告警 + 手动指引
    try {
      await fs.promises.rm(`${installed.dirPath}.bak`, { recursive: true, force: true });
      fs.rmSync(`${installed.dirPath}.incomplete`, { force: true });
    } catch (err) {
      log.warn(
        `could not remove the leftover ${installed.dirPath}.bak: ${(err as Error).message}; ` +
          `remove it manually or the next install may restore this version`,
      );
    }
    if (!wasCurrent) {
      log.ok(`removed ${installed.version.vendor}-${spec.formatVersion(installed.version)}`);
      return;
    }
    // 卸载的是当前版本：目录已删除成功，后续环境痕迹清理失败不应把整个命令
    // 变成"失败"——逐段降级为 warn，让用户知道还剩什么要手动处理
    try {
      clearCurrent(type);
    } catch (err) {
      log.warn(`uninstalled, but could not remove the current link: ${(err as Error).message}`);
    }
    try {
      if (platform.os === 'windows') {
        await removeEnvWin(spec.envVar);
        for (const entry of sdkPathEntries(type)) {
          await removeFromUserPathWin(entry);
        }
        log.warn(`removed ${spec.envVar} and its PATH entries (uninstalled the current ${spec.label})`);
      } else {
        // 清全部 rc 候选 + 历史上写过的路径（含改过 XDG_CONFIG_HOME 的旧 fish config）：
        // use 写入与卸载时的 $SHELL / XDG 可能不同，只清当前候选会留死块。
        // removeRcBlockFromFile 对没有块的文件是 no-op，多清无害
        const cleaned: string[] = [];
        for (const rc of [...new Set([...rcCandidates(platform.os), ...rememberedRcPaths()])]) {
          removeRcBlockFromFile(rc, type);
          cleaned.push(rc);
        }
        const rc = detectRcFile(platform.os);
        if (rc) {
          log.warn(`removed the ${type} block from ${rc} (uninstalled the current ${spec.label})`);
        } else {
          log.warn(
            `uninstalled the current ${spec.label}; swept the ${type} block from all shell rc files (${cleaned.join(', ')})`,
          );
        }
      }
    } catch (err) {
      log.warn(
        `uninstalled, but could not update ${
          platform.os === 'windows' ? 'the user environment' : `the shell rc (${spec.envVar})`
        }: ${(err as Error).message}`,
      );
      log.warn(`finish manually: remove the ${type} block / ${spec.envVar} entries from your environment`);
    }
    log.info(`select another: ${cmdPath(type)} use <version>`);
    log.ok(`removed ${installed.version.vendor}-${spec.formatVersion(installed.version)}`);
  });
}
