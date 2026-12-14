@echo off
cd /d "%~dp0"
title Casino Demo - NO cierres esta ventana
echo ==========================================
echo   Casino Demo
echo   http://localhost:3000
echo ==========================================
echo.
echo Abriendo el navegador...
timeout /t 2 /nobreak >nul
start "" http://localhost:3000
echo.
echo Servidor corriendo. Deja esta ventana abierta.
echo Para apagarlo: cerra esta ventana o Ctrl+C.
echo.
node server.mjs
pause
