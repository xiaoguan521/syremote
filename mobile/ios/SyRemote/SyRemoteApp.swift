import SwiftUI

@main
struct SyRemoteApp: App {
    @UIApplicationDelegateAdaptor(SyRemoteAppDelegate.self) var appDelegate

    var body: some Scene {
        WindowGroup {
            ContentView()
                .preferredColorScheme(.dark)
        }
    }
}
