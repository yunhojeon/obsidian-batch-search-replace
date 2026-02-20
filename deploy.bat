@echo off
setlocal enabledelayedexpansion

REM Get the current directory name (plugin name)
for %%I in (.) do set "PLUGIN_NAME=%%~nxI"

REM Get the parent directory
for %%I in (..) do set "PARENT_DIR=%%~fI"

REM Get the full path of current directory
set "CURRENT_DIR=%CD%"

echo Plugin name: %PLUGIN_NAME%
echo Searching for vaults in: %PARENT_DIR%
echo.

set "FOUND=0"

REM Loop through sibling directories
for /d %%D in ("%PARENT_DIR%\*") do (
    REM Skip the current plugin directory
    if /i not "%%~fD"=="%CURRENT_DIR%" (
        set "TARGET=%%D\.obsidian\plugins\%PLUGIN_NAME%"
        if exist "!TARGET!" (
            REM Resolve the target to its real path and compare
            pushd "!TARGET!" 2>nul
            if not errorlevel 1 (
                set "TARGET_REAL=!CD!"
                popd
                
                REM Only copy if target is different from current directory
		if /i not "%%~nxD"=="%PLUGIN_NAME%" (
                    echo Copying to: !TARGET!
                    if exist "main.js" copy /y "main.js" "!TARGET!\" >nul
                    if exist "main.js.map" copy /y "main.js.map" "!TARGET!\" >nul
                    if exist "styles.css" copy /y "styles.css" "!TARGET!\" >nul
                    if exist "manifest.json" copy /y "manifest.json" "!TARGET!\" >nul
                    set "FOUND=1"
                ) else (
                    echo Skipping: !TARGET! ^(symlink to current directory^)
                )
            )
        )
    )
)

echo.
if "%FOUND%"=="0" (
    echo No vaults found with plugin folder: .obsidian\plugins\%PLUGIN_NAME%
) else (
    echo Done!
)

