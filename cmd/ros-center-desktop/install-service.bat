@echo off
setlocal
set "EXE=%~dp0ros-center-desktop.exe"

net session >nul 2>&1
if %errorlevel% NEQ 0 (
  echo [ROS Center] Please run as Administrator: right-click this file and choose "Run as administrator".
  pause
  exit /b 1
)

if not exist "%EXE%" (
  echo [ROS Center] Cannot find ros-center-desktop.exe next to this script.
  pause
  exit /b 1
)

sc.exe query ROSCenter >nul 2>&1
if %errorlevel% EQU 0 (
  echo [ROS Center] Service already exists. Removing the old one...
  net stop ROSCenter >nul 2>&1
  sc.exe delete ROSCenter >nul 2>&1
)

sc.exe create ROSCenter binPath= "\"%EXE%\" -service" start= auto DisplayName= "ROS Center"
if %errorlevel% NEQ 0 (
  echo [ROS Center] Failed to create service.
  pause
  exit /b 1
)

sc.exe description ROSCenter "ROS Center - RouterOS Control Center" >nul 2>&1
net start ROSCenter
if %errorlevel% NEQ 0 (
  echo [ROS Center] Service created but failed to start. Check desktop.log.
  pause
  exit /b 1
)

echo.
echo [ROS Center] Service installed and started.
echo [ROS Center] Allow TCP 10086 (WebUI), UDP 2055 (IPFIX) and UDP 37008 (TZSP) inbound...
netsh advfirewall firewall delete rule name="ROS Center Web" >nul 2>&1
netsh advfirewall firewall add rule name="ROS Center Web" dir=in action=allow protocol=TCP localport=10086 >nul
netsh advfirewall firewall delete rule name="ROS Center IPFIX" >nul 2>&1
netsh advfirewall firewall add rule name="ROS Center IPFIX" dir=in action=allow protocol=UDP localport=2055 >nul
netsh advfirewall firewall delete rule name="ROS Center TZSP" >nul 2>&1
netsh advfirewall firewall add rule name="ROS Center TZSP" dir=in action=allow protocol=UDP localport=37008 >nul

echo [ROS Center] Open http://127.0.0.1:10086 (or http://<this-pc-ip>:10086) in your browser.
echo [ROS Center] Data and logs are in the data folder and desktop.log next to the exe.
echo [ROS Center] Set system env HOST=127.0.0.1 before reinstalling to listen on localhost only.
pause
