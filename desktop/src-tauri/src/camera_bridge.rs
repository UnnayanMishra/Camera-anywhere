//! Wires the webview's decoded video frames through to the macOS
//! CameraBridge helper process (see `../macos/Bridge/main.swift`), which in
//! turn hands them to the CameraExtension system extension over XPC.
//!
//! Deliberately degrades gracefully when the native pieces aren't built —
//! that's the expected state until Xcode + an Apple ID are available (see
//! `../macos/README-BUILD.md`). In that case `enable_system_camera` returns
//! a clear "not available" status instead of failing the whole app, so the
//! in-app preview (M1) keeps working regardless.
//!
//! The relay is a plain WebSocket server (the webview can only open real
//! WebSocket connections, not raw TCP sockets) — but each binary WS
//! message's payload is forwarded to CameraBridge's stdin verbatim, so the
//! byte stream CameraBridge sees is identical to what it'd see over raw
//! TCP. Wire format matches what CameraBridge expects on its stdin, so
//! relaying is a byte-for-byte copy with no re-parsing needed on this side:
//!   [u32 width LE][u32 height LE][u64 hostTimeNs LE][u32 length LE][length bytes RGBA]
//! A control frame (width == 0xFFFFFFFF, length used as a 0/1 bool) toggles
//! the "remote camera connected" state that governs the placeholder frame.

use futures_util::StreamExt;
use serde::Serialize;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Message;

pub struct CameraBridgeState {
    inner: Arc<Mutex<Inner>>,
}

#[derive(Default)]
struct Inner {
    bridge_child: Option<Child>,
    relay_port: Option<u16>,
}

impl Default for CameraBridgeState {
    fn default() -> Self {
        Self { inner: Arc::new(Mutex::new(Inner::default())) }
    }
}

#[derive(Serialize)]
pub struct ActivationResult {
    status: String,
    error: Option<String>,
}

/// Looks for the CameraBridge / ExtensionInstaller binaries next to our own
/// executable (that's where `embed-extension.sh` puts them inside the
/// packaged .app's Contents/MacOS/). Falls back to the Xcode DerivedData
/// build output for local `tauri dev` runs against a manually-built
/// Xcode project. Returns None if neither exists yet.
fn find_helper_binary(name: &str) -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate = dir.join(name);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    let dev_candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("macos/build/Build/Products/Release")
        .join(name);
    dev_candidate.exists().then_some(dev_candidate)
}

/// Starts (if not already running) the local TCP server the webview
/// connects to for streaming raw frame bytes, and returns its port.
/// Safe to call repeatedly — returns the existing port if already up.
#[tauri::command]
pub async fn get_frame_relay_addr(state: State<'_, CameraBridgeState>) -> Result<String, String> {
    let mut inner = state.inner.lock().await;
    if let Some(port) = inner.relay_port {
        return Ok(format!("127.0.0.1:{port}"));
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    inner.relay_port = Some(port);

    let bridge_state = state.inner.clone();
    tokio::spawn(async move {
        loop {
            let Ok((raw_socket, _)) = listener.accept().await else { break };
            let bridge_state = bridge_state.clone();
            tokio::spawn(async move {
                let Ok(ws) = tokio_tungstenite::accept_async(raw_socket).await else { return };
                let (_write, mut read) = ws.split();
                while let Some(msg) = read.next().await {
                    let Ok(Message::Binary(data)) = msg else { continue };
                    let mut inner = bridge_state.lock().await;
                    let Some(child) = inner.bridge_child.as_mut() else {
                        // No native bridge running (unbuilt / not enabled
                        // yet) — silently discard so frames don't queue up.
                        continue;
                    };
                    let Some(stdin) = child.stdin.as_mut() else { continue };
                    if stdin.write_all(&data).await.is_err() {
                        inner.bridge_child = None; // bridge died, stop trying
                        break;
                    }
                }
            });
        }
    });

    Ok(format!("127.0.0.1:{port}"))
}

/// Requests system-extension activation (first run only) and starts the
/// long-lived CameraBridge helper process that will receive frames.
#[tauri::command]
pub async fn enable_system_camera(
    app: AppHandle,
    state: State<'_, CameraBridgeState>,
) -> Result<ActivationResult, String> {
    let Some(installer) = find_helper_binary("ExtensionInstaller") else {
        return Ok(ActivationResult {
            status: "not-available".into(),
            error: Some(
                "Native camera driver isn't built yet — see desktop/src-tauri/macos/README-BUILD.md. \
                 The in-app preview still works without it.".into(),
            ),
        });
    };
    let Some(bridge_path) = find_helper_binary("CameraBridge") else {
        return Ok(ActivationResult { status: "not-available".into(), error: Some("CameraBridge binary missing".into()) });
    };

    let output = Command::new(&installer)
        .output()
        .await
        .map_err(|e| format!("failed to run ExtensionInstaller: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: serde_json::Value = serde_json::from_str(stdout.trim())
        .map_err(|e| format!("bad ExtensionInstaller output '{stdout}': {e}"))?;
    let status = parsed["status"].as_str().unwrap_or("failed").to_string();
    let error = parsed["error"].as_str().map(|s| s.to_string());

    if status == "activated" {
        let mut inner = state.inner.lock().await;
        if inner.bridge_child.is_none() {
            let child = Command::new(&bridge_path)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .spawn()
                .map_err(|e| format!("failed to spawn CameraBridge: {e}"))?;
            inner.bridge_child = Some(child);
        }
        drop(inner);
        let _ = app.emit("camera-bridge-status", "activated");
    }

    Ok(ActivationResult { status, error })
}

/// Tells the extension (via the bridge) whether a remote camera is
/// currently live, so it can fall back to the placeholder frame otherwise.
#[tauri::command]
pub async fn set_camera_connected(state: State<'_, CameraBridgeState>, connected: bool) -> Result<(), String> {
    let mut inner = state.inner.lock().await;
    let Some(child) = inner.bridge_child.as_mut() else { return Ok(()) };
    let Some(stdin) = child.stdin.as_mut() else { return Ok(()) };
    let mut header = [0u8; 20];
    header[0..4].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
    header[16..20].copy_from_slice(&(connected as u32).to_le_bytes());
    stdin.write_all(&header).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn disable_system_camera(state: State<'_, CameraBridgeState>) -> Result<(), String> {
    let mut inner = state.inner.lock().await;
    if let Some(mut child) = inner.bridge_child.take() {
        let _ = child.kill().await;
    }
    Ok(())
}
