@echo off
setlocal DisableDelayedExpansion
set "NODE_PATH="
set "NODE_OPTIONS="
"%~dp0node.exe" "%~dp0launch.mjs" %*
exit /b %errorlevel%
