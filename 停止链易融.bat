@echo off
chcp 65001 >nul
setlocal
title 停止链易融

set FOUND=0
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /R /C:":8545 .*LISTENING" /C:":8787 .*LISTENING"') do (
  taskkill /F /PID %%p >nul 2>&1
  set FOUND=1
)

if "%FOUND%"=="1" (
  echo 已停止链易融（链 8545 与服务 8787 均已关闭）。
) else (
  echo 没有检测到正在运行的链易融服务。
)
echo 如果启动窗口还开着，直接关掉它即可。
timeout /t 3 >nul
