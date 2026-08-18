// ExtensionInstaller — tiny CLI helper the Rust core shells out to once
// (on first "Setup Camera" click, or an explicit "Enable system camera"
// action) to request activation of the CameraExtension system extension.
//
// This has to be its own step because OSSystemExtensionRequest must be
// issued by a process belonging to the *container app* bundle (the
// framework validates the calling process's bundle against
// Contents/Library/SystemExtensions/), and our main executable is the
// Rust/Tauri binary, which doesn't link Foundation's ObjC runtime in a way
// that makes calling System Extensions APIs directly straightforward. A
// small Swift helper invoked via `std::process::Command` keeps the Rust
// side simple: it just runs this, reads one line of JSON from stdout, done.
//
// Prints exactly one line of JSON to stdout, then exits:
//   {"status":"activated"}
//   {"status":"needs-user-approval"}   -> user must approve in
//                                          System Settings > General >
//                                          Login Items & Extensions
//   {"status":"failed","error":"..."}

import Foundation
import SystemExtensions

let extensionIdentifier = "com.anywherecamera.app.camera-extension"

final class InstallerDelegate: NSObject, OSSystemExtensionRequestDelegate {
    let done: (String) -> Void
    init(done: @escaping (String) -> Void) { self.done = done }

    func request(_ request: OSSystemExtensionRequest, didFinishWithResult result: OSSystemExtensionRequest.Result) {
        if result == .completed {
            done(#"{"status":"activated"}"#)
        } else {
            done(#"{"status":"needs-user-approval"}"#)
        }
    }

    func request(_ request: OSSystemExtensionRequest, didFailWithError error: Error) {
        let escaped = error.localizedDescription.replacingOccurrences(of: "\"", with: "'")
        done(#"{"status":"failed","error":"\#(escaped)"}"#)
    }

    func requestNeedsUserApproval(_ request: OSSystemExtensionRequest) {
        // Result callback still fires after this; nothing to do here but
        // it's useful to know this path was hit when reading Console logs.
    }

    func request(_ request: OSSystemExtensionRequest, actionForReplacingExtension existing: OSSystemExtensionProperties, withExtension ext: OSSystemExtensionProperties) -> OSSystemExtensionRequest.ReplacementAction {
        .replace
    }
}

let semaphore = DispatchSemaphore(value: 0)
var resultLine = #"{"status":"failed","error":"timed out"}"#

let delegate = InstallerDelegate { line in
    resultLine = line
    semaphore.signal()
}

let request = OSSystemExtensionRequest.activationRequest(forExtensionIdentifier: extensionIdentifier, queue: .main)
request.delegate = delegate
OSSystemExtensionManager.shared.submitRequest(request)

_ = semaphore.wait(timeout: .now() + 30)
print(resultLine)
