@echo off
setlocal EnableExtensions DisableDelayedExpansion

rem Builds the engine and the generators of the examples:  build_x64.bat [clean]
rem The work is in build.ts, the same on Linux and macOS (plan linux-macos, LMX8.3); the Bun comes from the workspace.
call "%~dp0..\..\HostKitCore\scripts\run-with-bun.bat" "%~dp0build.ts" %*
exit /b %ERRORLEVEL%
