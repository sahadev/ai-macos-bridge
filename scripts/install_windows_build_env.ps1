param(
    [switch]$SkipVisualStudioBuildTools
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Assert-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw "请在以管理员身份运行的 PowerShell 窗口中执行此脚本。"
    }
}

function Require-Command {
    param([string]$Name)

    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "缺少必需命令：$Name"
    }
}

function Add-PathEntry {
    param([string]$Path)

    if (-not $Path -or -not (Test-Path $Path)) {
        return
    }

    $entries = $env:PATH -split ";"
    if ($entries -notcontains $Path) {
        $env:PATH = "$Path;$env:PATH"
    }
}

function Install-WingetPackage {
    param(
        [string]$Id,
        [string[]]$ExtraArgs = @()
    )

    Write-Host ""
    Write-Host "==> 正在通过 winget 安装 $Id"
    $args = @(
        "install",
        "--id", $Id,
        "-e",
        "--accept-source-agreements",
        "--accept-package-agreements",
        "--disable-interactivity"
    ) + $ExtraArgs
    & winget @args
}

function Install-Rustup {
    Write-Host ""
    Write-Host "==> 正在以非交互方式安装 Rustup"

    $rustup = Get-Command rustup -ErrorAction SilentlyContinue
    if ($rustup) {
        Write-Host "Rustup 已可用，路径：$($rustup.Source)"
        return
    }

    $installer = Join-Path $env:TEMP "rustup-init.exe"
    Invoke-WebRequest "https://win.rustup.rs/x86_64" -UseBasicParsing -OutFile $installer
    & $installer -y --default-host x86_64-pc-windows-msvc --default-toolchain stable --profile default
}

Assert-Administrator
Require-Command "winget"

Install-WingetPackage -Id "Git.Git" -ExtraArgs @("--silent")
Install-WingetPackage -Id "OpenJS.NodeJS.LTS" -ExtraArgs @("--silent")
Install-WingetPackage -Id "Python.Python.3.12" -ExtraArgs @("--silent")

Add-PathEntry "C:\Program Files\Git\cmd"
Add-PathEntry "C:\Program Files\nodejs"
Add-PathEntry (Join-Path $env:LOCALAPPDATA "Programs\Python\Python312")
Add-PathEntry (Join-Path $env:LOCALAPPDATA "Programs\Python\Python312\Scripts")
Add-PathEntry (Join-Path $env:USERPROFILE ".cargo\bin")

Install-Rustup
Add-PathEntry (Join-Path $env:USERPROFILE ".cargo\bin")

if (-not $SkipVisualStudioBuildTools) {
    Install-WingetPackage `
        -Id "Microsoft.VisualStudio.2022.BuildTools" `
        -ExtraArgs @(
            "--silent",
            "--override",
            "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
        )
}

Write-Host ""
Write-Host "如果 Node 可用，正在通过 Corepack 启用 pnpm……"
$node = Get-Command node -ErrorAction SilentlyContinue
if ($node) {
    & corepack enable
    & corepack prepare pnpm@9 --activate
} else {
    Write-Host "Node 已安装，但当前 PowerShell 会话尚未更新 PATH。请打开新的 PowerShell 会话并运行："
    Write-Host "  corepack enable"
    Write-Host "  corepack prepare pnpm@9 --activate"
}

Write-Host ""
Write-Host "构建环境安装完成。"
Write-Host "正在重启 sshd，让后续远程会话获取最新 PATH……"
Restart-Service sshd -ErrorAction SilentlyContinue
Write-Host "使用新安装的工具前，请打开新的 PowerShell 或 SSH 会话。"
