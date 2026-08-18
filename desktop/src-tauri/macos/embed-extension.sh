#!/usr/bin/env bash
# Splices the built CameraExtension.systemextension, CameraBridge, and
# ExtensionInstaller into a `tauri build`-produced .app bundle, then
# re-signs the whole thing under one Team ID/identity so macOS trusts the
# extension as belonging to its container app (a hard requirement for
# System Extension activation).
#
# Usage:
#   ./embed-extension.sh "/path/to/Anywhere Camera.app" "Developer ID Application: Your Name (TEAMID)"
#
# Run this AFTER both:
#   1. `npm run tauri build` (produces the .app)
#   2. `xcodegen generate && xcodebuild -scheme CameraExtension -scheme CameraBridge
#       -scheme ExtensionInstaller build DEVELOPMENT_TEAM=<TEAMID>` (produces the native pieces)
# See README-BUILD.md for the full first-time walkthrough.

set -euo pipefail

APP_PATH="${1:?Usage: embed-extension.sh <path-to-.app> <signing-identity>}"
IDENTITY="${2:?Usage: embed-extension.sh <path-to-.app> <signing-identity>}"
MACOS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="$MACOS_DIR/build/Build/Products/Release"

EXTENSION_SRC="$BUILD_DIR/CameraExtension.systemextension"
BRIDGE_SRC="$BUILD_DIR/CameraBridge"
INSTALLER_SRC="$BUILD_DIR/ExtensionInstaller"

for f in "$EXTENSION_SRC" "$BRIDGE_SRC" "$INSTALLER_SRC"; do
  if [ ! -e "$f" ]; then
    echo "error: missing build output $f — build the Xcode project first (see README-BUILD.md)" >&2
    exit 1
  fi
done

echo "Embedding into $APP_PATH ..."
mkdir -p "$APP_PATH/Contents/Library/SystemExtensions"
rm -rf "$APP_PATH/Contents/Library/SystemExtensions/CameraExtension.systemextension"
cp -R "$EXTENSION_SRC" "$APP_PATH/Contents/Library/SystemExtensions/"

cp "$BRIDGE_SRC" "$APP_PATH/Contents/MacOS/CameraBridge"
cp "$INSTALLER_SRC" "$APP_PATH/Contents/MacOS/ExtensionInstaller"
chmod +x "$APP_PATH/Contents/MacOS/CameraBridge" "$APP_PATH/Contents/MacOS/ExtensionInstaller"

# Merge the two extra entitlements into whatever Tauri generated for the
# main app, if not already present. tauri.conf.json's
# bundle.macOS.entitlements should already point at this file — see
# desktop/src-tauri/entitlements.plist.
MAIN_ENTITLEMENTS="$MACOS_DIR/../entitlements.plist"
if [ -f "$MAIN_ENTITLEMENTS" ]; then
  /usr/libexec/PlistBuddy -c "Add :com.apple.developer.system-extension.install bool true" "$MAIN_ENTITLEMENTS" 2>/dev/null || true
fi

echo "Re-signing (deep) with identity: $IDENTITY ..."
codesign --force --deep --options runtime --entitlements "$MAIN_ENTITLEMENTS" --sign "$IDENTITY" "$APP_PATH"
codesign --force --options runtime --entitlements "$MACOS_DIR/Extension/CameraExtension.entitlements" --sign "$IDENTITY" \
  "$APP_PATH/Contents/Library/SystemExtensions/CameraExtension.systemextension"

echo "Verifying signature ..."
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

echo "Done. Launch the app, trigger the extension-activation flow, then approve it in"
echo "System Settings > General > Login Items & Extensions > Camera Extensions if prompted."
