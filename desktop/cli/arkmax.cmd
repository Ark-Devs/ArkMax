@echo off
rem `arkmax` for PowerShell and cmd. Runs the CLI on ArkMax's own runtime (ELECTRON_RUN_AS_NODE), so Node is not required.
setlocal
set ELECTRON_RUN_AS_NODE=1
"%ARKMAX_NODE%" "%~dp0arkmax-cli.js" %*
