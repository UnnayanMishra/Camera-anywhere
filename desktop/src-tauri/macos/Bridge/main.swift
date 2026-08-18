// CameraBridge — small always-a-child-process helper spawned by the Rust
// core (see src-tauri/src/camera_bridge.rs). Sits between the Tauri app's
// webview (which decodes WebRTC frames in JS) and the CameraExtension
// system-extension process (which the OS treats as the actual camera
// hardware). Exists as its own binary — rather than folding this logic
// into the extension or the main app — for two reasons:
//   1. The extension's sandboxed process is managed entirely by sysextd
//      and shouldn't also be reading arbitrary stdin from our app.
//   2. Rust has no natural way to speak XPC/Objective-C directly; a tiny
//      Swift process with a dead-simple stdin protocol is far less risky
//      than pulling an ObjC-bridging crate into the Rust core.
//
// Wire protocol on stdin, repeated per frame, all little-endian:
//   [u32 width][u32 height][u64 hostTimeNs][u32 byteLength][byteLength bytes of RGBA]
// RGBA (as produced by <canvas> getImageData) is swapped to BGRA here using
// vImage before handing the buffer to the extension, since that's the
// pixel format CMIOExtensionDeviceSource was set up with.
//
// A single control line "CONNECTED 0\n" or "CONNECTED 1\n" may arrive
// instead of a frame header at any point (detected by the first 4 bytes
// spelling "CTRL"); see readLoop() below.

import Foundation
import CoreVideo
import IOSurface
import Accelerate.vImage

final class ExtensionClient: NSObject, CameraBridgeClientProtocol {
    private var connection: NSXPCConnection?

    func connect() {
        let conn = NSXPCConnection(machServiceName: kCameraBridgeMachServiceName, options: [])
        conn.remoteObjectInterface = NSXPCInterface(with: CameraBridgeServerProtocol.self)
        conn.exportedInterface = NSXPCInterface(with: CameraBridgeClientProtocol.self)
        conn.exportedObject = self
        conn.invalidationHandler = { [weak self] in
            FileHandle.standardError.write("CameraBridge: extension connection invalidated, will retry\n".data(using: .utf8)!)
            self?.connection = nil
        }
        conn.resume()
        connection = conn
    }

    var server: CameraBridgeServerProtocol? {
        if connection == nil { connect() }
        return connection?.remoteObjectProxyWithErrorHandler { error in
            FileHandle.standardError.write("CameraBridge: XPC error: \(error)\n".data(using: .utf8)!)
        } as? CameraBridgeServerProtocol
    }

    func streamingStateChanged(isStreaming: Bool) {
        print("STREAMING \(isStreaming ? 1 : 0)")
        fflush(stdout)
    }
}

let client = ExtensionClient()
client.connect()

// Reusable IOSurface pool keyed by size so we're not allocating a fresh
// surface (and its backing VM pages) on every single frame at 30fps.
final class SurfacePool {
    private var surface: IOSurface?
    private var width = 0, height = 0

    func surface(width w: Int, height h: Int) -> IOSurface {
        if let s = surface, width == w, height == h { return s }
        let props: [IOSurfacePropertyKey: Any] = [
            .width: w, .height: h,
            .bytesPerElement: 4,
            .pixelFormat: kCVPixelFormatType_32BGRA,
        ]
        let s = IOSurface(properties: props)!
        surface = s; width = w; height = h
        return s
    }
}
let pool = SurfacePool()

func swapRGBAtoBGRA(_ src: UnsafeMutablePointer<UInt8>, width: Int, height: Int, into surface: IOSurface) {
    surface.lock(options: [], seed: nil)
    defer { surface.unlock(options: [], seed: nil) }
    var srcBuffer = vImage_Buffer(data: src, height: vImagePixelCount(height), width: vImagePixelCount(width), rowBytes: width * 4)
    var dstBuffer = vImage_Buffer(data: surface.baseAddress, height: vImagePixelCount(height), width: vImagePixelCount(width), rowBytes: surface.bytesPerRow)
    // RGBA -> BGRA is a channel permutation: swap R and B, keep G and A.
    var permuteMap: [UInt8] = [2, 1, 0, 3]
    vImagePermuteChannels_ARGB8888(&srcBuffer, &dstBuffer, &permuteMap, 0)
}

func readExact(_ handle: FileHandle, _ count: Int) -> Data? {
    var data = Data(capacity: count)
    while data.count < count {
        guard let chunk = try? handle.read(upToCount: count - data.count), !chunk.isEmpty else { return nil }
        data.append(chunk)
    }
    return data
}

func readLoop() {
    let stdin = FileHandle.standardInput
    while true {
        guard let header = readExact(stdin, 20) else { break } // 4+4+8+4
        let width = header[0..<4].withUnsafeBytes { $0.load(as: UInt32.self) }
        let height = header[4..<8].withUnsafeBytes { $0.load(as: UInt32.self) }
        let hostTimeNs = header[8..<16].withUnsafeBytes { $0.load(as: Int64.self) }
        let length = header[16..<20].withUnsafeBytes { $0.load(as: UInt32.self) }

        // Sentinel: width == 0xFFFFFFFF encodes a connection-state control
        // message instead of a frame; `length` carries the boolean.
        if width == 0xFFFF_FFFF {
            client.server?.setConnected(length != 0)
            continue
        }

        guard let payload = readExact(stdin, Int(length)) else { break }
        var mutablePayload = payload
        mutablePayload.withUnsafeMutableBytes { (raw: UnsafeMutableRawBufferPointer) in
            guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return }
            let surface = pool.surface(width: Int(width), height: Int(height))
            swapRGBAtoBGRA(base, width: Int(width), height: Int(height), into: surface)
            client.server?.pushFrame(surface: surface, width: Int32(width), height: Int32(height), hostTimeNs: hostTimeNs)
        }
    }
    FileHandle.standardError.write("CameraBridge: stdin closed, exiting\n".data(using: .utf8)!)
    exit(0)
}

readLoop()
