# 资源AI小站 · 完整自动更新
# 顺序：确保 Clash 在 -> 确保聚合站在 -> 触发抓取 -> 补解析链接 -> 同步小站 -> 提交推送
# 由计划任务 ResourceAI-Update 在每天 12:00 / 20:00 调用。

$ROOT = "E:\codex_out\GROK\blog2"
$AGG = "E:\codex_out\linux"
$GIT = "D:\Program Files\git\cmd\git.exe"  # git 不在 PATH 里
$CLASH = "D:\Program Files\Clash Party\Clash Party.exe"
# node 也不能靠 PATH：计划任务环境下 PATH 里没有它（交互 shell 里的 node 指向豆包沙箱，任务里不存在）。
# better-sqlite3 的二进制是 ABI 127（Node 22），所以固定用 E:\codex_out\node22 这份便携 Node 22，
# 系统装的 v24 是 ABI 137，加载原生模块会 ERR_DLOPEN_FAILED。
$NODE = "E:\codex_out\node22\node.exe"
if (-not (Test-Path -LiteralPath $NODE)) {
    foreach ($cand in @("D:\Program Files\nodejs\node.exe")) {
        if (Test-Path -LiteralPath $cand) { $NODE = $cand; break }
    }
}
$LOG = Join-Path $ROOT "logs\update.log"

$null = New-Item -ItemType Directory -Path (Join-Path $ROOT "logs") -Force
function Log($msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg
    [IO.File]::AppendAllText($LOG, $line + [Environment]::NewLine, (New-Object Text.UTF8Encoding $false))
    Write-Host $line
}
function PortListening($port) {
    return [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
}

Log "==== 更新开始 ===="
Log "node: $(if ($NODE) { $NODE } else { '未找到' })"
if (-not $NODE) { Log "找不到 node.exe，本次跳过"; exit 0 }

# 1. Clash：Jina 必须走代理，7890 不在就直接拉起
if (-not (PortListening 7890)) {
    Log "Clash 未运行，尝试启动"
    if (Test-Path -LiteralPath $CLASH) {
        Start-Process -FilePath $CLASH -WorkingDirectory (Split-Path $CLASH)
        for ($i = 0; $i -lt 12; $i++) {
            Start-Sleep -Seconds 5
            if (PortListening 7890) { break }
        }
    } else {
        Log "找不到 Clash 可执行文件，跳过代理启动"
    }
}
if (PortListening 7890) { Log "Clash 就绪（7890）" } else { Log "警告：7890 仍未监听，抓取可能失败" }

# 1.5 Jina 通道自检：r.jina.ai 只认海外出口 IP，节点掉回国内会直接 401（bad IP reputation），
# 这时 linux.do 两个源必然全空，日志里说清楚，方便手工在 Clash 里换节点。
$CURL = "C:\Windows\System32\curl.exe"
if ((Test-Path -LiteralPath $CURL) -and (PortListening 7890)) {
    $probe = & $CURL -s -o NUL -w "%{http_code}" --max-time 40 -x "http://127.0.0.1:7890" "https://r.jina.ai/https://example.com" 2>$null
    if ($probe -eq "200") {
        Log "Jina 通道正常（匿名 200）"
    } elseif ($probe -eq "401" -or $probe -eq "403") {
        Log "警告：Jina 拒绝匿名访问（HTTP $probe，出口 IP 信誉差），linux.do 两个源会失败，请在 Clash 里换到海外节点"
    } elseif ($probe -eq "402") {
        Log "警告：Jina 账户余额不足（HTTP 402）"
    } else {
        Log "警告：Jina 自检未通过（HTTP $probe），抓取可能不完整"
    }
}

# 2. 聚合站：没起来就 node server.js（必须放在 Clash 之后，否则代理探测拿不到 7890）
# 冷启动时服务端会先跑一轮抓取再监听端口，实测要 30-60 秒，所以这里最多等 2 分钟
if (-not (PortListening 3000)) {
    Log "聚合站未运行，启动 server.js"
    Start-Process -FilePath $NODE -ArgumentList "server.js" -WorkingDirectory $AGG -WindowStyle Hidden
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Seconds 2
        if (PortListening 3000) { Log "聚合站端口已监听（等待 $($i * 2 + 2) 秒）"; break }
    }
}
try {
    $state = Invoke-RestMethod -Uri "http://127.0.0.1:3000/api/state" -TimeoutSec 20
    Log "聚合站在线：round=$($state.round) ok=$($state.okSources)/$($state.totalSources)"
} catch {
    # 端口起来了但首轮抓取还没结束时会超时，再给它 60 秒
    Log "首次探测失败（$($_.Exception.Message)），再等 60 秒"
    Start-Sleep -Seconds 60
    try {
        $state = Invoke-RestMethod -Uri "http://127.0.0.1:3000/api/state" -TimeoutSec 25
        Log "聚合站恢复在线：round=$($state.round) ok=$($state.okSources)/$($state.totalSources)"
    } catch {
        Log "聚合站不可用，本次跳过：$($_.Exception.Message)"
        exit 0
    }
}

# 3. 触发抓取（服务端刷新要 2-4 分钟；刚启动服务时会自己先跑一轮，此时 POST 返回 409）
try {
    $beforeRaw = (Invoke-WebRequest -Uri "http://127.0.0.1:3000/api/state" -UseBasicParsing -TimeoutSec 20).Content
    $before = ([regex]::Match($beforeRaw, '"lastRefresh":"([^"]*)"')).Groups[1].Value
    $refresh = Invoke-RestMethod -Uri "http://127.0.0.1:3000/api/refresh" -Method Post -TimeoutSec 600
    Log "刷新完成：round=$($refresh.round) ok=$($refresh.okSources)/$($refresh.totalSources) active=$($refresh.activeCount)"
    $failed = @($refresh.sources | Where-Object { $_.status -ne "ok" } | ForEach-Object { "$($_.label)($($_.error))" })
    if ($failed.Count -gt 0) { Log ("失败源：" + ($failed -join "；")) }
} catch {
    Log "刷新请求未直接完成（$($_.Exception.Message)），等待服务端那轮跑完"
    for ($i = 0; $i -lt 48; $i++) {
        Start-Sleep -Seconds 10
        try {
            $nowRaw = (Invoke-WebRequest -Uri "http://127.0.0.1:3000/api/state" -UseBasicParsing -TimeoutSec 20).Content
            $now = ([regex]::Match($nowRaw, '"lastRefresh":"([^"]*)"')).Groups[1].Value
            if ($now -and $now -ne $before) {
                $ok = ([regex]::Match($nowRaw, '"okSources":(\d+)')).Groups[1].Value
                $round = ([regex]::Match($nowRaw, '"round":(\d+)')).Groups[1].Value
                Log "服务端刷新已完成：round=$round ok=$ok last=$now"
                break
            }
        } catch { }
        if ($i -eq 47) { Log "等待刷新超时，继续用库里现有数据" }
    }
}

# 3.5 兜底通道偶发限流会导致 Linux.do 两个源整轮失败，隔一分钟再补刷一次
try {
    $stateRaw = (Invoke-WebRequest -Uri "http://127.0.0.1:3000/api/state" -UseBasicParsing -TimeoutSec 20).Content
    $okNow = [int]([regex]::Match($stateRaw, '"okSources":(\d+)')).Groups[1].Value
    $totalNow = [int]([regex]::Match($stateRaw, '"totalSources":(\d+)')).Groups[1].Value
    if ($okNow -lt $totalNow) {
        Log "本轮仅 $okNow/$totalNow 个源成功，60 秒后补刷一次"
        Start-Sleep -Seconds 60
        $retry = Invoke-RestMethod -Uri "http://127.0.0.1:3000/api/refresh" -Method Post -TimeoutSec 600
        Log "补刷完成：round=$($retry.round) ok=$($retry.okSources)/$($retry.totalSources) active=$($retry.activeCount)"
        $failed2 = @($retry.sources | Where-Object { $_.status -ne "ok" } | ForEach-Object { "$($_.label)($($_.error))" })
        if ($failed2.Count -gt 0) { Log ("补刷后仍失败：" + ($failed2 -join "；")) }
    }
} catch {
    Log "补刷跳过：$($_.Exception.Message)"
}

# 4. 补解析帖内网盘链接（刷新只解析最近 30 条）
try {
    $out = & $NODE (Join-Path $AGG "tools\enrich-loop.mjs") 2>&1
    Log ("补解析：" + (($out | Out-String).Trim() -replace "`r?`n", " | "))
} catch {
    Log "补解析失败：$($_.Exception.Message)"
}

# 4.5 链接验活：失效链接写进 tools\dead-links.json，manual 层直接清理，sync 时自动跳过
try {
    $check = & $NODE (Join-Path $ROOT "tools\check-links.mjs") --apply --max=320 --concurrency=10 2>&1
    $checkText = ($check | Out-String).Trim() -replace "`r?`n", " | "
    Log ("验活：" + $checkText)
} catch {
    Log "验活失败：$($_.Exception.Message)"
}

# 5. 同步小站（内部会重算 updates.json）
Push-Location -LiteralPath $ROOT
try {
    $sync = & $NODE "tools\sync-linuxdo.mjs" 2>&1
    $syncText = ($sync | Out-String).Trim()
    Log ("同步：" + ($syncText -replace "`r?`n", " "))
    if ($LASTEXITCODE -ne 0) {
        Log "同步失败，跳过提交"
        exit 0
    }

    # 6. 提交推送
    & $GIT add -A 2>&1 | Out-Null
    & $GIT diff --cached --quiet
    if ($LASTEXITCODE -eq 0) {
        Log "无变更，不提交"
        exit 0
    }
    & $GIT commit -m "auto: sync netdisk resources" 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Log "提交失败"
        exit 0
    }
    & $GIT push origin main 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { Log "已推送" } else { Log "推送失败，检查 git 凭据" }
} finally {
    Pop-Location
}

Log "==== 更新结束 ===="
