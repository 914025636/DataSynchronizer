@echo off
chcp 65001 >nul
cd /d "%~dp0"
setlocal

:: 停止 start.bat 或开机自启任务运行的采集程序；MySQL、Redis、QuestDB 继续运行
if not exist "logs\" mkdir "logs"
echo stop> "logs\stop-request"
for /l %%i in (1,1,20) do (
    ping -n 2 127.0.0.1 >nul
    if not exist "logs\stop-request" goto :STOPPED
)
del "logs\stop-request" >nul 2>nul
echo [提示] 采集程序没有响应，可能没有在运行
exit /b 1

:STOPPED
echo [完成] 采集程序已停止
exit /b 0
