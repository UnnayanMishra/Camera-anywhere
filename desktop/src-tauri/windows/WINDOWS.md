# Windows virtual camera — status and plan

Unlike the macOS driver (`../macos/`), **no code has been written for
Windows yet**, and that's a deliberate choice rather than an oversight:
this environment has no Windows machine, no Visual Studio, and no
DirectShow SDK to build or verify anything against, and I don't have
independently-verified low-level protocol details (shared-memory layouts,
mutex/event names) for the candidate filters below. Writing that code from
memory and presenting it as working would mean shipping fabricated binary
protocol details as if they were verified — worse than leaving this as a
documented next step.

## Recommended approach: wrap an existing filter, don't write one from scratch

DirectShow COM filter development is a large, failure-prone undertaking on
its own. The pragmatic path — same "reuse, don't reinvent" principle used
for macOS (which builds on Apple's own CMIOExtension sample) — is to embed
one of these two mature, open-source virtual-camera filters rather than
writing a DirectShow filter from zero:

1. **[UnityCaptureFilter](https://github.com/schellingb/UnityCapture)**
   (also maintained as forks by
   [DenchiSoft](https://github.com/DenchiSoft/UnityCapture) and others) —
   the filter component specifically (not the Unity-side sender plugin) is
   MIT-licensed. Widely used, actively maintained, supports up to 4K.
2. **[akvirtualcamera](https://github.com/webcamoid/akvirtualcamera)**
   (webcamoid project) — cross-platform, implements the same virtual-camera
   role as both a DirectShow filter on Windows *and* a CoreMediaIO plugin
   on Mac, so there's a real argument for standardizing on this one filter
   across both platforms instead of maintaining our own CMIOExtension too.
   Verify current license terms in the repo before depending on it.

## What has to happen before this is buildable

1. Get access to a Windows dev machine with Visual Studio + the Windows
   SDK.
2. Clone whichever filter is chosen and read its actual source to get the
   real IPC contract (shared-memory segment name, frame header layout,
   synchronization primitives) — do not trust any protocol description
   that wasn't read directly from that source.
3. Write the Windows equivalent of `../macos/Bridge/main.swift`: a small
   helper process, spawned by the same `camera_bridge.rs` pattern already
   built for macOS, that reads the same `[width][height][hostTimeNs]
   [length][RGBA bytes]` wire format from stdin (the Rust core and the
   webview's `frameSender.ts` are already platform-agnostic — nothing
   there needs to change) and writes frames into whatever IPC mechanism
   the chosen filter actually expects.
4. Add the Windows-specific pieces to `camera_bridge.rs`'s
   `find_helper_binary` (it already resolves relative to the packaged
   app's own executable directory, which works unchanged on Windows) and
   to `enable_system_camera` (the filter registration step —
   `regsvr32`-equivalent — replaces the macOS `ExtensionInstaller`/
   `OSSystemExtensionManager` activation flow entirely; DirectShow filters
   don't need the same user-approval dance system extensions do).
5. Installer: Tauri's `bundle.targets` already includes `nsis` and `msi`
   for Windows (see `tauri.conf.json`, `"targets": "all"`) — the installer
   itself just needs a post-install step that registers the filter DLL,
   analogous to `embed-extension.sh` on macOS.

## What already works on Windows without any of this

Everything in M1 — the app itself, the invite link + QR flow, WebRTC
signaling, and the in-app live preview — is plain Tauri + web tech and
already runs on Windows today (once someone builds it there; nothing
platform-specific was used). Only the "show up as a real system camera in
every app" piece is macOS-only for now.
