@echo off
chcp 65001 >nul
setlocal

net session >nul 2>&1
if %errorlevel% NEQ 0 (
  echo [ROS Center] Please run this script as Administrator.
  echo [ROS Center] 请右键“以管理员身份运行”。
  pause
  exit /b 1
)

sc.exe query ROSCenter >nul 2>&1
if %errorlevel% NEQ 0 (
  echo [ROS Center] Service is not installed.
  echo [ROS Center] 服务未安装。
  pause
  exit /b 1
)

net stop ROSCenter >nul 2>&1
sc.exe delete ROSCenter
if %errorlevel% NEQ 0 (
  echo [ROS Center] Failed to remove service.
  echo [ROS Center] 卸载服务失败。
  pause
  exit /b 1
)

echo [ROS Center] Service removed. Your data was kept.
echo [ROS Center] 服务已卸载，数据已保留。
pause
