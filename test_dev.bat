@echo off
chcp 65001 >nul
setlocal EnableExtensions
REM ============================================================================
REM  MV Hub - ONE-CLICK LOCAL DEV   run on YOUR OWN PC
REM
REM  One double-click starts all local development processes:
REM    - isolated test backend + generation agent: 127.0.0.1:8012
REM    - Vite live frontend:                       this PC:5173 (localhost + LAN IP; auto-falls back to 3173.. if Windows reserves 5173)
REM    - browser:                                  Vite URL above
REM    - login:                                    copied real account
REM
REM  Frontend .tsx/.css edits update immediately. Backend .py edits require this
REM  launcher to be restarted (uvicorn --reload is intentionally not used because
REM  it breaks the generation CLI subprocess).
REM
REM  Data is isolated in backend\data_test and never proxied to the team server.
REM  WARNING: generation still creates REAL Higgsfield jobs and spends REAL credits.
REM
REM  Stop: close this window. Backend/Vite/agent stop; the browser stays open.
REM ============================================================================
set "ROOT=%~dp0"
REM Vite port. Override with FRONTEND_PORT if you need a fixed value. Windows may reserve
REM 5173 (excluded port range, e.g. Hyper-V: netsh interface ipv4 show excludedportrange
REM protocol=tcp) and then listen() fails with EACCES - pick_dev_port.ps1 detects that and
REM moves to the first free candidate (3173, 3174, ...).
if not defined FRONTEND_PORT set "FRONTEND_PORT=5173"
set "DEV_PORT_WANTED=%FRONTEND_PORT%"
for /f "usebackq delims=" %%p in (`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%ROOT%tools\pick_dev_port.ps1" -Preferred %FRONTEND_PORT%`) do set "FRONTEND_PORT=%%p"
if not "%FRONTEND_PORT%"=="%DEV_PORT_WANTED%" echo [dev] Port %DEV_PORT_WANTED% is reserved by Windows ^(excluded port range^). Using %FRONTEND_PORT% instead.
set "BACKEND_PORT=8012"
set "FRONTEND_URL=http://127.0.0.1:%FRONTEND_PORT%"
set "BACKEND=http://127.0.0.1:8012"

REM Isolated backend settings. MV_agent.bat performs the Python/CLI checks, starts
REM the backend first, waits for health, then starts the Vite frontend and opens it.
set "PORT=%BACKEND_PORT%"
REM MVHUB_DEV_DATA_DIR lets the integration room run on the SAME data as dev (docs\WORKROOMS.md,
REM Jay 2026-10-15). Same ports too, so only one of them runs at a time: the port checks below stop the second.
if not defined MVHUB_DEV_DATA_DIR set "MVHUB_DEV_DATA_DIR=%ROOT%backend\data_test"
set "CONTENT_HUB_DATA=%MVHUB_DEV_DATA_DIR%"
set "CONTENT_HUB_DB=%MVHUB_DEV_DATA_DIR%\db\content_hub.db"
set "CONTENT_HUB_AUTH=1"
set "CONTENT_HUB_NO_PROXY=1"
set "CONTENT_HUB_SERVER_SYNC=0"
REM File names (docs\EXPORT_SYNC_DESIGN.md section 7): the copied test DB still points at the real
REM NAS render folder. Downloads here only read names already given and never take a new number.
set "MVHUB_NAMES_READONLY=1"
REM Asset registry (docs\ASSET_REGISTRY.md): this backend is its own server, so it keeps the
REM registry that gives NAS pictures their numbers. Scans run only from the admin window
REM (asset registry tab) and only read the NAS.
if not defined CONTENT_HUB_ASSET_REGISTRY set "CONTENT_HUB_ASSET_REGISTRY=1"
REM MV Board: until it is published on the NAS, install it from the sibling test source
REM (..\MV-board\hub_test_source) when that folder exists. A value set by the caller wins.
for %%I in ("%ROOT%..\MV-board\hub_test_source") do set "MVBOARD_TEST_SOURCE=%%~fI"
if not defined MVHUB_MVBOARD_SOURCE if exist "%MVBOARD_TEST_SOURCE%\published.json" set "MVHUB_MVBOARD_SOURCE=%MVBOARD_TEST_SOURCE%"
set "MVBOARD_TEST_SOURCE="
set "MVHUB_OPEN_URL=%FRONTEND_URL%"
set "MVHUB_DEV_FRONTEND_DIR=%ROOT%frontend"
set "MVHUB_DEV_FRONTEND_PORT=%FRONTEND_PORT%"
set "MVHUB_DEV_FRONTEND_HOST=0.0.0.0"

REM One-launch, memory-only pairing key. The browser login selects the account; the local
REM agent exchanges this key for that session, so CMD never asks for email or hub password.
for /f "delims=" %%s in ('powershell -NoProfile -Command "[guid]::NewGuid().ToString('N')"') do set "CONTENT_HUB_LOCAL_AGENT_PAIR_SECRET=%%s"
if "%CONTENT_HUB_LOCAL_AGENT_PAIR_SECRET%"=="" (
  echo [ERROR] Could not create the local browser-agent pairing key.
  pause
  exit /b 1
)

where npm.cmd >nul 2>nul || (echo [ERROR] Node.js/npm not found - install from nodejs.org. & pause & exit /b 1)

cd /d "%ROOT%frontend" || (echo [ERROR] frontend folder not found. & pause & exit /b 1)
call npm.cmd ls --depth=0 >nul 2>nul
if errorlevel 1 (
  echo [setup] installing frontend packages ^(first time, a few minutes^)...
  call npm.cmd install || (echo [ERROR] npm install failed. & pause & exit /b 1)
)

REM Replace only a previous dev session launched from THIS project root. The helper
REM validates the full process ancestry before stopping anything; unrelated programs
REM using either port are left untouched and still fail the safety checks below.
set "DEV_RESTART_HELPER=%ROOT%tools\replace_dev_session.ps1"
if not exist "%DEV_RESTART_HELPER%" (
  echo [ERROR] Dev restart helper is missing: %DEV_RESTART_HELPER%
  pause
  exit /b 1
)
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%DEV_RESTART_HELPER%" -Root "%ROOT%." -FrontendPort %FRONTEND_PORT% -BackendPort %BACKEND_PORT%
if errorlevel 1 (
  echo.
  echo [ERROR] Could not safely replace the previous dev session.
  pause
  exit /b 1
)

set "PORT_PID="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr "LISTENING" ^| findstr /c:":%FRONTEND_PORT% "') do set "PORT_PID=%%p"
if defined PORT_PID (
  echo.
  echo [ERROR] Vite port %FRONTEND_PORT% is already in use ^(pid %PORT_PID%^).
  echo         Close the previous dev window, then double-click this file again.
  pause
  exit /b 1
)

set "PORT_PID="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr "LISTENING" ^| findstr /c:":%BACKEND_PORT% "') do set "PORT_PID=%%p"
if defined PORT_PID (
  echo.
  echo [ERROR] Test backend port %BACKEND_PORT% is already in use ^(pid %PORT_PID%^).
  echo         Close the previous backend/agent or dev window, then run this file again.
  echo         This prevents two generation agents from running at the same time.
  pause
  exit /b 1
)

echo.
echo [DEV ONE-CLICK] frontend = %FRONTEND_URL%    api/data = %BACKEND%
echo   code = "%ROOT%"    data = "%MVHUB_DEV_DATA_DIR%"
echo   Edit .tsx/.css and save -^> the page updates instantly.
echo   Backend (.py) changes -^> restart this file.
echo   Generation is isolated from the team DB but spends REAL Higgsfield credits.
echo   Log in only in the browser. The local agent follows that browser account automatically.
echo.

REM MV_agent owns the complete lifecycle. In test mode it starts 8012, waits for
REM /api/health, starts 5173, then opens the browser. Closing this window stops
REM the local services only; the browser remains open and shows they are offline.
cd /d "%ROOT%" || (echo [ERROR] Project folder not found. & pause & exit /b 1)
call "%ROOT%MV_agent.bat"
exit /b %ERRORLEVEL%
