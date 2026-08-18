// Hosts the XPC listener that CameraBridge connects to, receives pushed
// BGRA frames (as IOSurfaces), and hands the latest one to the device
// source every time macOS asks for the next frame (kFrameRate times/sec).
//
// Threading note: pushFrame(...) arrives on an XPC callback queue while
// fillLatestFrame(...) is called from the device's DispatchSourceTimer
// queue — both queues are serviced concurrently, so access to `_latest`
// is guarded by a lock rather than assumed single-threaded.

import Foundation
import CoreVideo
import IOSurface
import Accelerate.vImage
import os.log

final class FrameServer: NSObject, NSXPCListenerDelegate, CameraBridgeServerProtocol {

    private let listener: NSXPCListener
    private let lock = NSLock()
    private var _latestSurface: IOSurface?
    private var _latestSize: (width: Int, height: Int) = (0, 0)
    private var _lastFrameAt: Date = .distantPast
    private var _connected = false

    /// How stale the last received frame can be before we fall back to the
    /// placeholder pattern — covers both "nobody connected yet" and "the
    /// remote side dropped mid-call" without needing a separate timeout.
    private let staleAfter: TimeInterval = 2.0

    override init() {
        listener = NSXPCListener(machServiceName: kCameraBridgeMachServiceName)
        super.init()
        listener.delegate = self
        listener.resume()
        logger.info("FrameServer listening on Mach service \(kCameraBridgeMachServiceName, privacy: .public)")
    }

    // MARK: NSXPCListenerDelegate

    func listener(_ listener: NSXPCListener, shouldAcceptNewConnection newConnection: NSXPCConnection) -> Bool {
        newConnection.exportedInterface = NSXPCInterface(with: CameraBridgeServerProtocol.self)
        newConnection.exportedObject = self
        newConnection.remoteObjectInterface = NSXPCInterface(with: CameraBridgeClientProtocol.self)
        newConnection.invalidationHandler = { logger.info("CameraBridge connection invalidated") }
        newConnection.interruptionHandler = { logger.info("CameraBridge connection interrupted") }
        newConnection.resume()
        return true
    }

    // MARK: CameraBridgeServerProtocol (called by CameraBridge over XPC)

    func pushFrame(surface: IOSurface, width: Int32, height: Int32, hostTimeNs: Int64) {
        lock.lock()
        _latestSurface = surface
        _latestSize = (Int(width), Int(height))
        _lastFrameAt = Date()
        lock.unlock()
    }

    func setConnected(_ connected: Bool) {
        lock.lock()
        _connected = connected
        lock.unlock()
    }

    func notifyConsumerStreaming(_ isStreaming: Bool) {
        // Room for pushing state back to CameraBridge -> Rust core later
        // (e.g. to show "Zoom is using this camera" in the app UI).
    }

    // MARK: Frame delivery to the device source

    /// Copies the latest available frame into `pixelBuffer`, or paints the
    /// "waiting for camera" placeholder if nothing recent has arrived.
    func fillLatestFrame(into pixelBuffer: CVPixelBuffer, width: Int, height: Int) {
        lock.lock()
        let surface = _latestSurface
        let size = _latestSize
        let fresh = Date().timeIntervalSince(_lastFrameAt) < staleAfter
        let connected = _connected
        lock.unlock()

        if let surface, fresh, connected, size.width == width, size.height == height {
            copySurface(surface, into: pixelBuffer, width: width, height: height)
        } else {
            paintPlaceholder(into: pixelBuffer, width: width, height: height)
        }
    }

    private func copySurface(_ surface: IOSurface, into pixelBuffer: CVPixelBuffer, width: Int, height: Int) {
        surface.lock(options: .readOnly, seed: nil)
        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        defer {
            surface.unlock(options: .readOnly, seed: nil)
            CVPixelBufferUnlockBaseAddress(pixelBuffer, [])
        }
        guard let src = surface.baseAddress, let dst = CVPixelBufferGetBaseAddress(pixelBuffer) else { return }
        let srcStride = surface.bytesPerRow
        let dstStride = CVPixelBufferGetBytesPerRow(pixelBuffer)
        let rowBytes = min(srcStride, dstStride)
        for row in 0..<height {
            memcpy(dst.advanced(by: row * dstStride), src.advanced(by: row * srcStride), rowBytes)
        }
    }

    /// Solid dark-slate frame with a centered "waiting" affordance is drawn
    /// by the Rust/JS side ahead of time and cached — here we just paint a
    /// flat color so the extension itself stays free of font/text
    /// rendering dependencies. (The desktop app's own preview already
    /// shows a richer "waiting for someone to connect" message; this
    /// placeholder is only what third-party apps like Zoom see before
    /// that point.)
    private func paintPlaceholder(into pixelBuffer: CVPixelBuffer, width: Int, height: Int) {
        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }
        guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else { return }
        let stride = CVPixelBufferGetBytesPerRow(pixelBuffer)
        // BGRA slate-gray, ~ #1a1d24.
        let pixel: [UInt8] = [0x24, 0x1d, 0x1a, 0xff]
        for row in 0..<height {
            let rowPtr = base.advanced(by: row * stride).assumingMemoryBound(to: UInt8.self)
            for col in 0..<width {
                rowPtr[col * 4 + 0] = pixel[0]
                rowPtr[col * 4 + 1] = pixel[1]
                rowPtr[col * 4 + 2] = pixel[2]
                rowPtr[col * 4 + 3] = pixel[3]
            }
        }
    }
}
