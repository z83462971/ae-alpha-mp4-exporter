@echo off
setlocal enabledelayedexpansion

set "SCRIPT_DIR=%~dp0"
for %%I in ("%SCRIPT_DIR%..") do set "REPO_ROOT=%%~fI"
set "PLUGIN_SRC=%REPO_ROOT%\plugin"
set "EXT_ID=com.alpha.mp4exporter"
set "EXT_DIR=%APPDATA%\Adobe\CEP\extensions"
set "TARGET_PATH=%EXT_DIR%\%EXT_ID%"

echo ==^> Enabling Adobe CEP PlayerDebugMode (CSXS.9 ~ CSXS.13)...
for %%V in (9 10 11 12 13) do (
  reg add "HKCU\Software\Adobe\CSXS.%%V" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul 2>&1
)

if not exist "%EXT_DIR%" mkdir "%EXT_DIR%"

if exist "%TARGET_PATH%" (
  echo ==^> Removing previous installation: "%TARGET_PATH%"
  rmdir /s /q "%TARGET_PATH%"
)

echo ==^> Copying plugin files to: "%TARGET_PATH%"
xcopy "%PLUGIN_SRC%" "%TARGET_PATH%" /E /I /Y /Q >nul

echo.
echo [OK] Installation complete (with bundled FFmpeg)!
echo 1. Restart After Effects
echo 2. Open: Window -^> Extensions -^> Alpha 动效导出器 (MP4/WebP/PNG)
echo 3. Ready to export MP4 / WebP / PNG Sequence / Current Frame out of the box!
echo.
pause
