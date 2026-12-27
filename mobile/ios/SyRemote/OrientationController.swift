import UIKit

enum ViewerOrientationMode: CaseIterable {
    case landscape
    case portrait
    case auto

    var label: String {
        switch self {
        case .landscape: return "横屏"
        case .portrait: return "竖屏"
        case .auto: return "自动"
        }
    }

    var mask: UIInterfaceOrientationMask {
        switch self {
        case .landscape: return .landscape
        case .portrait: return .portrait
        case .auto: return .allButUpsideDown
        }
    }

    func next() -> ViewerOrientationMode {
        switch self {
        case .landscape: return .portrait
        case .portrait: return .auto
        case .auto: return .landscape
        }
    }
}

final class SyRemoteAppDelegate: NSObject, UIApplicationDelegate {
    static var orientationMask: UIInterfaceOrientationMask = .portrait

    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        return Self.orientationMask
    }
}

@MainActor
enum OrientationController {
    static func apply(_ mode: ViewerOrientationMode) {
        SyRemoteAppDelegate.orientationMask = mode.mask

        guard let scene = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first else {
            return
        }

        for window in scene.windows {
            window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
        }

        let prefs = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: mode.mask)
        scene.requestGeometryUpdate(prefs) { _ in }
    }
}
