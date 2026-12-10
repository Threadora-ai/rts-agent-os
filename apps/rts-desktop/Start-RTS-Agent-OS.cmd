@echo off
setlocal
set "APP_DIR=%~dp0"
cd /d "%APP_DIR%"

if not exist "%APP_DIR%node_modules\electron\dist\electron.exe" (
	echo [RTS-Agent OS] Electron runtime not found at "%APP_DIR%node_modules\electron\dist\electron.exe"
	exit /b 1
)

if not exist "%APP_DIR%dist\renderer\app.js" (
	echo [RTS-Agent OS] Renderer bundle missing. Run: node scripts\build.mjs
	exit /b 1
)

if /i "%RTS_LAUNCH_WAIT%"=="1" (
	"%APP_DIR%node_modules\electron\dist\electron.exe" "%APP_DIR%." %*
	exit /b %ERRORLEVEL%
)

start "" "%APP_DIR%node_modules\electron\dist\electron.exe" "%APP_DIR%." %*
endlocal
