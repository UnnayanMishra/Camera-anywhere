// Grabs decoded video frames from the remote camera's <video> element and
// streams them, as raw RGBA bytes, to the Rust core over a local TCP
// socket — which relays them on to the native CameraBridge helper (see
// src-tauri/src/camera_bridge.rs and ../src-tauri/macos/Bridge/main.swift).
//
// Deliberately uses <canvas> + requestVideoFrameCallback rather than
// WebCodecs' MediaStreamTrackProcessor: the latter isn't reliably
// supported in WKWebView (what Tauri uses on macOS), while canvas frame
// grabbing is universally supported and still comfortably keeps up with
// 720p30 on modern hardware.
//
// Wire format matches what camera_bridge.rs expects verbatim (byte-for-
// byte passthrough all the way to the Swift bridge's stdin reader):
//   [u32 width LE][u32 height LE][u64 hostTimeNs LE][u32 length LE][RGBA bytes]

const WIDTH = 1280;
const HEIGHT = 720;

export class FrameSender {
  private canvas: OffscreenCanvas;
  private ctx: OffscreenCanvasRenderingContext2D;
  private socket: WebSocket | null = null;
  private video: HTMLVideoElement | null = null;
  private rafHandle: number | null = null;
  private running = false;

  constructor() {
    this.canvas = new OffscreenCanvas(WIDTH, HEIGHT);
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true })!;
  }

  /** Connects to the Rust-side local relay and starts pulling frames from `video`. */
  async start(video: HTMLVideoElement, relayAddr: string) {
    this.stop();
    this.video = video;
    this.running = true;

    // relayAddr is "127.0.0.1:PORT" from get_frame_relay_addr — a real
    // WebSocket server on the Rust side (see camera_bridge.rs). Chosen
    // over per-frame Tauri `invoke` calls because that IPC path is far too
    // slow to sustain 30fps of ~3.5MB raw frames; a local WebSocket stays
    // well under a millisecond per hop and needs no extra Tauri plugin.
    this.socket = new WebSocket(`ws://${relayAddr}`);
    this.socket.binaryType = "arraybuffer";

    await new Promise<void>((resolve, reject) => {
      this.socket!.onopen = () => resolve();
      this.socket!.onerror = () => reject(new Error("frame relay connection failed"));
    });

    this.pump();
  }

  stop() {
    this.running = false;
    if (this.rafHandle !== null) {
      this.video?.cancelVideoFrameCallback?.(this.rafHandle);
      this.rafHandle = null;
    }
    this.socket?.close();
    this.socket = null;
    this.video = null;
  }

  private pump = () => {
    if (!this.running || !this.video) return;
    const v = this.video;

    const draw = (_now: number, metadata: VideoFrameCallbackMetadata) => {
      if (!this.running) return;
      try {
        this.ctx.drawImage(v, 0, 0, WIDTH, HEIGHT);
        const imageData = this.ctx.getImageData(0, 0, WIDTH, HEIGHT);
        this.sendFrame(imageData.data, metadata.mediaTime);
      } catch {
        // Transient decode/draw errors (e.g. mid-reconnect) — skip this
        // frame rather than tearing down the whole pipeline.
      }
      if (this.running && v.requestVideoFrameCallback) {
        this.rafHandle = v.requestVideoFrameCallback(draw);
      }
    };

    if (v.requestVideoFrameCallback) {
      this.rafHandle = v.requestVideoFrameCallback(draw);
    } else {
      // Fallback for engines without rVFC: plain rAF loop.
      const loop = () => {
        if (!this.running) return;
        draw(performance.now(), { mediaTime: performance.now() / 1000 } as VideoFrameCallbackMetadata);
        this.rafHandle = requestAnimationFrame(loop);
      };
      this.rafHandle = requestAnimationFrame(loop);
    }
  };

  private sendFrame(rgba: Uint8ClampedArray, mediaTimeSeconds: number) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    // Backpressure guard: if the socket's outbound buffer is piling up
    // (native side can't keep up, e.g. bridge not running), drop frames
    // rather than letting memory grow unbounded.
    if (this.socket.bufferedAmount > 8 * 1024 * 1024) return;

    const header = new ArrayBuffer(20);
    const view = new DataView(header);
    view.setUint32(0, WIDTH, true);
    view.setUint32(4, HEIGHT, true);
    view.setBigUint64(8, BigInt(Math.round(mediaTimeSeconds * 1e9)), true);
    view.setUint32(16, rgba.byteLength, true);

    this.socket.send(header);
    this.socket.send(rgba.buffer);
  }
}
