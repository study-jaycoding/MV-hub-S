@echo off
chcp 65001 >nul
REM ============================================================================
REM  MV Hub - worker LOCAL launcher (MV_agent)
REM
REM  One double-click does:
REM    1) Start a LOCAL hub on this PC (127.0.0.1). The hub asks you to LOG IN
REM       with your TEAM account (the one admin created on the shared server).
REM       Assets (local-folder browsing), reveal and generation all run on THIS
REM       PC (no remote-server path problems).
REM    2) Check Higgsfield CLI login (needed for generation; token stays local).
REM    3) Open the local hub in your browser -> log in to your team server.
REM    4) Keep a generation agent running so the hub's generate/regenerate
REM       buttons run on your local CLI, and results are pushed to the team
REM       server DB under YOUR account (server-direct: the server is the single
REM       source of truth for data). "Share" just flips a generation to
REM       team-visible; your own work stays private until then.
REM
REM  Team shared-server address has a baked-in default (admins can change it in
REM  the hub's admin window). To override here, uncomment and edit:
REM  set "CONTENT_HUB_SHARED_URL=http://192.168.1.171:8010"
REM
REM  Stop: close this one window - the hub and agent stop; the browser stays open.
REM ============================================================================
setlocal
REM Force Python/pip to UTF-8 (avoid Korean Windows cp949 UnicodeDecodeError on pip install).
set "PYTHONUTF8=1"
set "ROOT=%~dp0"
if "%PORT%"=="" set "PORT=8010"
REM Normal local hubs use the team-server login gate and need no local login. Isolated
REM test_dev may override this to 1 so a copied multi-user DB keeps account boundaries.
if "%CONTENT_HUB_AUTH%"=="" set "CONTENT_HUB_AUTH=0"
REM Backend accepts 1/true/yes/on as enabled - normalize here so the =="1" checks
REM below (app-window mode exclusion, login message) agree with the backend.
if /i "%CONTENT_HUB_AUTH%"=="true" set "CONTENT_HUB_AUTH=1"
if /i "%CONTENT_HUB_AUTH%"=="yes" set "CONTENT_HUB_AUTH=1"
if /i "%CONTENT_HUB_AUTH%"=="on" set "CONTENT_HUB_AUTH=1"
REM Console-ownership hint for app-window mode: capture how the OUTERMOST cmd was
REM started. Double-click = one-shot "cmd /c" (safe to hide this console); a cmd the
REM user keeps open has no /c and must never be hidden. Guard relaunches would see
REM their own /c, so only the very first run captures the value (if not defined).
if not defined MVHUB_CMDCMDLINE set "MVHUB_CMDCMDLINE=%CMDCMDLINE%"
REM Show the manage (PM dashboard) button on the local hub too. Manage DATA is proxied
REM to the shared server; access is still gated by each account's global role. Set 0 to hide.
if "%CONTENT_HUB_MANAGE%"=="" set "CONTENT_HUB_MANAGE=1"
set "CONTENT_HUB_HOST=127.0.0.1"
set "CONTENT_HUB_PORT=%PORT%"
set "HUB=http://127.0.0.1:%PORT%"
REM Normal launches open the built app served by the hub. Development launchers may
REM override only the browser URL (for example Vite on 5173) while keeping HUB as the
REM backend/agent endpoint.
if "%MVHUB_OPEN_URL%"=="" set "MVHUB_OPEN_URL=%HUB%"
REM "MV_agent.bat assets" (tray MV Assets) opens only the Assets window. Guard relaunches
REM inherit the URL, so only the first run appends it.
if /i "%~1"=="assets" if not "%MVHUB_SESSION_GUARDED%"=="1" set "MVHUB_OPEN_URL=%MVHUB_OPEN_URL%/?embed=assets"

REM Prefer tools bundled with the release package. This keeps worker PCs close to
REM zero-install: no Git, no system Python, no system Node needed for normal use.
if exist "%ROOT%runtime\node\node.exe" set "PATH=%ROOT%runtime\node;%PATH%"
REM NOTE: the bundled Higgsfield CLI is intentionally NOT prepended here. A stale
REM bundle would shadow a correct global install. The [4/5] step below picks the CLI
REM whose version matches hf_cli_version.txt and only then puts that one on PATH.

REM Resolve a REAL Python. Release packages may include runtime\python so workers do
REM not need to install Python. The Microsoft Store "python.exe" fake stub is ignored.
set "PY_EXE="
set "PY_ARGS="
if exist "%ROOT%runtime\python\python.exe" (
  set "PY_EXE=%ROOT%runtime\python\python.exe"
  goto :py_resolved
)
py -3 --version >nul 2>nul && (set "PY_EXE=py" & set "PY_ARGS=-3")
if defined PY_EXE goto :py_resolved
python --version 2>nul | findstr /b /c:"Python 3" >nul && set "PY_EXE=python"
:py_resolved
if not defined PY_EXE (
  echo [ERROR] No real Python found ^(the Microsoft Store stub does not count^).
  echo         Fix: download the latest MV Hub release, or install Python from python.org
  echo         and turn OFF Settings ^> Apps ^> App execution aliases ^> python.exe / python3.exe
  pause
  exit /b 1
)
REM Put the complete launcher tree in a Windows kill-on-close Job Object. A
REM plain `start /b` child can otherwise survive after its visible CMD parent
REM is closed. The guarded inner launch inherits every test_dev environment
REM setting and does the actual work below.
if "%MVHUB_SESSION_GUARDED%"=="1" goto :session_guarded
if not exist "%ROOT%run_agent_session.py" (
  echo [ERROR] run_agent_session.py is missing. Run update_git.bat first.
  pause
  exit /b 1
)
"%PY_EXE%" %PY_ARGS% "%ROOT%run_agent_session.py" "%~f0"
set "SESSION_EXIT=%ERRORLEVEL%"
if not "%SESSION_EXIT%"=="0" (
  echo.
  echo [ERROR] MV Hub could not start ^(exit %SESSION_EXIT%^).
  echo         Run update_release.bat to verify and repair this installation.
  echo         If repair also fails, keep this window open and send its error text.
  if not "%MVHUB_NO_PAUSE%"=="1" pause
)
exit /b %SESSION_EXIT%
:session_guarded
set "MVHUB_BOOT_NONCE="
REM Only the installed local helper initializes activation. Inherited update intent
REM must match this installation's fixed control/journal paths before it is accepted.
if exist "%ROOT%update_release_contract.ps1" (
  set "MVHUB_BOOT_ROOT=%ROOT%"
  for /f "tokens=1,2 delims=:" %%A in ('powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; . (Join-Path $env:MVHUB_BOOT_ROOT 'update_release_contract.ps1'); Initialize-WorkerActivation -Root $env:MVHUB_BOOT_ROOT"') do if "%%A"=="READY" set "MVHUB_BOOT_NONCE=%%B"
  if not defined MVHUB_BOOT_NONCE exit /b 1
)
if defined MVHUB_BOOT_NONCE (
  set "MVHUB_EXECUTION_NONCE=%MVHUB_BOOT_NONCE%"
  set "MVHUB_ACTIVATION_ROOT=%ROOT:~0,-1%"
  set "MVHUB_ACTIVATION_CONTROL=%ROOT%.install-activation.json"
  set "MVHUB_PROCESS_ROLE=worker"
)
echo     Using Python: "%PY_EXE%" %PY_ARGS%

set "HAVE_NPM="
set "NPM_CMD="
where npm.cmd >nul 2>nul && (set "HAVE_NPM=1" & set "NPM_CMD=npm.cmd")

echo.
echo [1/5] Preparing frontend...
cd /d "%ROOT%frontend" || goto :err
if not exist dist (
  if not defined HAVE_NPM (
    echo [ERROR] frontend\dist is missing and Node.js/npm is not installed.
    echo         Release packages should already contain frontend\dist.
    pause
    exit /b 1
  )
  if not exist node_modules (
    echo     node_modules missing - restoring locked packages ^(npm ci^)
    call %NPM_CMD% ci --include=dev --no-audit --no-fund || goto :err
  )
  echo     dist missing - building once. ^(Use update_git.bat to refresh later.^)
  call %NPM_CMD% run build || goto :err
  goto :frontend_ready
)
:frontend_ready

echo [2/5] Checking backend dependencies...
REM Install when EITHER a package is missing OR requirements.txt changed since the last
REM successful install. The import-only check is a fast path, but it cannot see version
REM drift: after a release update bumps requirements.txt, old packages still import fine
REM and the hub would silently run on stale versions. The hash marker closes that gap.
set "REQ=%ROOT%backend\requirements.txt"
set "DEP_MARK=%ROOT%backend\.deps_installed"
set "REQ_HASH="
for /f "skip=1 delims=" %%h in ('certutil -hashfile "%REQ%" MD5 2^>nul') do if not defined REQ_HASH set "REQ_HASH=%%h"
set "OLD_HASH="
if exist "%DEP_MARK%" set /p OLD_HASH=<"%DEP_MARK%"
set "NEED_DEPS="
"%PY_EXE%" %PY_ARGS% -c "import fastapi, uvicorn, pydantic, websockets, multipart, PIL" >nul 2>nul || set "NEED_DEPS=1"
if not "%REQ_HASH%"=="%OLD_HASH%" set "NEED_DEPS=1"
if defined NEED_DEPS (
  echo     Installing/updating backend Python packages...
  "%PY_EXE%" %PY_ARGS% -m pip install -r "%REQ%" || goto :err
  if defined REQ_HASH (> "%DEP_MARK%" echo %REQ_HASH%)
)

echo [3/5] Selecting the pinned Higgsfield CLI ^(before the hub starts^)...
REM Do this BEFORE launching the hub: serve.py inherits PATH at start and cli_bridge
REM resolves the CLI via shutil.which. Selecting/adding the CLI only after the hub
REM started would leave the hub (model list/cost/workspace APIs) blind to a bundled
REM CLI on release PCs.
set "RUN_AGENT=1"
set "HF="
set "_CLI_UNCONFIRMED="
set "HF_CLI_VERSION="
set "HF_CLI_PIN_FILE=%ROOT%hf_cli_version.txt"
REM Match the backend's utf-8-sig rule. set /p leaves a UTF-8 BOM in the value.
if exist "%HF_CLI_PIN_FILE%" for /f "delims=" %%x in ('""%PY_EXE%" %PY_ARGS% "%ROOT%backend\app\services\read_utf8_sig_first_line.py" "%HF_CLI_PIN_FILE%""') do if not defined HF_CLI_VERSION set "HF_CLI_VERSION=%%x"
set "HF_CLI_PIN_FILE="
REM trim stray leading/trailing spaces a re-saved pin file might add.
for /f "tokens=* delims= " %%x in ("%HF_CLI_VERSION%") do set "HF_CLI_VERSION=%%x"
set "BUNDLED=%ROOT%runtime\higgsfield\higgsfield.cmd"
set "LOCAL_HF=%ROOT%.mvhub-runtime\higgsfield\higgsfield.exe"
if not defined HF_CLI_VERSION (
  echo [warn] hf_cli_version.txt missing/empty - generation off for safety; browsing still works.
  goto :cli_selected
)
REM Pick the CLI whose version == the pin: prefer the bundled copy (zero-install),
REM then a matching global install, else install the pinned version globally.
REM @latest is intentionally avoided: Higgsfield ships breaking changes often.
REM Install only when no CLI was found, or a version was READ and is wrong. If any CLI's version
REM could not be confirmed (_CLI_UNCONFIRMED), skip the unbounded npm install and go on.
if exist "%BUNDLED%" call :try_cli "%BUNDLED%"
if not defined HF if exist "%LOCAL_HF%" call :try_cli "%LOCAL_HF%"
where higgsfield >nul 2>nul && call :try_cli "higgsfield"
if not defined HF if not defined _CLI_UNCONFIRMED if defined HAVE_NPM (
  echo     Installing pinned Higgsfield CLI @%HF_CLI_VERSION% ^(one time^)...
  call %NPM_CMD% install -g @higgsfield/cli@%HF_CLI_VERSION%
  where higgsfield >nul 2>nul && call :try_cli "higgsfield"
)
:cli_selected
if defined HF (
  echo     Using Higgsfield CLI %HF_CLI_VERSION%: %HF%
  REM Global installs are already on PATH; a bundled match must be prepended here so
  REM BOTH the hub (started next) and agent_push resolve the same pinned CLI.
  if /i "%HF%"=="%BUNDLED%" set "PATH=%ROOT%runtime\higgsfield;%PATH%"
  if /i "%HF%"=="%LOCAL_HF%" set "PATH=%ROOT%.mvhub-runtime\higgsfield;%PATH%"
) else if defined _CLI_UNCONFIRMED (
  echo [warn] Could not confirm the Higgsfield CLI version - no answer in time, an error, or
  echo        unreadable output. Generation off for this run; browsing/Assets still work.
  echo        Re-run MV_agent.bat later.
  set "RUN_AGENT=0"
) else (
  echo [warn] No pinned Higgsfield CLI available - generation off; browsing/Assets still work.
  set "RUN_AGENT=0"
)

echo [4/5] Starting local hub ^(background; log: backend\hub.log^)  %HUB%
REM Stop any hub left running on this port from a previous launch. Without this, an old
REM backend process keeps the port and the freshly-updated code never takes effect
REM (symptom: code updates do not apply until the machine reboots).
REM The helper verifies an exact absolute backend\serve.py command-line token and
REM rechecks process identity immediately before stopping it. Foreign owners fail closed.
REM Guard: older release bundles shipped without tools\ - skip quietly instead of a red
REM PowerShell "-File does not exist" error on worker PCs.
if exist "%ROOT%tools\stop_local_hub_on_port.ps1" (
  REM Nothing on this port = nothing to stop. netstat answers in ~0.07s, PowerShell takes ~1s just
  REM to start (2026-11-07). Skip ONLY when netstat itself worked AND no line has the port; any
  REM line (listening, connected, closing) or a failed netstat still runs the full owner check.
  REM One netstat run, no temp file: a failed netstat adds a marker line that findstr also looks for,
  REM so failure counts as "found". findstr exit 1 = no line (skip), 0 = found, 2 = error (check).
  set "_PORT_BUSY=1"
  (netstat -ano 2>nul || echo MVHUB_NETSTAT_FAILED) | findstr /c:":%PORT% " /c:"MVHUB_NETSTAT_FAILED" >nul
  if errorlevel 1 if not errorlevel 2 set "_PORT_BUSY="
  if defined _PORT_BUSY (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%tools\stop_local_hub_on_port.ps1" -Port %PORT%
    if errorlevel 1 (
      echo [ERROR] Port %PORT% could not be cleared safely - another process owns it.
      echo         Close any old MV Hub / MV agent windows ^(or reboot^), then run this launcher again.
      goto :err
    )
  )
) else (
  echo [warn] tools\stop_local_hub_on_port.ps1 missing - skipping port cleanup.
)
REM Run the hub in the background of THIS window (no separate window). Its log goes to a
REM file so this one window stays clean and shows the agent. Closing this window stops both.
cd /d "%ROOT%backend"
start "" /b cmd /c ""%PY_EXE%" %PY_ARGS% "%ROOT%backend\serve.py" > hub.log 2>&1"
cd /d "%ROOT%"

echo     Waiting for the hub to come up...
set /a _tries=0
:waitloop
set /a _tries+=1
curl -fsS -o nul "%HUB%/api/health" 2>nul && goto :hubup
if %_tries% geq 40 (
  if defined MVHUB_DEV_FRONTEND_DIR (
    echo [ERROR] Test backend did not become healthy. Vite will not be started.
    goto :err
  )
  echo [warn] hub is slow to respond - continuing anyway.
  goto :hubup
)
timeout /t 1 /nobreak >nul
goto :waitloop
:hubup

REM test_dev hook: only the isolated live-development launcher defines these values.
REM Start Vite AFTER the backend health check so an already-open 5173 tab can never
REM reconnect while 8012 is still unavailable. Normal MV_agent launches are unchanged.
if defined MVHUB_DEV_FRONTEND_DIR (
  call :start_dev_frontend
  if errorlevel 1 goto :err
)

REM --- Code/CLI version gate (after hub up so the proxying hub can reach the shared server). ---
REM The hub compares our code pin (hf_cli_version.txt) to the server's expected CLI version. If they
REM differ, our CODE is behind the team server; updating only the CLI would break stale code (1.x
REM renamed flags), so generation stays OFF until the code is updated. Server unreachable / standalone
REM / old hub without the endpoint -> empty output -> proceed (offline-safe).
"%PY_EXE%" %PY_ARGS% -c "import urllib.request,json,sys; d=json.loads(urllib.request.urlopen(sys.argv[1]+'/api/cli-check',timeout=10).read().decode()); print(d.get('status',''))" "%HUB%" > "%TEMP%\mvhub_clichk.txt" 2>nul
set "_CLICHK="
if exist "%TEMP%\mvhub_clichk.txt" set /p _CLICHK=<"%TEMP%\mvhub_clichk.txt"
del "%TEMP%\mvhub_clichk.txt" >nul 2>nul
REM Point at the updater this install actually has. A release install (unzipped from the server)
REM has no .git and does not ship update_git.bat - telling those users to run it sends them to a
REM file that is not there, which is exactly how a worker stayed stuck on an old CLI pin
REM (2026-09-03 field report). Git clones (dev/server) keep the git path.
REM No parentheses in this value on purpose - it is expanded inside an if^(...^) block below.
set "MVHUB_UPDATE_HINT=update_release.bat   - or in the app: Settings then Program update"
if exist "%ROOT%.git" set "MVHUB_UPDATE_HINT=update_git.bat"
if /i "%_CLICHK%"=="code_stale" (
  echo.
  echo  [action needed] Your code is behind the team server ^(it expects a different CLI version^).
  echo  Generation is OFF until you update your code. Run:  %MVHUB_UPDATE_HINT%
  echo  Then re-run MV_agent.bat.
  echo  ^(Updating only the CLI is unsafe - old code can break on a newer CLI.^)
  echo.
  set "RUN_AGENT=0"
  goto :agent_stage
)

REM --- Higgsfield login + workspace (AFTER the hub is up; interactive). ---
REM Every non-interactive CLI call on this startup path goes through agent_push.py with a time
REM limit, and a stalled CLI tree is killed, so a hung CLI cannot block the app window. Only
REM 'auth login' is unbounded on purpose - a person signs in in the browser.
REM --startup-token exits 0 = signed in, 4 = sign-in needed, anything else = could not confirm
REM (no login prompt then; the account check below reports it).
if not defined HF goto :agent_stage
"%PY_EXE%" %PY_ARGS% "%ROOT%agent_push.py" --startup-token "%HF%" >nul 2>nul
if "%ERRORLEVEL%"=="4" (
  echo     Login required - a browser window will open to sign in to Higgsfield.
  call "%HF%" auth login
)
REM CLI 1.x requires a selected workspace; generate fails (rc!=0) without one.
REM When NONE is selected, default to the shared (non-personal) workspace - this is a team tool.
REM Only kicks in if nothing is chosen yet - an existing choice (incl. personal) is respected.
REM 'team' AND 'enterprise' plans both count as shared (enterprise upgrade broke the old
REM plan_type=='team' filter and new installs fell through to the manual prompt).
REM Falls back to the single workspace. Multiple shared candidates -> ask below (avoid wrong billing).
REM agent_push.py --startup-autoselect: list and set each have a time limit and the stalled CLI tree
REM is killed, so a hung CLI cannot block the account check below. A failed list skips quietly;
REM the set is never retried.
"%PY_EXE%" %PY_ARGS% "%ROOT%agent_push.py" --startup-autoselect "%HF%" >nul 2>nul
REM Read-only account check, classified - not one exit code. A single 'account status' failure,
REM even a brief network error, used to read as 'no workspace selected' and kept the agent OFF
REM for the whole run. agent_push.py --startup-check asks up to 3 times, 1s and 2s apart, and
REM exits 0 = OK, 3 = no workspace selected, 4 = sign-in needed, anything else = could not confirm.
REM Healthy = one CLI call; its output is captured once and shown below.
"%PY_EXE%" %PY_ARGS% "%ROOT%agent_push.py" --startup-check "%HF%" > "%TEMP%\mvhub_acct_status.tmp" 2>&1
set "_ACCT_RC=%ERRORLEVEL%"
if "%_ACCT_RC%"=="0" goto :acct_ok
echo.
if "%_ACCT_RC%"=="3" (
  echo  [action needed] No Higgsfield workspace selected - generation is OFF until you set one.
  echo     run:  higgsfield workspace set [id]   then re-run MV_agent.bat. Your workspaces:
) else if "%_ACCT_RC%"=="4" (
  echo  [action needed] Higgsfield sign-in is missing or expired - generation is OFF.
  echo     run:  higgsfield auth login   then re-run MV_agent.bat.
) else (
  echo  [warn] Could not confirm the Higgsfield account after 3 tries - network or CLI did not answer.
  echo         This is not a login or workspace problem. Generation is OFF for this run;
  echo         check the connection, then re-run MV_agent.bat.
)
type "%TEMP%\mvhub_acct_status.tmp"
echo.
set "RUN_AGENT=0"
goto :acct_done
:acct_ok
echo.
echo  ===========================================================================
echo   YOUR HIGGSFIELD CLI ACCOUNT ^(verify FIRST^) - shown below.
echo   Log in to the hub with the SAME email. Your generations are pushed to the
echo   team server under that account; a different hub login will be REJECTED.
echo   If they differ, the running agent will OFFER to switch the CLI account
echo   for you ^(answer y^) - no separate login script needed.
echo  ===========================================================================
type "%TEMP%\mvhub_acct_status.tmp"
echo  ===========================================================================
echo.
:acct_done
if exist "%TEMP%\mvhub_acct_status.tmp" del "%TEMP%\mvhub_acct_status.tmp" >nul 2>nul

:agent_stage
REM --- App-window mode (preferred): the MV Hub window itself becomes the lifetime
REM anchor. Closing that window stops the hub and agent; the console hides itself
REM once the window is up (double-click launches only - a user shell stays visible).
REM Requires Edge or Chrome, AUTH off, no dev frontend, no pair-secret. Anything
REM else falls back to the classic console flow below (unchanged).
set "MVHUB_APP_MODE="
if not "%MVHUB_NO_BROWSER%"=="1" if not defined MVHUB_DEV_FRONTEND_DIR if not "%CONTENT_HUB_AUTH%"=="1" if "%CONTENT_HUB_LOCAL_AGENT_PAIR_SECRET%"=="" (
  "%PY_EXE%" %PY_ARGS% "%ROOT%run_agent_session.py" --app-probe >nul 2>nul
  if not errorlevel 1 set "MVHUB_APP_MODE=1"
)
if "%MVHUB_APP_MODE%"=="1" goto :app_window_stage
echo [5/5] Opening the app + keeping the generation agent running ^(closing this window stops it^)
echo     Browser: %MVHUB_OPEN_URL%
if not "%MVHUB_NO_BROWSER%"=="1" (
  REM The browser is user UI, so launch it outside the kill-on-close Job Object.
  REM Closing this CMD must stop local services without closing the browser itself.
  "%PY_EXE%" %PY_ARGS% "%ROOT%run_agent_session.py" --open-url "%MVHUB_OPEN_URL%"
  if errorlevel 1 echo [warn] Browser could not be opened automatically - use the URL above.
)
echo.
if "%RUN_AGENT%"=="1" (
  if not "%CONTENT_HUB_LOCAL_AGENT_PAIR_SECRET%"=="" (
    echo [login] Waiting for the browser login - no CMD email/password input is needed.
    "%PY_EXE%" %PY_ARGS% "%ROOT%agent_push.py" --server %HUB% --pair-secret "%CONTENT_HUB_LOCAL_AGENT_PAIR_SECRET%" --watch 30
  ) else if "%CONTENT_HUB_AUTH%"=="1" (
    echo [login] The browser and generation agent must use the same account.
    "%PY_EXE%" %PY_ARGS% "%ROOT%agent_push.py" --server %HUB% --email "%MVHUB_AGENT_EMAIL%" --watch 30
  ) else (
    "%PY_EXE%" %PY_ARGS% "%ROOT%agent_push.py" --server %HUB% --token local --watch 30
  )
) else (
  echo [info] Generation agent is not running - see the reason shown above.
  echo [info] The local hub is open. Close this window to stop the local hub.
  pause
)
echo.
echo [stopped] Agent and local services stopped. The browser remains open.
pause
call :stop_dev_frontend
exit /b 0

REM ---------------------------------------------------------------------------
REM App-window mode. The watcher opens (or adopts) the MV Hub app window with a
REM dedicated browser profile, hides this console once the window is confirmed,
REM and returns 0 when every app window is closed. NO pause on the normal path -
REM returning here must end the guarded batch so the Job cleanup can stop the
REM hub and agent. Abnormal returns re-show the console first (watcher side).
REM ---------------------------------------------------------------------------
:app_window_stage
echo [5/5] Opening the MV Hub app window ^(close that window to stop everything^)
if "%RUN_AGENT%"=="1" (
  REM stdin=nul keeps the agent non-interactive in the hidden console - its
  REM prompts are isatty-gated. Output still reaches backend\agent.log for the
  REM in-app Host panel.
  start "" /b cmd /c ""%PY_EXE%" %PY_ARGS% "%ROOT%agent_push.py" --server %HUB% --token local --watch 30 < nul"
) else (
  echo [info] Generation agent is OFF - see the reason above. Browsing still works.
)
"%PY_EXE%" %PY_ARGS% "%ROOT%run_agent_session.py" --app-window "%MVHUB_OPEN_URL%"
if errorlevel 1 (
  echo.
  echo [warn] App window mode ended abnormally - see backend\hub.log and backend\agent.log.
  echo        Opening a normal browser tab instead. Close THIS window to stop the hub.
  "%PY_EXE%" %PY_ARGS% "%ROOT%run_agent_session.py" --open-url "%MVHUB_OPEN_URL%" >nul 2>nul
  pause
  exit /b 1
)
exit /b 0

REM ---------------------------------------------------------------------------
REM test_dev-only Vite lifecycle. The backend is already healthy when this runs.
REM ---------------------------------------------------------------------------
:start_dev_frontend
if "%MVHUB_DEV_FRONTEND_PORT%"=="" (
  echo [ERROR] MVHUB_DEV_FRONTEND_PORT is missing.
  exit /b 1
)
if "%MVHUB_DEV_FRONTEND_HOST%"=="" set "MVHUB_DEV_FRONTEND_HOST=127.0.0.1"
echo [dev] Backend is healthy. Starting Vite on %MVHUB_OPEN_URL% ...
cd /d "%MVHUB_DEV_FRONTEND_DIR%" || exit /b 1
set "_DEV_VITE_PID="
set "_DEV_EXISTING_PID="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr "LISTENING" ^| findstr /c:":%MVHUB_DEV_FRONTEND_PORT% "') do if not defined _DEV_EXISTING_PID set "_DEV_EXISTING_PID=%%p"
if defined _DEV_EXISTING_PID (
  echo [ERROR] Port %MVHUB_DEV_FRONTEND_PORT% is already in use by PID %_DEV_EXISTING_PID%.
  echo [ERROR] Stop the existing process and run test_dev.bat again.
  set "_DEV_EXISTING_PID="
  cd /d "%ROOT%"
  exit /b 1
)
start "" /b cmd /d /c "npm.cmd run dev -- --host %MVHUB_DEV_FRONTEND_HOST% --port %MVHUB_DEV_FRONTEND_PORT% --strictPort"
set /a _DEV_VITE_TRIES=0
:wait_dev_frontend
set /a _DEV_VITE_TRIES+=1
curl -fsS -o nul "%MVHUB_OPEN_URL%" 2>nul && goto :dev_frontend_ready
if %_DEV_VITE_TRIES% geq 30 goto :dev_frontend_error
timeout /t 1 /nobreak >nul
goto :wait_dev_frontend

:dev_frontend_ready
for /f "tokens=5" %%p in ('netstat -ano ^| findstr "LISTENING" ^| findstr /c:":%MVHUB_DEV_FRONTEND_PORT% "') do if not defined _DEV_VITE_PID set "_DEV_VITE_PID=%%p"
set "_DEV_EXISTING_PID="
cd /d "%ROOT%"
exit /b 0

:dev_frontend_error
echo [ERROR] Vite did not start on %MVHUB_OPEN_URL%.
call :stop_dev_frontend
cd /d "%ROOT%"
exit /b 1

:stop_dev_frontend
if defined _DEV_VITE_PID taskkill /f /t /pid %_DEV_VITE_PID% >nul 2>nul
set "_DEV_VITE_PID="
exit /b 0

REM ---------------------------------------------------------------------------
REM :try_cli  %1 = a Higgsfield CLI (quoted path or bare name).
REM Sets HF=%~1 only if that CLI reports the pinned version. No-op once HF is set.
REM Used to choose the exact binary matching hf_cli_version.txt (avoids the stale
REM bundled-CLI shadowing a good global install, and vice-versa).
REM 'version' runs through agent_push.py --startup-version: time limit + stalled CLI tree killed,
REM always prints one word: the version read from a clean run (second word of the first line
REM with two or more words, as tokens=2 did), or ? when it could not be confirmed - bad exit,
REM empty or unreadable output, no answer in time, could not run. No output at all (the helper
REM itself failed) also counts as ?. Then _CLI_UNCONFIRMED is set and npm install is skipped.
REM ---------------------------------------------------------------------------
:try_cli
if defined HF exit /b 0
set "_CLIVER="
for /f "delims=" %%v in ('""%PY_EXE%" %PY_ARGS% "%ROOT%agent_push.py" --startup-version "%~1""') do if not defined _CLIVER set "_CLIVER=%%v"
if not defined _CLIVER set "_CLIVER=?"
if "%_CLIVER%"=="?" set "_CLI_UNCONFIRMED=1"
if "%_CLIVER%"=="%HF_CLI_VERSION%" set "HF=%~1"
exit /b 0

:err
call :stop_dev_frontend
echo.
echo [ERROR] a step above failed - aborting.
pause
exit /b 1
