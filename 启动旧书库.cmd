@echo off
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\pythonw.exe" (
  echo Please install Reader dependencies in .venv first. See reader\README.md.
  pause
  exit /b 1
)
start "" ".venv\Scripts\pythonw.exe" -m reader
