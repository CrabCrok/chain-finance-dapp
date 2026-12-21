@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title 链易融 · 多级应收账款确权与流转

if /i "%~1"=="--check" (
  echo 目录：%CD%
  where node
  node -v
  exit /b 0
)

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo 未检测到 Node.js。请先安装 Node.js 18 或更高版本，再点击本快捷方式。
  echo.
  pause
  exit /b 1
)

netstat -ano | findstr /R /C:":8787 .*LISTENING" >nul
if not errorlevel 1 (
  echo 系统已经在运行，直接打开页面……
  start "" http://127.0.0.1:8787/
  timeout /t 2 >nul
  exit /b 0
)

if not exist "node_modules\hardhat" (
  echo 首次运行：正在安装依赖，大约需要 1-2 分钟……
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo 依赖安装失败，请把上面的报错发给助手。
    pause
    exit /b 1
  )
)

echo 正在启动：本地链 8545 → 部署 4 个合约 → 播种 7 张凭证 → 聚合服务 8787 → 终端区块观察器
echo 启动完成后浏览器会自动打开；关闭本窗口即停止整个系统。
echo.
call npm run start
if errorlevel 1 (
  echo.
  echo 启动失败，请把上面的报错发给助手。
  pause
  exit /b 1
)
