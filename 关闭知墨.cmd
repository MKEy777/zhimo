@echo off
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0studio\launch.ps1" -StopServer
if errorlevel 1 (
  pause
  exit /b 1
)
