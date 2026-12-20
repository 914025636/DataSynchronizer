@echo off
chcp 65001 >nul
title DataSynchronizer (Guardian)
cd /d "%~dp0"
setlocal

echo ========================================
echo   DataSynchronizer 快速启动 (采集、成交写入、订单簿写入)
echo ========================================
echo.

:: 默认使用本机服务，设置 USE_DOCKER_QUESTDB=1 可启用 Docker Compose
if not defined USE_DOCKER_QUESTDB set "USE_DOCKER_QUESTDB=0"
:: 设置为 1 时只编译并准备依赖服务，不启动 Node 守护进程
if not defined PRECHECK_ONLY set PRECHECK_ONLY=0
if not "%USE_DOCKER_QUESTDB%"=="0" if not "%USE_DOCKER_QUESTDB%"=="1" (
    echo [错误] USE_DOCKER_QUESTDB 只能设为 0 或 1
    goto :START_FAILED
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-all.ps1" -FromBatch
if not "%errorlevel%"=="0" goto :START_FAILED
if "%PRECHECK_ONLY%"=="1" echo [检查] 启动环境预检查通过
exit /b 0

:START_FAILED
if not "%PRECHECK_ONLY%"=="1" pause
exit /b 1
