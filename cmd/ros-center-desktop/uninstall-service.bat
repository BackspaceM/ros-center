@echo off
setlocal

net session >nul 2>&1
if %errorlevel% NEQ 0 (
  echo [ROS Center] Please run as Administrator: right-click this file and choose "Run as administrator".
  pause
  exit /b 1
)

sc.exe query ROSCenter >nul 2>&1
if %errorlevel% NEQ 0 (
  echo [ROS Center] Service is not installed.
  pause
  exit /b 1
)

net stop ROSCenter >nul 2>&1
sc.exe delete ROSCenter
if %errorlevel% NEQ 0 (
  echo [ROS Center] Failed to remove service.
  pause
  exit /b 1
)

echo [ROS Center] Service removed. Your data was kept.
pause
