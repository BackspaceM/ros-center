@echo off
chcp 65001 >nul
setlocal
set "EXE=%~dp0ros-center-desktop.exe"

net session >nul 2>&1
if %errorlevel% NEQ 0 (
  echo [ROS Center] Please run this script as Administrator.
  echo [ROS Center] 请右键“以管理员身份运行”。
  pause
  exit /b 1
)

if not exist "%EXE%" (
  echo [ROS Center] Cannot find ros-center-desktop.exe next to this script.
  echo [ROS Center] 未在同一目录找到 ros-center-desktop.exe。
  pause
  exit /b 1
)

sc.exe query ROSCenter >nul 2>&1
if %errorlevel% EQU 0 (
  echo [ROS Center] Service already exists, removing the old one...
  net stop ROSCenter >nul 2>&1
  sc.exe delete ROSCenter >nul 2>&1
)

sc.exe create ROSCenter binPath= "\"%EXE%\" -service" start= auto DisplayName= "ROS Center" Description= "ROS Center - RouterOS Control Center"
if %errorlevel% NEQ 0 (
  echo [ROS Center] Failed to create service.
  echo [ROS Center] 创建服务失败。
  pause
  exit /b 1
)

net start ROSCenter
echo.
echo [ROS Center] Service installed and started.
echo [ROS Center] Open http://127.0.0.1:10086 in your browser.
echo [ROS Center] 服务已安装并启动，请在浏览器打开 http://127.0.0.1:10086
echo [ROS Center] Data and logs: the data folder and desktop.log next to the exe.
pause
