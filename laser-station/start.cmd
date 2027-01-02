@echo off
rem Starts the laser program. Keep this window open while products are marked.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0laser-station.ps1"
echo.
pause
