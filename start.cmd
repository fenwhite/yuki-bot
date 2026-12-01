@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "NODE=node"
where node >nul 2>nul
if errorlevel 1 (
  set "NODE=D:\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
)

echo [bridge] node = %NODE%
echo [bridge] cwd  = %CD%
echo.

"%NODE%" src\index.mjs

echo.
echo [bridge] exited with code %errorlevel%
pause
