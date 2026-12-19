@echo off
rem Open the operator workbench using the workspace environment configured by the Harness launcher.
setlocal
if not defined MAGPIE_API_KEY set "MAGPIE_API_KEY=magpie"
call "%~dp0harness.cmd" workbench --open
exit /b %errorlevel%
