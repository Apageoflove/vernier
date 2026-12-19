@echo off
rem Run Harness with the Node on PATH (or an explicit HARNESS_NODE) and a checkout-specific process environment.
setlocal
rem Record an explicit Node before supplying the PATH default.
set "HARNESS_NODE_FROM_CALLER="
if defined HARNESS_NODE set "HARNESS_NODE_FROM_CALLER=1"
if not defined HARNESS_NODE set "HARNESS_NODE=node.exe"
rem Only the two exact F: development checkouts use the workspace environment.
if /i "%~dp0"=="F:\harness\continuation-worktree\" goto :development_env
if /i not "%~dp0"=="F:\harness\harness\" goto :installed_env
rem Preserve the original checkout's fixed data root.
set "HARNESS_DATA_ROOT=F:\harness\data"
:development_env
rem Both development checkouts use the local OpenCode fallback only if no Node was supplied.
if not defined HARNESS_NODE_FROM_CALLER if exist "E:\agent\opencode\bin\node.exe" set "HARNESS_NODE=E:\agent\opencode\bin\node.exe"
if not defined HARNESS_DATA_ROOT set "HARNESS_DATA_ROOT=F:\harness\data"
set "HARNESS_PROTECT_SYSTEM_DRIVE=1"
set "HOME=%HARNESS_DATA_ROOT%\home"
set "USERPROFILE=%HOME%"
set "APPDATA=%HOME%\roaming"
set "LOCALAPPDATA=%HOME%\local"
set "TEMP=F:\harness\tmp"
set "XDG_CACHE_HOME=F:\harness\cache"
set "XDG_CONFIG_HOME=%HOME%\config"
set "XDG_STATE_HOME=%HOME%\state"
set "PI_CODING_AGENT_DIR=%HARNESS_DATA_ROOT%\pi"
set "PIP_CACHE_DIR=%XDG_CACHE_HOME%\pip"
set "UV_CACHE_DIR=%XDG_CACHE_HOME%\uv"
set "HF_HOME=%XDG_CACHE_HOME%\huggingface"
set "PLAYWRIGHT_BROWSERS_PATH=%XDG_CACHE_HOME%\ms-playwright"
set "ELECTRON_CACHE=%XDG_CACHE_HOME%\electron"
set "ELECTRON_BUILDER_CACHE=%XDG_CACHE_HOME%\electron-builder"
set "PUPPETEER_CACHE_DIR=%XDG_CACHE_HOME%\puppeteer"
set "COREPACK_HOME=%XDG_CACHE_HOME%\corepack"
set "PNPM_HOME=%XDG_CACHE_HOME%\pnpm"
set "YARN_CACHE_FOLDER=%XDG_CACHE_HOME%\yarn"
set "CARGO_HOME=%XDG_CACHE_HOME%\cargo"
set "GOCACHE=%XDG_CACHE_HOME%\go-build"
set "TORCH_HOME=%XDG_CACHE_HOME%\torch"
set "WHISPER_CACHE=%XDG_CACHE_HOME%\whisper"
set "HYPERFRAMES_CACHE=%XDG_CACHE_HOME%\hyperframes"
goto :common_env
:installed_env
rem Share the installed desktop app's data root through the pointer it writes (see docs/desktop.md); reads only.
rem The discovery needs the caller's own %APPDATA%. Everything else stays as the caller set it: an explicit HARNESS_NODE
rem is passed through, src/cli.ts scopes the runtime environment to the resolved data root, and no directory of the
rem original development machine is used.
if not defined HARNESS_DATA_ROOT if not defined HARNESS_DATA_POINTER call :desktop_pointer
:common_env
if defined TEMP set "TMP=%TEMP%"
if defined TEMP set "TMPDIR=%TEMP%"
if not defined XDG_DATA_HOME if defined XDG_STATE_HOME set "XDG_DATA_HOME=%XDG_STATE_HOME%"
if defined XDG_CACHE_HOME set "npm_config_cache=%XDG_CACHE_HOME%\npm"
"%HARNESS_NODE%" --disable-warning=ExperimentalWarning "%~dp0src\cli.ts" %*
exit /b %errorlevel%

:desktop_pointer
rem Discover the installed pointer with the caller's own %APPDATA%.
call :registered_pointer e7776287-152f-5d10-bffb-d9811c65d386 trutina-data
if not defined HARNESS_DATA_POINTER if defined APPDATA if exist "%APPDATA%\Trutina\current-data-root.json" set "HARNESS_DATA_POINTER=%APPDATA%\Trutina\current-data-root.json"
if not defined HARNESS_DATA_POINTER call :registered_pointer c7865fee-5ec5-5677-8cd1-a33555e825b8 data
if not defined HARNESS_DATA_POINTER if defined APPDATA if exist "%APPDATA%\ZhihengHarness\current-data-root.json" set "HARNESS_DATA_POINTER=%APPDATA%\ZhihengHarness\current-data-root.json"
exit /b 0

:registered_pointer
set "HARNESS_DESKTOP_ICON="
for /f "tokens=1,2,*" %%A in ('reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\%~1" /v DisplayIcon /reg:64 2^>nul') do if /i "%%A"=="DisplayIcon" set "HARNESS_DESKTOP_ICON=%%C"
if not defined HARNESS_DESKTOP_ICON for /f "tokens=1,2,*" %%A in ('reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\%~1" /v DisplayIcon 2^>nul') do if /i "%%A"=="DisplayIcon" set "HARNESS_DESKTOP_ICON=%%C"
if defined HARNESS_DESKTOP_ICON for %%F in ("%HARNESS_DESKTOP_ICON:,0=%") do call :set_registered_pointer "%%~dpF." "%~2"
set "HARNESS_DESKTOP_ICON="
exit /b 0

:set_registered_pointer
if exist "%~1\%~2\current-data-root.json" set "HARNESS_DATA_POINTER=%~1\%~2\current-data-root.json"
exit /b 0
