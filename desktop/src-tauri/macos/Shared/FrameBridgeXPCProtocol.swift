// Shared between CameraBridge (XPC client, runs as a helper process spawned
// by the Rust core) and CameraExtension (XPC server, runs as the system
// extension process hosting the virtual camera device).
//
// Frames cross this boundary as IOSurface references, not raw bytes — the
// bridge writes each decoded frame into a CVPixelBuffer backed by an
// IOSurface, and only the surface handle (plus a little metadata) travels
// over XPC. IOSurface conforms to NSSecureCoding, so NSXPCConnection can
// pass it directly with no manual serialization and no extra frame copy.

import Foundation
import CoreVideo
import IOSurface

/// Fixed reverse-DNS Mach service name both sides connect through.
/// Must match `MachServiceName`-equivalent wiring in both entitlements files
/// (see Extension/CameraExtension.entitlements and Bridge/CameraBridge.entitlements)
/// and the `mach_service_name` build setting in project.yml.
let kCameraBridgeMachServiceName = "com.anywherecamera.app.camera-bridge"

/// Pixel format carried end-to-end: 32-bit BGRA, matching what the JS side
/// extracts from <canvas> ImageData (after an R/B channel swap performed on
/// this native side, see CameraBridge/main.swift) and what CMIOExtension's
/// own Apple sample uses for its stream format, so no conversion is needed
/// once a frame lands in a CVPixelBuffer.
let kFramePixelFormat = kCVPixelFormatType_32BGRA

/// Methods the CameraExtension (server) exposes to CameraBridge (client).
@objc protocol CameraBridgeServerProtocol {
    /// Push one decoded video frame into the virtual camera's live stream.
    /// `surface` backs a BGRA CVPixelBuffer of exactly `width` x `height`.
    /// `hostTimeNs` is CACurrentMediaTime()-style host time in nanoseconds,
    /// used to build the CMSampleBuffer's presentation timestamp.
    func pushFrame(surface: IOSurface, width: Int32, height: Int32, hostTimeNs: Int64)

    /// Bridge tells the extension whether a remote camera is currently
    /// connected. When false, the extension falls back to its own
    /// "waiting for camera" placeholder pattern instead of a frozen last
    /// frame — mirrors how a real webcam shows a dark frame when covered.
    func setConnected(_ connected: Bool)
}

/// Methods CameraBridge (client) exposes back to CameraExtension (server),
/// currently just used so the extension can report whether any consumer
/// app (Zoom, Meet, ...) is actively streaming — lets the Rust core show
/// accurate "camera in use" status in the app UI.
@objc protocol CameraBridgeClientProtocol {
    func streamingStateChanged(isStreaming: Bool)
}
