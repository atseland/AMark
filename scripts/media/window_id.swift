// Prints the window number of a process's main window, for `screencapture -l <number>`.
// Reads the window list only: it sends no input and brings nothing forward.
import CoreGraphics
import Foundation

guard CommandLine.arguments.count == 2, let pid = Int(CommandLine.arguments[1]) else { exit(2) }
let windows = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
for w in windows where (w[kCGWindowOwnerPID as String] as? Int) == pid {
    let bounds = w[kCGWindowBounds as String] as? [String: Any]
    if (w[kCGWindowLayer as String] as? Int) == 0, (bounds?["Width"] as? Double ?? 0) >= 1000, (bounds?["Height"] as? Double ?? 0) >= 600 {
        print(w[kCGWindowNumber as String] as? Int ?? 0)
        exit(0)
    }
}
exit(1)
