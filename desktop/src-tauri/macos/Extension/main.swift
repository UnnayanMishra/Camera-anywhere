// Entry point for the CameraExtension system-extension process. Unlike a
// regular app extension (.appex loaded in-process via NSExtensionMain),
// a CMIOExtension/System Extension is its own standalone executable that
// sysextd launches directly — so this main.swift *is* the whole process.

import Foundation
import CoreMediaIO

let providerSource = CameraExtensionProviderSource(clientQueue: nil)
CMIOExtensionProvider.startService(provider: providerSource.provider)

logger.info("Anywhere Camera extension started, provider registered")

CFRunLoopRun()
