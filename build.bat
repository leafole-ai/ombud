@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

set "NODE_VERSION=%OMBUD_BUILD_NODE_VERSION%"
if "%NODE_VERSION%"=="" set "NODE_VERSION=24.22.1"
set "FUSE=NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"

echo === Ombud native build (Windows x64) ===
echo Node (base): v%NODE_VERSION%

where node >nul 2>&1
if errorlevel 1 goto :missing_node
for /f "tokens=1 delims=." %%v in ('node -v') do set "NODE_MAJOR=%%v"
set "NODE_MAJOR=%NODE_MAJOR:~1%"
if %NODE_MAJOR% LSS 24 goto :old_node
where npm >nul 2>&1
if errorlevel 1 goto :missing_npm
for /f "delims=" %%v in ('npm --version') do set "NPM_VERSION=%%v"
echo Node local: %NODE_MAJOR% ^| npm %NPM_VERSION%

echo [1/7] Instalando dependencias...
if exist package-lock.json (call npm ci) else (call npm install)
if errorlevel 1 goto :fail

echo [2/7] Typecheck...
call npm run typecheck
if errorlevel 1 goto :fail

echo [3/7] Compilando TypeScript...
call npm run build
if errorlevel 1 goto :fail

echo [4/7] Gerando bundle SEA...
node scripts\bundle.mjs
if errorlevel 1 goto :fail
node --experimental-sea-config dist-bundle\sea-config.json
if errorlevel 1 goto :fail

echo [5/7] Obtendo binario Node oficial v%NODE_VERSION% win-x64...
if not exist dist-bundle mkdir dist-bundle
set "NODE_ZIP=dist-bundle\node-v%NODE_VERSION%-win-x64.zip"
set "NODE_EXE="
if exist "%NODE_ZIP%" goto :have_zip
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Invoke-WebRequest -Uri 'https://nodejs.org/dist/v%NODE_VERSION%/node-v%NODE_VERSION%-win-x64.zip' -OutFile '%NODE_ZIP%' -UseBasicParsing; exit 0 } catch { exit 1 }"
if errorlevel 1 echo [aviso] Download falhou; tentando fallback para o Node local...
:have_zip
if not exist "%NODE_ZIP%" goto :try_local
if exist "dist-bundle\official\node-v%NODE_VERSION%-win-x64\node.exe" goto :have_official
powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -Path '%NODE_ZIP%' -DestinationPath 'dist-bundle\official' -Force"
if errorlevel 1 goto :fail
:have_official
if exist "dist-bundle\official\node-v%NODE_VERSION%-win-x64\node.exe" set "NODE_EXE=dist-bundle\official\node-v%NODE_VERSION%-win-x64\node.exe"
:try_local
if defined NODE_EXE goto :have_node_bin
echo [aviso] Usando o Node local como base - a injecao exige binario oficial com sentinel SEA.
for /f "delims=" %%p in ('where node') do if not defined NODE_EXE set "NODE_EXE=%%p"
:have_node_bin
if not defined NODE_EXE goto :fail

echo [6/7] Injetando bundle em dist\windows\ombud.exe...
if not exist dist\windows mkdir dist\windows
copy /y "%NODE_EXE%" dist\windows\ombud.exe >nul
if errorlevel 1 goto :fail
call node_modules\.bin\postject.cmd dist\windows\ombud.exe NODE_SEA_BLOB dist-bundle\sea-prep.blob --sentinel-fuse %FUSE%
if errorlevel 1 goto :fail

echo [7/7] Validando executavel...
"dist\windows\ombud.exe" --version
if errorlevel 1 goto :fail

echo.
echo Build concluido: %CD%\dist\windows\ombud.exe
echo Nota: o executavel fica sem assinatura apos a injecao - esperado em SEA; o Windows o executa normalmente.
exit /b 0

:missing_node
echo [erro] Node.js nao encontrado no PATH. Instale Node.js 24+ para compilar (o executavel final NAO precisa de Node).
exit /b 1

:old_node
echo [erro] Node.js 24+ e necessario para compilar. Versao detectada: v%NODE_MAJOR%
exit /b 1

:missing_npm
echo [erro] npm nao encontrado no PATH.
exit /b 1

:fail
echo [erro] Build falhou. Veja as mensagens acima.
exit /b 1
