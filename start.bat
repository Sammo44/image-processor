@echo off
rem Light Table launcher for Windows: installs on first run, then starts the app and opens your browser.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org, then run this again.
  pause
  exit /b 1
)
node -e "const [a,b]=process.versions.node.split(String.fromCharCode(46)).map(Number);process.exit(a>20||(a===20&&b>=9)?0:1)"
if errorlevel 1 (
  echo Light Table needs Node.js 20.9 or newer. Update from https://nodejs.org.
  pause
  exit /b 1
)
if not exist "node_modules\sharp" (
  echo First run: installing Light Table, this needs the internet once...
  call npm ci --no-audit --no-fund
  if errorlevel 1 (
    echo The install failed. Check your internet connection and run this again.
    pause
    exit /b 1
  )
)
node server.js --open
pause
