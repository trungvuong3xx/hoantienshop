@echo off
chcp 65001 >nul
title LiLa Cashback - Shopee & TikTok Shop Hoàn Tiền
set PORT_NUM=%PORT%
if "%PORT_NUM%"=="" set PORT_NUM=3456
echo ========================================================
echo   Dang khoi dong Web App LiLa Cashback tai:
echo   http://localhost:%PORT_NUM%
echo ========================================================
start /b powershell -NoProfile -Command "for ($i=0; $i -lt 30; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:%PORT_NUM%/api/health' -TimeoutSec 2; if ($r.StatusCode -eq 200) { Start-Process 'http://localhost:%PORT_NUM%'; break } } catch {}; Start-Sleep -Milliseconds 500 }"
node server.js
pause
