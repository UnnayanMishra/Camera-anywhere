# Anywhere Camera — Architecture & Working Reference

**What it does:** you open the app, it shows a QR code / link. You send that link to anyone in the world. They open it in a browser, allow camera access — and their camera becomes a selectable camera device on your Mac, usable in Zoom, Google Meet, FaceTime, or anything else, exactly like a plugged-in USB webcam.

---

## 1. The whole system at a glance

```mermaid
flowchart TB
    subgraph REMOTE["🌍 REMOTE PERSON — anywhere"]
        RB["Browser · <b>index.html</b><br/>getUserMedia → their camera"]
    end

    subgraph CLOUD["☁️ VERCEL"]
        STATIC["Static pages<br/>index.html · view.html"]
        WSFN["Function <b>/api/ws</b><br/>WebSocket signalling"]
        REDIS[("Upstash Redis<br/>pub/sub + presence")]
    end

    subgraph LOCAL["💻 YOUR MAC"]
        APP["<b>Anywhere Camera</b> (Tauri)<br/>QR · link · preview"]
        VIEW["view.html in<br/>OBS Browser Source"]
        OBS["OBS Studio"]
        OBSVC["OBS Virtual Camera"]
        CONSUMERS["Zoom · Meet · FaceTime<br/>any camera app"]
    end

    APP -.->|"create room"| WSFN
    RB -.->|"join room"| WSFN
    WSFN <-.-> REDIS
    WSFN -.->|"SDP + ICE"| RB
    WSFN -.->|"SDP + ICE"| APP
    STATIC -.-> RB
    STATIC -.-> VIEW

    RB ==>|"<b>WebRTC P2P media</b><br/>never touches Vercel"| APP
    RB ==>|"WebRTC media"| VIEW
    APP -.->|"hands room over"| VIEW
    VIEW ==> OBS ==> OBSVC ==> CONSUMERS

    classDef ok fill:#16371f,stroke:#34c77b,color:#e8eaf0
    classDef infra fill:#132033,stroke:#4f8cff,color:#e8eaf0
    class RB,STATIC,APP,VIEW,OBS,OBSVC,CONSUMERS ok
    class WSFN,REDIS infra
```

**The single most important idea:** the server only introduces the two sides to each other. Once they're introduced, **video flows directly between the two browsers, peer-to-peer and encrypted** — it never passes through Vercel. That's why bandwidth costs stay at zero and quality stays high.

---

## 2. The three roles

Every connection has exactly three participants. Confusing these is the #1 source of "it's not working":

| Role | What it is | URL |
|---|---|---|
| **Sender** | The person *with* the camera | `https://…/?room=CODE` |
| **Receiver** | Whatever *displays* the camera — either the app OR OBS, **never both** | app, or `https://…/view.html?room=CODE` |
| **Signalling** | Introduces them, then gets out of the way | `wss://…/ws` |

> ⚠️ **Only one receiver per room.** If the app and OBS are both connected to the same room, both will answer the sender's offer and fight over the connection. That's why the app's *"Use as system-wide camera (via OBS)"* checkbox explicitly **disconnects the app** — it's a deliberate hand-off, not a bug.

---

## 3. Connection sequence

```mermaid
sequenceDiagram
    autonumber
    participant App as App (receiver)
    participant WS as Vercel /api/ws
    participant R as Redis
    participant Send as Sender page

    App->>WS: create room "aawgpr"
    WS->>R: SET room:aawgpr:receiver
    WS-->>App: created → shows QR + link

    Note over Send: remote person opens link,<br/>allows camera (HTTPS required)
    Send->>WS: join room "aawgpr"
    WS->>R: GET room:aawgpr:receiver
    WS-->>Send: joined
    WS->>R: PUBLISH peer-joined
    R-->>WS: fan-out across instances
    WS-->>App: peer-joined

    Send->>WS: SDP offer
    WS-->>App: SDP offer
    App->>WS: SDP answer
    WS-->>Send: SDP answer
    par ICE exchange
        Send->>WS: candidate
        WS-->>App: candidate
    and
        App->>WS: candidate
        WS-->>Send: candidate
    end

    Send-->>App: 🎥 direct encrypted P2P video
```

---

## 4. Why Redis is there

This is the subtlest part of the system, and it was a real bug that broke every connection before it was fixed.

Vercel Functions are **serverless** — two WebSocket connections are **not guaranteed to land on the same server instance**. The receiver might be on instance A, the sender on instance B. With room state held in an in-memory `Map`, instance B looks up the room, finds nothing, and returns `room-not-found`. Pairing fails almost every time in the real world.

```mermaid
flowchart LR
    subgraph BAD["❌ Before — in-memory Map"]
        A1["Instance A<br/>receiver<br/>Map: {aawgpr}"]
        B1["Instance B<br/>sender<br/>Map: {} ← empty!"]
        B1 -.->|"room-not-found"| X1["💥 fails"]
    end

    subgraph GOOD["✅ After — Redis"]
        A2["Instance A<br/>receiver"]
        B2["Instance B<br/>sender"]
        R2[("Redis<br/>presence + pub/sub")]
        A2 <--> R2
        B2 <--> R2
        R2 --> OK["✅ pairs reliably"]
    end

    classDef bad fill:#3a1a1a,stroke:#ff5d5d,color:#e8eaf0
    classDef good fill:#16371f,stroke:#34c77b,color:#e8eaf0
    class A1,B1,X1 bad
    class A2,B2,R2,OK good
```

**Redis carries no video** — only tiny presence keys and short SDP/ICE text messages. A typical session is a few dozen commands, against a free tier of 500,000/month.

| Redis key / channel | Purpose |
|---|---|
| `room:<code>:receiver` | Presence flag — is a receiver online? (TTL 1h) |
| `room:<code>:sender` | Presence flag — is a sender online? (TTL 1h) |
| `room:<code>` (channel) | Pub/sub carrying `peer-joined`, `signal`, `peer-left` |

Locally (`server.js`, a single process) there's no Redis, so it falls back to the in-memory `Map` — which is perfectly correct when everything shares one process.

---

## 5. Getting it system-wide — the two paths

This is the crux of the project: WebRTC gets video *into a browser tab*, but a browser tab is not a camera device. Something must register a **real camera driver** with macOS.

```mermaid
flowchart TB
    START["Remote camera arrives<br/>in a browser tab"]

    subgraph A["✅ PATH A — working today"]
        A1["view.html in<br/>OBS Browser Source"]
        A2["OBS Studio"]
        A3["OBS Virtual Camera<br/><i>Apple-signed CMIO extension</i>"]
    end

    subgraph B["🔶 PATH B — code complete, not built"]
        B1["frameSender.ts<br/>canvas → RGBA"]
        B2["camera_bridge.rs<br/>localhost WS relay"]
        B3["CameraBridge.swift<br/>RGBA→BGRA · IOSurface"]
        B4["CameraExtension<br/>'Anywhere Camera'"]
    end

    OUT["📹 Appears in every<br/>camera dropdown"]

    START --> A1 --> A2 --> A3 --> OUT
    START --> B1 --> B2 --> B3 --> B4 --> OUT

    classDef ok fill:#16371f,stroke:#34c77b,color:#e8eaf0
    classDef pend fill:#3a2f10,stroke:#d9a441,color:#e8eaf0
    class A1,A2,A3 ok
    class B1,B2,B3,B4 pend
```

### Path A — OBS (this is what's running now)

OBS Studio ships its **own Apple-signed camera driver**. Installing OBS installs a legitimate system camera. We simply feed it our video, so we inherit a driver that's already signed, notarized, and trusted — **no Xcode, no Apple ID, no $99/year**.

Trade-offs: OBS must be running, and the device is named *"OBS Virtual Camera"* rather than *"Anywhere Camera"*.

**Critical detail learned the hard way:** the camera device only exists while OBS is *actively outputting*. Installing and approving the extension is not enough — **"Start Virtual Camera" must be clicked** (or OBS launched with `--startvirtualcam`). And Chrome only scans for cameras **at launch**, so it needs a full `Cmd+Q` quit — closing the window is not enough, the process keeps running.

### Path B — our own driver (written, not built)

A complete macOS **CoreMediaIO Camera Extension** lives in `desktop/src-tauri/macos/`. It would appear natively as *"Anywhere Camera"* with no OBS running at all.

It is **not built** because the `CMIOExtension` / `SystemExtensions` frameworks ship only with full **Xcode.app** (not Command Line Tools), and macOS refuses to activate an unsigned system extension. Free Xcode + any free Apple ID is enough to build it for your own machine; the $99/year is only needed to distribute to *other* people's Macs.

Frame pipeline, if built:

```mermaid
flowchart LR
    V["&lt;video&gt; element"] -->|"requestVideoFrameCallback"| C["canvas<br/>1280×720"]
    C -->|"getImageData → RGBA"| WS["localhost WebSocket"]
    WS --> RS["Rust relay<br/>camera_bridge.rs"]
    RS -->|"stdin pipe"| SW["CameraBridge.swift"]
    SW -->|"vImage RGBA→BGRA"| IO["IOSurface"]
    IO -->|"XPC"| EXT["CMIO Extension"]
    EXT --> APPS["Zoom · Meet · …"]

    classDef pend fill:#3a2f10,stroke:#d9a441,color:#e8eaf0
    class C,WS,RS,SW,IO,EXT pend
```

**Wire format** (little-endian, repeated per frame):

```
[u32 width][u32 height][u64 hostTimeNs][u32 byteLength][byteLength bytes RGBA]
```

A sentinel of `width == 0xFFFFFFFF` marks a control message (connected / disconnected) rather than a frame.

Design notes worth knowing:
- **Canvas + `requestVideoFrameCallback`**, not WebCodecs `MediaStreamTrackProcessor` — the latter is unreliable in WKWebView (what Tauri uses on macOS).
- **RGBA→BGRA conversion happens in Swift** via `vImagePermuteChannels`, because BGRA is what CoreMediaIO wants.
- **IOSurface over XPC**, so frames are passed by handle rather than copied.
- Frames older than **2 seconds** trigger a placeholder, so the camera shows a neutral frame instead of freezing when nobody's connected.

---

## 6. File map

```mermaid
flowchart TB
    subgraph W["web/ — deployed to Vercel"]
        W1["index.html — sender page"]
        W2["view.html — viewer for OBS"]
        W3["lib/signaling.js — Redis pub/sub + memory fallback"]
        W4["api/ws.js — Vercel Function entry"]
        W5["server.js — local dev only"]
        W6["vercel.ts — /ws → /api/ws rewrite"]
    end

    subgraph D["desktop/ — Tauri app"]
        D1["src/main.ts — receiver, QR, camera list, OBS hand-off"]
        D2["src/frameSender.ts — frame extraction (Path B)"]
        D3["src-tauri/src/camera_bridge.rs — WS relay, spawns helpers"]
        D4["src-tauri/macos/ — Swift driver (not built)"]
        D5["src-tauri/windows/WINDOWS.md — plan only, no code"]
    end
```

| File | Role |
|---|---|
| `web/index.html` | Sender page — camera permission, quality picker, auto-reconnect, renegotiation |
| `web/view.html` | Bare fullscreen receiver, built for OBS Browser Source |
| `web/lib/signaling.js` | The room protocol. Redis in production, in-memory locally |
| `web/api/ws.js` | Exports a Node `http.Server` — Vercel's documented WebSocket pattern |
| `web/vercel.ts` | Rewrites `/ws` → `/api/ws` so both environments use the same path |
| `desktop/src/main.ts` | Multi-camera list, QR, persistence, OBS hand-off logic |
| `desktop/src/frameSender.ts` | Path B only — canvas frame grab → localhost WS |
| `desktop/src-tauri/src/camera_bridge.rs` | Path B only — WS relay → CameraBridge stdin |
| `desktop/src-tauri/macos/README-BUILD.md` | Exact steps to build Path B once Xcode exists |

---

## 7. Current status — honest assessment

| Capability | Status |
|---|---|
| App opens → QR + link appear immediately | ✅ Working |
| Link works from any device, anywhere | ✅ Working — public HTTPS, Redis-backed, verified 8/8 |
| Remote grants permission → live video | ✅ Working |
| Multiple named cameras, rename, switch, reconnect | ✅ Working |
| Quality presets (720p / 480p / 360p) | ✅ Working |
| **System-wide camera via OBS** | ✅ **Working** |
| System-wide as native "Anywhere Camera" | 🔶 Code complete — needs Xcode + Apple ID to build |
| Windows support | ⬜ Architecture documented, no code |
| Audio / microphone | ⬜ Out of scope for v1 |

### Known limitations

1. **STUN only, no TURN.** On restrictive networks (some corporate/CGNAT), the P2P connection can fail. Fixing requires a TURN relay server — a paid or free-tier signup, and the one thing that would make "works anywhere" literally true.
2. **`peer-left` is best-effort.** Redis pub/sub is fire-and-forget, so the disconnect *notification* can be missed. Harmless — WebRTC detects the drop on its own within seconds.
3. **OBS must stay running** on Path A.
4. **Room codes are 6 chars** from a 31-char alphabet (~10⁹ combinations). Fine for casual use; anyone with the link can connect, so treat links as secrets.

---

## 8. Troubleshooting — mapped to real causes

```mermaid
flowchart TD
    P["Camera not showing<br/>in Zoom / Meet"] --> Q1{"Is OBS running<br/><b>and</b> Virtual Camera started?"}
    Q1 -->|No| F1["Launch OBS,<br/>click Start Virtual Camera"]
    Q1 -->|Yes| Q2{"Was the app fully quit<br/>with Cmd+Q, then reopened?"}
    Q2 -->|No| F2["Cmd+Q — closing the window<br/>does NOT quit it.<br/>Cameras are scanned at launch only"]
    Q2 -->|Yes| Q3{"Does OBS preview<br/>show the video?"}
    Q3 -->|"Shows OBS logo"| F3["Scene is empty —<br/>add view.html as Browser Source"]
    Q3 -->|"'Waiting for remote camera'"| F4["Nobody is sending.<br/>Someone must open<br/>/?room=CODE and allow camera"]
    Q3 -->|Yes| F5["✅ Working"]

    classDef fix fill:#3a2f10,stroke:#d9a441,color:#e8eaf0
    classDef good fill:#16371f,stroke:#34c77b,color:#e8eaf0
    class F1,F2,F3,F4 fix
    class F5 good
```

**Diagnostic commands:**

```bash
# Does macOS see the camera device?
system_profiler SPCameraDataType | grep -E "^\s{4}\S.*:"

# Is the extension approved? Want "[activated enabled]",
# not "[activated waiting for user]"
systemextensionsctl list | grep -i cmio

# Did OBS actually start the virtual camera output?
grep "Starting Virtual Camera output" \
  ~/Library/Application\ Support/obs-studio/logs/*.txt | tail -1

# Was the browser launched AFTER the camera started?
ps -eo pid,lstart,comm | grep "Google Chrome$"
```

---

## 9. Running it

```bash
# Desktop app (dev)
cd desktop && npm install && npm run tauri dev

# Local signalling server (in-memory, no Redis needed)
cd web && npm install && npm start          # → http://localhost:8787

# Deploy the web side
cd web && vercel deploy --prod --archive=tgz
```

The app's **Server** field controls which backend it uses — the public Vercel URL by default, or `http://localhost:8787` for local-only testing.

---

## 10. If you continue this project

In rough priority order:

1. **Build Path B** — install free Xcode + sign in with any Apple ID, follow `desktop/src-tauri/macos/README-BUILD.md`. Removes the OBS dependency entirely and gives you a natively-named camera.
2. **Add TURN** — the single biggest reliability win for genuinely "anywhere in the world".
3. **Windows support** — reuse an existing MIT-licensed DirectShow filter rather than writing a driver; see `desktop/src-tauri/windows/WINDOWS.md`.
4. **Audio** — remote microphone as a virtual audio device.
5. **Code signing** — Apple Developer ($99/yr) + Windows cert, needed only for distributing installers to other people.
