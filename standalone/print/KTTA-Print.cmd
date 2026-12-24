@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
REM Windowsの本部端末で、既定プリンターを確認してから対戦票の自動印刷画面を開く。
if not defined LOCALAPPDATA goto missing
set "chrome=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%chrome%" set "chrome=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%chrome%" set "chrome=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"
if not exist "%chrome%" goto missing
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$p = @(Get-CimInstance -ClassName Win32_Printer -Filter 'Default = TRUE' -ErrorAction Stop); if ($p.Count -ne 1 -or $p[0].WorkOffline -or $p[0].Name -match 'PDF|OneNote|XPS|Fax' -or $p[0].PortName -match '^(FILE|PORTPROMPT):') { exit 1 }; Write-Output $p[0].Name"
if errorlevel 1 goto printer
echo テスト票が出たことを確認してください。大会終了時は専用のChromeを閉じてください。
start "" "%chrome%" --user-data-dir="%LOCALAPPDATA%\KTTA-Print-__SITE__" --no-first-run --no-default-browser-check --disable-sync --disable-background-mode --kiosk-printing --app="__DESK_URL__"
exit /b %errorlevel%
:missing
echo Google Chrome が見つかりません。インストール先を確認してください。
pause
exit /b 1
:printer
echo 本部のプリンターを既定に設定し、接続と電源を確認してください。
pause
exit /b 1
