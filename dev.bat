@echo off
title BotBowl — Dev Server
echo.
echo  ╔══════════════════════════════════╗
echo  ║     🏟️  BotBowl — LLM Arena      ║
echo  ║          Development Mode         ║
echo  ╚══════════════════════════════════╝
echo.
echo  Starting Tauri dev server...
echo  (Frontend + Rust backend hot-reload)
echo  Press Ctrl+C to stop.
echo.
cd /d "%~dp0"
npx tauri dev
pause
