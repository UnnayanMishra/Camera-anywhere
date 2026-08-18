# Building the macOS virtual camera (once Xcode + an Apple ID are available)

This directory holds everything needed to build the real system-level
camera driver — the piece that makes "Anywhere Camera" show up in Zoom,
Google Meet, FaceTime, Photo Booth, OBS, etc., not just inside our own app.
It could not be built or tested in the environment this was written in
because the `CMIOExtension`, `CoreMediaIO`, and `SystemExtensions`
frameworks only ship with full Xcode.app (not the Command Line Tools), and
macOS refuses to activate *any* system extension unless it's signed by at
least a free Apple ID "personal team."

## Prerequisites

1. **Xcode** (App Store, or developer.apple.com if the App Store version
   lags) — this alone is ~10-15GB.
2. **Sign into Xcode** with any Apple ID: Xcode → Settings → Accounts → +.
   A free account works for local development and testing; you only need
   a paid Apple Developer Program membership ($99/yr) when you're ready to
   notarize and distribute installers outside your own machine.
3. `brew install xcodegen`

## One-time setup

```bash
cd desktop/src-tauri/macos
xcodegen generate          # turns project.yml into AnywhereCameraNative.xcodeproj
open AnywhereCameraNative.xcodeproj
```

In Xcode, select each of the three targets (**CameraExtension**,
**CameraBridge**, **ExtensionInstaller**) → Signing & Capabilities → pick
your Team. Xcode will auto-provision. Build once from the Xcode UI
(⌘B) for each target to confirm signing resolves cleanly — this is the
step that will surface any entitlement mismatches (see Troubleshooting).

## Building for real, end to end

```bash
# 1. Build the native pieces (release config so codesign is stable)
cd desktop/src-tauri/macos
xcodebuild -project AnywhereCameraNative.xcodeproj -scheme CameraExtension \
  -configuration Release -derivedDataPath build DEVELOPMENT_TEAM=<YOUR_TEAM_ID> build
xcodebuild -project AnywhereCameraNative.xcodeproj -scheme CameraBridge \
  -configuration Release -derivedDataPath build DEVELOPMENT_TEAM=<YOUR_TEAM_ID> build
xcodebuild -project AnywhereCameraNative.xcodeproj -scheme ExtensionInstaller \
  -configuration Release -derivedDataPath build DEVELOPMENT_TEAM=<YOUR_TEAM_ID> build

# 2. Build the Tauri app itself
cd desktop
npm run tauri build
# app lands at src-tauri/target/release/bundle/macos/Anywhere Camera.app

# 3. Splice the native pieces into that .app and re-sign everything as one unit
cd src-tauri/macos
./embed-extension.sh "../target/release/bundle/macos/Anywhere Camera.app" \
  "Apple Development: you@example.com (TEAMID)"   # or "Developer ID Application: ..." once you have one

# 4. Launch it
open "../target/release/bundle/macos/Anywhere Camera.app"
```

The Rust core calls `ExtensionInstaller` once (from `camera_bridge.rs`) the
first time a user enables the system camera. macOS will likely prompt for
approval in **System Settings → General → Login Items & Extensions →
Camera Extensions** — this is expected and identical to what happens when
installing OBS's virtual camera or any other third-party camera driver.

## Verifying it worked

```bash
systemextensionsctl list          # should show com.anywherecamera.app.camera-extension, state "activated enabled"
log stream --predicate 'subsystem == "com.anywherecamera.app.camera-extension"'  # live extension logs
```

Then open Photo Booth or Google Meet's camera picker — **Anywhere Camera**
should be listed as a device. With nothing connected through the app yet
it should show the dark placeholder frame; once a remote camera is
sharing, the live feed should appear with well under a second of glass-to-
glass latency.

## Troubleshooting

- **Extension stuck in "activated waiting for user"**: expected on first
  run — approve it once in System Settings, it persists after that.
- **Mach service lookup fails between CameraBridge and the extension**:
  almost always a Team ID mismatch between the two signatures, or the
  `com.apple.security.temporary-exception.mach-lookup.global-name` string
  not matching `kCameraBridgeMachServiceName` in
  `Shared/FrameBridgeXPCProtocol.swift` exactly. Check with `codesign -d
  --entitlements - <path>` on both binaries.
- **`OSSystemExtensionRequest` fails immediately**: the calling process
  (ExtensionInstaller) must live inside the same signed app bundle as the
  extension at request time — don't run it standalone outside the .app.
