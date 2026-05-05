@echo off
setlocal EnableExtensions
cd /d "%~dp0"

:menu
cls
echo ========================================
echo   Game Server Panel — C:\humanitz
echo ========================================
echo.
echo  [1] Iniciar painel (normal)
echo  [2] Iniciar painel (minimizado)
echo  [3] Reiniciar painel
echo  [4] Verificar porta 3000 / Node
echo.
echo  [5] HumanitZ — instalar (SteamCMD + servidor)
echo  [6] HumanitZ — atualizar (SteamCMD)
echo.
echo  [7] Winrose — SteamCMD (instalar ou atualizar)
echo  [8] Servidor dedicado HumanitZ (executavel legado)
echo  [9] Enshrouded — servidor dedicado SteamCMD (2278520)
echo  [A] RuneScape: Dragonwilds — servidor dedicado SteamCMD (4019830)
echo  [0] Sair
echo.

choice /c 1234567890A /n /m "Escolha uma opcao: "
set opt=%errorlevel%

if "%opt%"=="11" call "scripts\jogo\dragonwilds-steam.bat" & goto pause
if "%opt%"=="10" goto end
if "%opt%"=="1"  call "scripts\painel\painel.bat" start & goto pause
if "%opt%"=="2"  call "scripts\painel\painel.bat" min & goto pause
if "%opt%"=="3"  call "scripts\painel\painel.bat" restart & goto pause
if "%opt%"=="4"  call "scripts\painel\painel.bat" check & goto pause
if "%opt%"=="5"  call "scripts\jogo\humanitz-steam.bat" install & goto pause
if "%opt%"=="6"  call "scripts\jogo\humanitz-steam.bat" update & goto pause
if "%opt%"=="7"  call "scripts\jogo\winrose-steam.bat" & goto pause
if "%opt%"=="8"  call "scripts\jogo\start.bat" & goto pause
if "%opt%"=="9"  call "scripts\jogo\enshrouded-steam.bat" & goto pause

goto menu

:pause
echo.
pause
goto menu

:end
endlocal
