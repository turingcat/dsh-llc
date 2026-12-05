# HeyBuddy 推送到 origin 远端脚本 (PowerShell)。
#
# 将 master 分支与最新版本的 tag 一次性同步推送到 origin 远端
# (ssh://git@10.1.3.140:30003/jt/heybuddy.git)。
#
# 最新版本 tag 的判定：取 v* 前缀（rebrand 后的版本线，如 v1.0.10）
# 按语义版本降序排列的第一个；旧的 dsh-v* 历史格式不参与。
#
# Usage (from the repository root, or right-click > Run with PowerShell):
#   .\push-glsk.ps1
#
# 如果脚本执行被策略阻止，可运行：
#   powershell -ExecutionPolicy Bypass -File .\push-glsk.ps1
#
# @author: logic
# @date: 2026-10-09

$ErrorActionPreference = 'Stop'

# 固定的目标远端名称
$remote = 'origin'

# 确认 origin 远端已配置
$remotes = @(git remote)
if ($remotes -notcontains $remote) {
    Write-Error "远端 $remote 不存在，请先执行: git remote add origin <url>"
    exit 1
}

# 取 v* 前缀中语义版本最高的 tag（sort=-v:refname 为版本号降序）
$latestTag = @(git tag --list 'v*' --sort=-v:refname) | Select-Object -First 1
if (-not $latestTag) {
    Write-Error '未找到 v* 格式的版本 tag，无法推送'
    exit 1
}

Write-Host "目标远端: $remote"
Write-Host "推送内容: master 分支 + 最新 tag $latestTag"

# 分支与 tag 放在同一条 push 命令里，远端按同一批次更新
git push $remote master $latestTag
if ($LASTEXITCODE -ne 0) {
    Write-Error "推送到 $remote 失败"
    exit $LASTEXITCODE
}

Write-Host "完成: master 与 $latestTag 已推送到 $remote"
