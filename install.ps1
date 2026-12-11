# Install sdkvm without a pre-existing Node.js.
# Usage: irm https://raw.githubusercontent.com/QInJ1995/sdkvm/main/install.ps1 | iex
# Requires a published GitHub Release with sdkvm.tgz and SHA256SUMS.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # PS 5.x 的 IWR 进度条会拖慢下载一个数量级
# PS 5.1 默认协议可能不含 TLS 1.2（GitHub 下载需要）
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$RuntimeNode = if ($env:SDKVM_RUNTIME_NODE) { $env:SDKVM_RUNTIME_NODE } else { '22.20.0' }
$NodeDist = if ($env:SDKVM_NODE_DIST) { $env:SDKVM_NODE_DIST.TrimEnd('/') } else { 'https://nodejs.org/dist' }
$OfficialNodeDist = 'https://nodejs.org/dist'
$ReleaseBase = if ($env:SDKVM_RELEASE_BASE) { $env:SDKVM_RELEASE_BASE.TrimEnd('/') } else { 'https://github.com/QInJ1995/sdkvm/releases' }
# 校验和不跟 ReleaseBase 走：镜像可以换压缩包，不能自己定义哈希
$SumsBase = if ($env:SDKVM_RELEASE_SUMS) { $env:SDKVM_RELEASE_SUMS.TrimEnd('/') } else { 'https://github.com/QInJ1995/sdkvm/releases' }
$Root = if ($env:SDKVM_HOME) { $env:SDKVM_HOME } else { Join-Path $env:USERPROFILE '.sdkvm' }
$BinDir = Join-Path $Root 'bin'
# ROOT 会被内插进 cmd.exe shim（set "ROOT=..."）——含 cmd 元字符或控制字符时无法安全嵌入
if ($Root -match '["%&^\x00-\x1f]') {
  throw "sdkvm: SDKVM_HOME cannot contain \`", %, &, ^ or control characters: $Root"
}

# Prefer the machine arch under WOW64 (32-bit PowerShell on 64-bit Windows)
$procArch = $env:PROCESSOR_ARCHITECTURE
if ($env:PROCESSOR_ARCHITEW6432) { $procArch = $env:PROCESSOR_ARCHITEW6432 }
if ($procArch -eq 'ARM64') {
  $arch = 'arm64'
} elseif ($procArch -eq 'AMD64') {
  $arch = 'x64'
} else {
  throw "sdkvm: unsupported architecture $procArch"
}

if (-not (Get-Command tar -ErrorAction SilentlyContinue)) {
  throw 'sdkvm: tar is required to extract archives (bundled with Windows 10 1803+)'
}

$nodeName = "node-v$RuntimeNode-win-$arch"
$nodeArchive = "$nodeName.zip"
$tmpdir = Join-Path ([System.IO.Path]::GetTempPath()) ("sdkvm-install-" + [guid]::NewGuid().ToString('n'))
New-Item -ItemType Directory -Path $tmpdir | Out-Null

function Get-FileSha256([string]$path) {
  (Get-FileHash -Algorithm SHA256 -Path $path).Hash.ToLowerInvariant()
}

# IWR 瞬时失败（TLS 握手抖动、CDN 503）重试两次；$ErrorActionPreference 对原生退出码无效，但对 cmdlet 抛错有效
function Get-Url([string]$url, [string]$out) {
  for ($i = 1; $i -le 3; $i++) {
    try {
      Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $out
      return
    } catch {
      $code = 0
      try { $code = [int]$_.Exception.Response.StatusCode } catch {}
      # 404 是确定性失败：重试三次只是白等，还会把"发布还没就绪"拖成三倍时长
      if ($code -eq 404 -or $i -eq 3) { throw }
      Start-Sleep -Seconds (2 * $i)
    }
  }
}

function Get-ExpectedHash([string]$sumsPath, [string]$fileName) {
  foreach ($line in Get-Content -Path $sumsPath) {
    if ($line -match '^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$' -and $Matches[2] -eq $fileName) {
      return $Matches[1].ToLowerInvariant()
    }
  }
  return $null
}

# Remove a directory junction without following into the target (PS 5.x Remove-Item risk).
# .NET 非递归删除对 reparse point 只摘链接本身、不进目标内容；也不再经 cmd.exe，
# 路径里不需要转义任何 cmd 元字符。
function Remove-Junction([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return }
  [System.IO.Directory]::Delete($path)
  if (Test-Path -LiteralPath $path) {
    throw "sdkvm: failed to remove junction $path"
  }
}

# 与 CLI（lock.ts）/install.sh 兼容的全局锁：同一 $Root\.lock 目录、同样 info.json{pid}。
# 持有者活着就等（有界 60 秒）；pid 已死立即偷（先 rename 暂存再删，原子——直接
# Remove+New 的话两个等待者会先后删掉彼此的新锁）；无 info 的目录超 5 分钟也偷。
# 没有它，本脚本与 `sdkvm upgrade` / 第二个安装会并发互写 runtime\ 与 cli\
$script:LockHeld = $false
$lockDir = Join-Path $Root '.lock'

function Read-LockHolder {
  try {
    $info = Get-Content -LiteralPath (Join-Path $lockDir 'info.json') -Raw -ErrorAction Stop | ConvertFrom-Json
    # 不能用 -is [int]：pwsh 7 的 ConvertFrom-Json 对整数可能给 Int64，判断恒假会让持有者读成 0，
    # 锁被当成无主锁反复偷走，最终超时（CI 日志：another sdkvm operation holds ...）
    if ($null -ne $info.pid) { return [int]$info.pid }
  } catch {}
  return 0
}

# 慢盘/杀毒扫描拖长临界区时续命，避免被 CLI 按 5 分钟无心跳偷走
function Touch-Lock {
  if (-not $script:LockHeld) { return }
  if ((Read-LockHolder) -ne $PID) { return }
  try { (Get-Item -LiteralPath $lockDir -Force).LastWriteTimeUtc = [DateTime]::UtcNow } catch {}
}

function Test-PidAlive([int]$procId) {
  if ($procId -le 0) { return $false }
  try {
    [void][System.Diagnostics.Process]::GetProcessById($procId)
    return $true
  } catch [System.ArgumentException] {
    return $false
  } catch {
    # 拒绝访问：进程还在，不能当死进程偷锁
    return $true
  }
}

$script:HbJob = $null
function Start-LockHeartbeat {
  $script:HbJob = Start-Job -ArgumentList $lockDir, $PID -ScriptBlock {
    param($dir, $owner)
    while ($true) {
      Start-Sleep -Seconds 60
      try {
        $info = Get-Content -LiteralPath (Join-Path $dir 'info.json') -Raw -ErrorAction Stop | ConvertFrom-Json
        if ([int]$info.pid -ne [int]$owner) { break }
        (Get-Item -LiteralPath $dir -Force).LastWriteTimeUtc = [DateTime]::UtcNow
      } catch { break }
    }
  }
}
function Stop-LockHeartbeat {
  if ($null -ne $script:HbJob) {
    Stop-Job $script:HbJob -ErrorAction SilentlyContinue
    Remove-Job $script:HbJob -Force -ErrorAction SilentlyContinue
    $script:HbJob = $null
  }
}

function Lock-Acquire {
  New-Item -ItemType Directory -Force -Path $Root | Out-Null
  for ($i = 0; $i -lt 60; $i++) {
    $created = $false
    try {
      New-Item -ItemType Directory -Path $lockDir -ErrorAction Stop | Out-Null
      $created = $true
      # 与 CLI lock.ts / install.sh 对齐：New-Item 文件 = 独占声明（已存在则失败）。
      # 非独占 Set-Content 会在 orphan steal 后盖掉新持有者的 info → 双持锁
      $infoPath = Join-Path $lockDir 'info.json'
      New-Item -ItemType File -Path $infoPath -ErrorAction Stop | Out-Null
      Set-Content -LiteralPath $infoPath -Encoding ascii -Value ('{"pid":' + $PID + ',"startedAt":' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + '}')
    } catch {
      if ($created) {
        $holder = Read-LockHolder
        if ($holder -eq 0 -or $holder -eq $PID) {
          Remove-Item -Recurse -Force $lockDir -ErrorAction SilentlyContinue
        }
        # 别人已声明：勿抛、勿盲删，落入下方等待/偷锁
      }
    }
    if ($created -and (Test-Path -LiteralPath (Join-Path $lockDir 'info.json')) -and ((Read-LockHolder) -eq $PID)) {
      $script:LockHeld = $true
      return
    }
    $holder = Read-LockHolder
    $alive = Test-PidAlive $holder
    if (-not $alive) {
      $orphanStale = $false
      if ($holder -eq 0) {
        # 与 CLI ORPHAN_GRACE / install.sh 对齐：无 info 的无主锁约 5 秒后可偷，
        # 不再白等满 5 分钟
        try {
          $orphanStale = ((Get-Item -LiteralPath $lockDir -Force).LastWriteTimeUtc -lt [DateTime]::UtcNow.AddSeconds(-5))
        } catch {}
      }
      if ($holder -gt 0 -or $orphanStale) {
        $staging = "$lockDir.stale-$PID"
        try {
          Move-Item -LiteralPath $lockDir -Destination $staging -ErrorAction Stop
          Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue
          continue
        } catch {}
      }
    }
    Start-Sleep -Seconds 1
  }
  throw "another sdkvm operation holds $lockDir; retry in a moment"
}

function Lock-Release {
  if (-not $script:LockHeld) { return }
  $script:LockHeld = $false
  Stop-LockHeartbeat
  # 先 rename 再核对 pid，避免删掉别人刚偷走并重建的锁
  $staging = "$lockDir.rel-$PID"
  if (Test-Path -LiteralPath $staging) { Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue }
  $moved = $false
  try {
    Move-Item -LiteralPath $lockDir -Destination $staging -ErrorAction Stop
    $moved = $true
  } catch {}
  if (-not $moved) { return }
  $owner = 0
  try {
    $info = Get-Content -LiteralPath (Join-Path $staging 'info.json') -Raw -ErrorAction Stop | ConvertFrom-Json
    if ($null -ne $info.pid) { $owner = [int]$info.pid }
  } catch {}
  if ($owner -eq $PID) {
    Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue
  } else {
    try { Move-Item -LiteralPath $staging -Destination $lockDir -ErrorAction Stop } catch {}
  }
}

try {
  Write-Host "sdkvm: downloading Node.js $RuntimeNode (windows/$arch)"
  Get-Url "$NodeDist/v$RuntimeNode/$nodeArchive" (Join-Path $tmpdir $nodeArchive)
  # 校验和固定走 nodejs.org，不跟 SDKVM_NODE_DIST 镜像走
  Get-Url "$OfficialNodeDist/v$RuntimeNode/SHASUMS256.txt" (Join-Path $tmpdir 'SHASUMS256.txt')
  $expected = Get-ExpectedHash (Join-Path $tmpdir 'SHASUMS256.txt') $nodeArchive
  $actual = Get-FileSha256 (Join-Path $tmpdir $nodeArchive)
  if (-not $expected -or $expected -ne $actual) { throw 'sdkvm: Node.js checksum mismatch' }

  Write-Host 'sdkvm: downloading CLI'
  try {
    Get-Url "$ReleaseBase/latest/download/sdkvm.tgz" (Join-Path $tmpdir 'sdkvm.tgz')
    Get-Url "$SumsBase/latest/download/SHA256SUMS" (Join-Path $tmpdir 'SHA256SUMS')
  } catch {
    throw "sdkvm: download failed ($ReleaseBase/latest/download/sdkvm.tgz). Publish a GitHub Release (push a v* tag) with sdkvm.tgz, or install via: npm install -g sdkvm"
  }
  $expected = Get-ExpectedHash (Join-Path $tmpdir 'SHA256SUMS') 'sdkvm.tgz'
  $actual = Get-FileSha256 (Join-Path $tmpdir 'sdkvm.tgz')
  if (-not $expected -or $expected -ne $actual) { throw 'sdkvm: CLI checksum mismatch' }

  # 下载/校验都在锁外（只写 tmpdir），从这里开始改 $Root 才持锁
  Lock-Acquire
  Start-LockHeartbeat

  New-Item -ItemType Directory -Force -Path (Join-Path $Root 'runtime'), $BinDir | Out-Null
  $runtimeDir = Join-Path $Root 'runtime'
  # runtime 先解压到 runtime.next 校验再挪进位（install.sh 同款）：直接解压进 runtime\
  # 中途失败会留下残缺的 node 目录，current junction 指着它，shim 一运行就报 loader 错
  $runtimeNext = Join-Path $Root 'runtime.next'
  if (Test-Path $runtimeNext) { Remove-Item -Recurse -Force $runtimeNext }
  New-Item -ItemType Directory -Path $runtimeNext | Out-Null
  # PS 5.1 里原生命令非零退出不触发 $ErrorActionPreference，必须显式查 $LASTEXITCODE
  tar -xf (Join-Path $tmpdir $nodeArchive) -C $runtimeNext --exclude '*..*'
  if ($LASTEXITCODE -ne 0) {
    Remove-Item -Recurse -Force $runtimeNext -ErrorAction SilentlyContinue
    throw "sdkvm: failed to extract the Node.js archive (tar exit $LASTEXITCODE)"
  }
  # Windows 归档布局：node.exe 在 $nodeName 根目录（无 bin/）
  if (-not (Test-Path -LiteralPath (Join-Path $runtimeNext (Join-Path $nodeName 'node.exe')))) {
    Remove-Item -Recurse -Force $runtimeNext -ErrorAction SilentlyContinue
    throw "sdkvm: Node.js archive did not extract $nodeName node.exe"
  }
  # 新副本已校验后才动旧目录：同版本重装时删除失败/被杀，runtime.next 里的完好副本仍在
  if (Test-Path (Join-Path $runtimeDir $nodeName)) { Remove-Item -Recurse -Force (Join-Path $runtimeDir $nodeName) }
  Move-Item (Join-Path $runtimeNext $nodeName) (Join-Path $runtimeDir $nodeName)
  Remove-Item -Recurse -Force $runtimeNext -ErrorAction SilentlyContinue
  $current = Join-Path $runtimeDir 'current'
  # current 若是真实目录（非 junction）可能是用户自己放的内容，不能当链接摘除
  if ((Test-Path -LiteralPath $current) -and -not ((Get-Item -LiteralPath $current -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
    throw "sdkvm: $current exists and is not a junction; move it away and retry"
  }
  Remove-Junction $current
  New-Item -ItemType Junction -Path $current -Target (Join-Path $runtimeDir $nodeName) | Out-Null
  Touch-Lock

  # Atomic CLI replace: extract + validate, then rename; restore bak on failure
  $staging = Join-Path $Root 'cli.next'
  $bak = Join-Path $Root 'cli.bak'
  $cli = Join-Path $Root 'cli'
  if (Test-Path $staging) { Remove-Item -Recurse -Force $staging }
  New-Item -ItemType Directory -Path $staging | Out-Null
  tar -xf (Join-Path $tmpdir 'sdkvm.tgz') -C $staging --exclude '*..*'
  if ($LASTEXITCODE -ne 0) { throw "sdkvm: failed to extract the CLI archive (tar exit $LASTEXITCODE)" }
  $unpacked = Join-Path $staging 'package'
  if (-not (Test-Path (Join-Path $unpacked 'package.json'))) {
    Remove-Item -Recurse -Force $staging
    throw 'sdkvm: release archive missing package/package.json'
  }
  # cli 不在时 bak 是唯一还能启动的副本，校验通过之前不能删
  if (Test-Path $cli) {
    if (Test-Path $bak) { Remove-Item -Recurse -Force $bak }
    Move-Item $cli $bak
  }
  try {
    Move-Item $unpacked $cli
  } catch {
    if ((Test-Path $bak) -and -not (Test-Path $cli)) { Move-Item $bak $cli }
    if (Test-Path $staging) { Remove-Item -Recurse -Force $staging }
    throw
  }
  if (Test-Path $staging) { Remove-Item -Recurse -Force $staging }
  if (Test-Path $bak) { Remove-Item -Recurse -Force $bak }
  # 上次升级留下的应用脚本（升级成功后本应自删）：不清掉会一直躺在根目录。
  # 在锁内删：与 upgrade 的换位互斥；正在等进程退出的已调度脚本由 cmd 自行失败
  $applyScript = Join-Path $Root 'upgrade-apply.cmd'
  if (Test-Path $applyScript) { Remove-Item -Force $applyScript }
  Touch-Lock

  # shim 运行时用 %~dp0 推导根路径，不内嵌安装路径：非 ASCII 用户名不会被 ascii 编码损坏
  @"
@echo off
if defined SDKVM_HOME (
  set "ROOT=%SDKVM_HOME%"
) else (
  for %%i in ("%~dp0..") do set "ROOT=%%~fi"
)
"%ROOT%\runtime\current\node.exe" "%ROOT%\cli\dist\index.js" %*
"@ | Set-Content -Encoding ascii (Join-Path $BinDir 'sdkvm.cmd')

  Write-Host "sdkvm: installed to $BinDir\sdkvm.cmd"
  Write-Host "sdkvm: runtime $current (isolated from sdkvm node use)"

  # 写入用户 PATH（幂等）；优先用 %USERPROFILE%\.sdkvm\bin 形式。
  # 注意变量名不能叫 $home：PowerShell 的 $HOME 是只读自动变量（大小写不敏感），
  # 对它赋值会直接抛错——旧版就死在这一行，PATH 从未写入
  $userHome = [Environment]::GetFolderPath('UserProfile')
  if ($BinDir.StartsWith($userHome, [StringComparison]::OrdinalIgnoreCase)) {
    $pathEntry = '%USERPROFILE%' + $BinDir.Substring($userHome.Length)
  } else {
    $pathEntry = $BinDir
  }
  $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  $fmt = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
  $raw = [string]$k.GetValue('Path', '', $fmt)
  $parts = @($raw -split ';' | Where-Object { $_ -ne '' })
  $norm = {
    param($p)
    $p.TrimEnd('\').ToLowerInvariant()
  }
  $already = $false
  foreach ($p in $parts) {
    if ((& $norm $p) -eq (& $norm $pathEntry) -or ((& $norm $p) -eq (& $norm $BinDir))) {
      $already = $true
      break
    }
  }
  if (-not $already) {
    $parts = @($pathEntry) + $parts
    # 写入值含 %USERPROFILE% 引用 → 恒用 REG_EXPAND_SZ：REG_SZ 里的 %VAR% 永不展开，
    # 该条目会成为死 PATH；升级为 REG_EXPAND_SZ 对无 % 的既有条目无影响
    $k.SetValue('Path', ($parts -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString)
    Write-Host "sdkvm: added $pathEntry to user PATH (reopen the terminal)"
  }
  $k.Close()

  # 广播 WM_SETTINGCHANGE，让已打开的 Explorer / 终端感知新的用户 PATH
  $sig = '[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
  $native = Add-Type -MemberDefinition $sig -Name 'NativeMethods' -Namespace 'sdkvm' -PassThru
  $r = [UIntPtr]::Zero
  $null = $native::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$r)
} finally {
  Remove-Item -Recurse -Force $tmpdir -ErrorAction SilentlyContinue
  Lock-Release
}
