// Anywhere Camera — desktop receiver.
// Maintains a list of paired remote cameras (label + room code, persisted
// locally). One is "active" at a time: connected over WebRTC, previewed,
// and — when the native driver is built and enabled — fed into the real
// macOS system camera via frameSender.ts + the Rust camera_bridge module.
// Switching the active camera tears down the current peer connection and
// connects to the newly selected room; every paired camera's link stays
// valid indefinitely so its owner can reconnect any time.

import QRCode from "qrcode";
import { invoke } from "@tauri-apps/api/core";
import { FrameSender } from "./frameSender";

const ICE: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const serverUrlInput = $<HTMLInputElement>("serverUrl");
const serverDot = $<HTMLSpanElement>("serverDot");
const setupBtn = $<HTMLButtonElement>("setupBtn");
const cameraListEl = $<HTMLDivElement>("cameraList");
const invitePanel = $<HTMLDivElement>("invitePanel");
const inviteLink = $<HTMLInputElement>("inviteLink");
const copyBtn = $<HTMLButtonElement>("copyBtn");
const obsModeCheckbox = $<HTMLInputElement>("obsMode");
const obsHint = $<HTMLParagraphElement>("obsHint");
const obsLinkRow = $<HTMLDivElement>("obsLinkRow");
const obsLink = $<HTMLInputElement>("obsLink");
const copyObsBtn = $<HTMLButtonElement>("copyObsBtn");
const qrCanvas = $<HTMLCanvasElement>("qrCanvas");
const statusEl = $<HTMLDivElement>("status");
const remoteVideo = $<HTMLVideoElement>("remoteVideo");
const stageOverlay = $<HTMLDivElement>("stageOverlay");
const stageMsg = $<HTMLParagraphElement>("stageMsg");
const statsEl = $<HTMLDivElement>("stats");

// ---- paired camera persistence ----
interface PairedCamera {
  id: string;
  label: string;
  room: string;
  createdAt: number;
}

const CAMERAS_KEY = "pairedCameras";
const ACTIVE_KEY = "activeCameraId";

function loadCameras(): PairedCamera[] {
  try {
    return JSON.parse(localStorage.getItem(CAMERAS_KEY) || "[]");
  } catch {
    return [];
  }
}

function saveCameras(cameras: PairedCamera[]) {
  localStorage.setItem(CAMERAS_KEY, JSON.stringify(cameras));
}

function newRoomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => "abcdefghjkmnpqrstuvwxyz23456789"[b % 31]).join("");
}

let cameras = loadCameras();
let activeId: string | null = localStorage.getItem(ACTIVE_KEY);

// One-time migration from the old single-room localStorage keys, if present.
const legacyRoom = localStorage.getItem("room");
if (legacyRoom && cameras.length === 0) {
  const migrated: PairedCamera = { id: crypto.randomUUID(), label: "Camera 1", room: legacyRoom, createdAt: Date.now() };
  cameras = [migrated];
  activeId = migrated.id;
  saveCameras(cameras);
  localStorage.setItem(ACTIVE_KEY, activeId);
  localStorage.removeItem("room");
}

// ---- connection state (per active camera) ----
let ws: WebSocket | null = null;
let pc: RTCPeerConnection | null = null;
let statsTimer: number | null = null;
let liveIds = new Set<string>(); // cameras currently connected, for the list's status dots

// ---- persisted server URL ----
const DEFAULT_SERVER = "https://web-lyart-rho-78.vercel.app";
// Migrate installs that saved the old localhost default before the public
// server existed — without this, links they generate only work on this
// machine. A deliberately-set custom URL (anything else) is left alone.
if (localStorage.getItem("serverUrl") === "http://localhost:8787") {
  localStorage.setItem("serverUrl", DEFAULT_SERVER);
}
serverUrlInput.value = localStorage.getItem("serverUrl") || DEFAULT_SERVER;
serverUrlInput.addEventListener("change", () => {
  localStorage.setItem("serverUrl", serverUrlInput.value.trim().replace(/\/+$/, ""));
  if (activeId) switchTo(activeId); // reconnect under the new server
});

function serverBase(): string {
  return serverUrlInput.value.trim().replace(/\/+$/, "");
}

function wsUrl(): string {
  return serverBase().replace(/^http/, "ws") + "/ws";
}

function setStatus(text: string, cls: "" | "ok" | "err" = "") {
  statusEl.className = "status " + cls;
  statusEl.innerHTML = text;
}

function activeCamera(): PairedCamera | undefined {
  return cameras.find((c) => c.id === activeId);
}

// ---- signaling / WebRTC for the currently active camera ----
function connect() {
  const cam = activeCamera();
  if (!cam) return;

  ws = new WebSocket(wsUrl());

  ws.onopen = () => {
    serverDot.className = "dot on";
    ws!.send(JSON.stringify({ type: "create", room: cam.room }));
  };

  ws.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data);
    switch (msg.type) {
      case "created":
        showInvite(cam);
        setStatus("Waiting for someone to open the link…");
        // Room is registered and the QR is up; if the user wants OBS to be
        // the receiver, release it now rather than competing with it.
        if (obsModeCheckbox.checked) applyObsMode();
        break;
      case "peer-joined":
        setStatus("Someone opened the link — connecting…");
        preparePeer();
        break;
      case "signal":
        await handleSignal(msg.data);
        break;
      case "peer-left":
        liveIds.delete(cam.id);
        renderCameraList();
        teardownPeer("The remote camera disconnected. Link stays active — they can rejoin anytime.");
        break;
    }
  };

  ws.onclose = () => {
    serverDot.className = "dot err";
    if (activeId === cam.id) {
      setStatus("Signaling connection lost — retrying…", "err");
      setTimeout(() => { if (activeId === cam.id) connect(); }, 2000);
    }
  };
}

function preparePeer() {
  if (pc) pc.close();
  pc = new RTCPeerConnection({ iceServers: ICE });

  pc.onicecandidate = (e) => {
    if (e.candidate && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "signal", data: { candidate: e.candidate } }));
    }
  };

  pc.ontrack = (e) => {
    remoteVideo.srcObject = e.streams[0];
    remoteVideo.style.display = "block";
    stageOverlay.style.display = "none";
    setStatus('<span class="pulse"></span>Live — remote camera connected', "ok");
    startStats();
    startSystemCameraFeed();
    if (activeId) { liveIds.add(activeId); renderCameraList(); }
  };

  pc.onconnectionstatechange = () => {
    if (!pc) return;
    if (["failed", "closed"].includes(pc.connectionState)) {
      if (activeId) liveIds.delete(activeId);
      renderCameraList();
      teardownPeer("Connection lost. Waiting for the remote side to rejoin…");
    }
  };
}

async function handleSignal(data: { sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit }) {
  if (!pc) preparePeer();
  if (data.sdp) {
    await pc!.setRemoteDescription(data.sdp);
    if (data.sdp.type === "offer") {
      const answer = await pc!.createAnswer();
      await pc!.setLocalDescription(answer);
      ws?.send(JSON.stringify({ type: "signal", data: { sdp: pc!.localDescription } }));
    }
  } else if (data.candidate) {
    try { await pc!.addIceCandidate(data.candidate); } catch {}
  }
}

function teardownPeer(message: string) {
  if (pc) { pc.close(); pc = null; }
  if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
  remoteVideo.srcObject = null;
  remoteVideo.style.display = "none";
  stageOverlay.style.display = "flex";
  stageMsg.innerHTML = message;
  statsEl.textContent = "";
  setStatus("Waiting for someone to open the link…");
  stopSystemCameraFeed();
}

function disconnectCurrent() {
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  if (pc) { pc.close(); pc = null; }
  if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
  stopSystemCameraFeed();
}

/** Switches the active camera: tears down the current connection and
 *  connects fresh to the newly selected one's room. */
function switchTo(id: string) {
  disconnectCurrent();
  activeId = id;
  localStorage.setItem(ACTIVE_KEY, id);
  remoteVideo.srcObject = null;
  remoteVideo.style.display = "none";
  stageOverlay.style.display = "flex";
  stageMsg.textContent = "Connecting…";
  invitePanel.hidden = true;
  renderCameraList();
  // Always connect briefly so the server registers the room and the invite
  // panel (QR + link) can render; in OBS mode applyObsMode() then hands the
  // room straight over to OBS.
  connect();
}

// ---- system camera (macOS virtual camera driver) ----
// Requires the native pieces in src-tauri/macos to be built (see
// README-BUILD.md) — until then enable_system_camera resolves with
// status "not-available" and we simply skip frame extraction, so the
// in-app preview above keeps working regardless.
const frameSender = new FrameSender();
let systemCameraActive = false;

async function startSystemCameraFeed() {
  try {
    const result = await invoke<{ status: string; error?: string }>("enable_system_camera");
    if (result.status !== "activated") {
      console.info(`[Anywhere Camera] system camera not active (${result.status}): ${result.error ?? ""}`);
      return;
    }
    const relayAddr = await invoke<string>("get_frame_relay_addr");
    await frameSender.start(remoteVideo, relayAddr);
    await invoke("set_camera_connected", { connected: true });
    systemCameraActive = true;
  } catch (err) {
    console.warn("[Anywhere Camera] could not start system camera feed:", err);
  }
}

function stopSystemCameraFeed() {
  frameSender.stop();
  if (systemCameraActive) {
    systemCameraActive = false;
    invoke("set_camera_connected", { connected: false }).catch(() => {});
  }
}

// ---- invite UI ----
async function showInvite(cam: PairedCamera) {
  const link = `${serverBase()}/?room=${cam.room}`;
  inviteLink.value = link;
  invitePanel.hidden = false;
  await QRCode.toCanvas(qrCanvas, link, { width: 200, margin: 1 });
}

copyBtn.onclick = async () => {
  await navigator.clipboard.writeText(inviteLink.value);
  copyBtn.textContent = "Copied!";
  setTimeout(() => (copyBtn.textContent = "Copy"), 1500);
};

// ---- OBS hand-off ----
// Only one receiver may own a room at a time: if this app and an OBS
// browser source both connected as receiver, they'd both answer the
// sender's offer and fight over the peer connection. So enabling OBS mode
// explicitly releases the room here, letting the OBS browser source
// (web/view.html) be the sole receiver. That source feeds OBS, and OBS's
// own Apple-signed virtual camera makes it available system-wide — which
// is why this path needs no Xcode/driver build at all.
const OBS_MODE_KEY = "obsMode";
obsModeCheckbox.checked = localStorage.getItem(OBS_MODE_KEY) === "1";

function applyObsMode() {
  const on = obsModeCheckbox.checked;
  localStorage.setItem(OBS_MODE_KEY, on ? "1" : "0");
  obsHint.hidden = !on;
  obsLinkRow.hidden = !on;

  const cam = activeCamera();
  if (on && cam) {
    obsLink.value = `${serverBase()}/view.html?room=${cam.room}`;
    disconnectCurrent(); // hand the room over to OBS
    remoteVideo.srcObject = null;
    remoteVideo.style.display = "none";
    stageOverlay.style.display = "flex";
    stageMsg.innerHTML =
      "Handed off to <b>OBS</b>.<br />Add the URL below as a Browser source, then click <b>Start Virtual Camera</b> in OBS.";
    statsEl.textContent = "";
    setStatus("OBS mode — this app released the camera", "ok");
  } else if (!on && cam) {
    stageMsg.textContent = "Connecting…";
    connect(); // take the room back
  }
}

obsModeCheckbox.onchange = applyObsMode;

copyObsBtn.onclick = async () => {
  await navigator.clipboard.writeText(obsLink.value);
  copyObsBtn.textContent = "Copied!";
  setTimeout(() => (copyObsBtn.textContent = "Copy"), 1500);
};

function addCamera() {
  const cam: PairedCamera = {
    id: crypto.randomUUID(),
    label: `Camera ${cameras.length + 1}`,
    room: newRoomCode(),
    createdAt: Date.now(),
  };
  cameras.push(cam);
  saveCameras(cameras);
  switchTo(cam.id);
}

setupBtn.onclick = addCamera;

// ---- camera list rendering ----
function renderCameraList() {
  cameraListEl.innerHTML = "";
  for (const cam of cameras) {
    const item = document.createElement("div");
    item.className = "camera-item" + (cam.id === activeId ? " active" : "") + (liveIds.has(cam.id) ? " live" : "");

    const dot = document.createElement("span");
    dot.className = "cam-dot";
    item.appendChild(dot);

    const label = document.createElement("input");
    label.className = "cam-label";
    label.value = cam.label;
    label.readOnly = true;
    label.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      label.readOnly = false;
      label.focus();
      label.select();
    });
    label.addEventListener("blur", () => {
      label.readOnly = true;
      cam.label = label.value.trim() || cam.label;
      saveCameras(cameras);
    });
    label.addEventListener("keydown", (e) => {
      if (e.key === "Enter") label.blur();
    });
    item.appendChild(label);

    const remove = document.createElement("button");
    remove.className = "cam-remove";
    remove.textContent = "×";
    remove.title = "Remove this camera";
    remove.addEventListener("click", (e) => {
      e.stopPropagation();
      cameras = cameras.filter((c) => c.id !== cam.id);
      saveCameras(cameras);
      if (activeId === cam.id) {
        disconnectCurrent();
        activeId = cameras[0]?.id ?? null;
        if (activeId) {
          localStorage.setItem(ACTIVE_KEY, activeId);
          invitePanel.hidden = true;
          connect();
        } else {
          localStorage.removeItem(ACTIVE_KEY);
          invitePanel.hidden = true;
          stageMsg.textContent = "Click + Add Camera to create an invite link.";
        }
      }
      renderCameraList();
    });
    item.appendChild(remove);

    item.addEventListener("click", () => {
      if (cam.id !== activeId) switchTo(cam.id);
    });

    cameraListEl.appendChild(item);
  }
}

// ---- live stats (resolution / fps / bitrate) ----
function startStats() {
  let lastBytes = 0;
  let lastTs = 0;
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = window.setInterval(async () => {
    if (!pc) return;
    const stats = await pc.getStats();
    stats.forEach((report) => {
      if (report.type === "inbound-rtp" && report.kind === "video") {
        const kbps = lastTs
          ? Math.round(((report.bytesReceived - lastBytes) * 8) / (report.timestamp - lastTs))
          : 0;
        lastBytes = report.bytesReceived;
        lastTs = report.timestamp;
        statsEl.textContent =
          `${report.frameWidth || "?"}×${report.frameHeight || "?"} · ` +
          `${report.framesPerSecond || 0} fps · ${kbps} kbps`;
      }
    });
  }, 1000);
}

// ---- boot ----
renderCameraList();
if (activeId && activeCamera()) {
  connect();
} else if (cameras.length > 0) {
  activeId = cameras[0].id;
  localStorage.setItem(ACTIVE_KEY, activeId);
  renderCameraList();
  connect();
} else {
  // First launch, nothing paired yet: create a camera immediately so the
  // QR + link appear the moment the app opens — no click needed.
  addCamera();
}
