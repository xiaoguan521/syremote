import SwiftUI
import WebKit

struct RemoteSessionTarget: Identifiable, Equatable {
    let id = UUID()
    let url: URL
    let title: String
}

struct RemoteViewerView: View {
    let target: RemoteSessionTarget
    let onDismiss: () -> Void

    @State private var toolbarExpanded = false
    @State private var shortcutsExpanded = false
    @State private var orientationMode: ViewerOrientationMode = .landscape
    @StateObject private var bridge = ViewerWebBridge()

    var body: some View {
        ZStack(alignment: .top) {
            Color(red: 16 / 255, green: 21 / 255, blue: 30 / 255)
                .ignoresSafeArea()

            RemoteWebViewRepresentable(url: target.url, bridge: bridge)
                .ignoresSafeArea()

            VStack(spacing: 6) {
                Button {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        toolbarExpanded.toggle()
                        if !toolbarExpanded {
                            shortcutsExpanded = false
                        }
                    }
                } label: {
                    Text(toolbarExpanded ? "▴ 收起" : "▾ \(target.title)")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundColor(Color(red: 237 / 255, green: 242 / 255, blue: 250 / 255))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 5)
                        .background(Color(red: 16 / 255, green: 21 / 255, blue: 30 / 255).opacity(0.88))
                        .overlay(
                            Capsule()
                                .stroke(Color(red: 136 / 255, green: 173 / 255, blue: 255 / 255), lineWidth: 1)
                        )
                        .clipShape(Capsule())
                }

                if toolbarExpanded {
                    // First row: 方向、快捷键、退出 (no soft-keyboard placeholder on iOS)
                    HStack(spacing: 6) {
                        toolChip("方向:\(orientationMode.label)") {
                            orientationMode = orientationMode.next()
                            OrientationController.apply(orientationMode)
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.18) {
                                bridge.triggerResize()
                            }
                        }

                        toolChip(shortcutsExpanded ? "收起快捷键" : "快捷键", accent: shortcutsExpanded) {
                            withAnimation(.easeInOut(duration: 0.14)) {
                                shortcutsExpanded.toggle()
                            }
                        }

                        toolChip("退出", danger: true) {
                            OrientationController.apply(.portrait)
                            onDismiss()
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .background(Color(red: 16 / 255, green: 21 / 255, blue: 30 / 255).opacity(0.92))
                    .overlay(
                        RoundedRectangle(cornerRadius: 14)
                            .stroke(Color.white.opacity(0.14), lineWidth: 1)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 14))

                    if shortcutsExpanded {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                toolChip("Esc") { bridge.sendKey("Escape", code: "Escape", keyCode: 27) }
                                toolChip("Tab") { bridge.sendKey("Tab", code: "Tab", keyCode: 9) }
                                toolChip("Win") { bridge.sendKey("Meta", code: "MetaLeft", keyCode: 91) }
                                toolChip("复制") { bridge.sendCombo("c", code: "KeyC", keyCode: 67, ctrl: true) }
                                toolChip("粘贴") { bridge.sendCombo("v", code: "KeyV", keyCode: 86, ctrl: true) }
                                toolChip("Alt+Tab") { bridge.sendCombo("Tab", code: "Tab", keyCode: 9, alt: true) }
                                toolChip("重连") { bridge.reload() }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                        }
                        .background(Color(red: 16 / 255, green: 21 / 255, blue: 30 / 255).opacity(0.92))
                        .overlay(
                            RoundedRectangle(cornerRadius: 14)
                                .stroke(Color.white.opacity(0.14), lineWidth: 1)
                        )
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                        .padding(.horizontal, 12)
                    }
                }
            }
            .padding(.top, 8)
        }
        .statusBarHidden(true)
        .persistentSystemOverlays(.hidden)
        .onAppear {
            UIApplication.shared.isIdleTimerDisabled = true
            OrientationController.apply(orientationMode)
        }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            OrientationController.apply(.portrait)
        }
    }

    private func toolChip(
        _ title: String,
        accent: Bool = false,
        danger: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: .semibold))
                .foregroundColor(.white)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    danger
                        ? Color(red: 220 / 255, green: 38 / 255, blue: 38 / 255)
                        : (accent
                            ? Color(red: 40 / 255, green: 89 / 255, blue: 217 / 255)
                            : Color(red: 28 / 255, green: 37 / 255, blue: 53 / 255))
                )
                .clipShape(RoundedRectangle(cornerRadius: 10))
        }
    }
}

@MainActor
final class ViewerWebBridge: ObservableObject {
    weak var webView: WKWebView?

    func sendKey(_ key: String, code: String, keyCode: Int) {
        let js = """
        (function(){
          var t = document.activeElement || document.body;
          var opts = {key:'\(key)', code:'\(code)', keyCode:\(keyCode), which:\(keyCode), bubbles:true, cancelable:true};
          t.dispatchEvent(new KeyboardEvent('keydown', opts));
          t.dispatchEvent(new KeyboardEvent('keyup', opts));
        })();
        """
        webView?.evaluateJavaScript(js)
    }

    func sendCombo(_ key: String, code: String, keyCode: Int, ctrl: Bool = false, alt: Bool = false) {
        let js = """
        (function(){
          var t = document.activeElement || document.body;
          var opts = {key:'\(key)', code:'\(code)', keyCode:\(keyCode), which:\(keyCode), ctrlKey:\(ctrl), altKey:\(alt), bubbles:true, cancelable:true};
          t.dispatchEvent(new KeyboardEvent('keydown', opts));
          t.dispatchEvent(new KeyboardEvent('keyup', opts));
        })();
        """
        webView?.evaluateJavaScript(js)
    }

    func triggerResize() {
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('resize'));")
    }

    func reload() {
        webView?.reload()
    }
}

private struct RemoteWebViewRepresentable: UIViewRepresentable {
    let url: URL
    let bridge: ViewerWebBridge

    func makeCoordinator() -> NavCoordinator {
        NavCoordinator(allowedHost: url.host?.lowercased() ?? "")
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.isOpaque = false
        wv.backgroundColor = UIColor(red: 13 / 255, green: 16 / 255, blue: 22 / 255, alpha: 1)
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.scrollView.bounces = false
        wv.navigationDelegate = context.coordinator
        bridge.webView = wv
        wv.load(URLRequest(url: url))
        return wv
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class NavCoordinator: NSObject, WKNavigationDelegate {
        let allowedHost: String

        init(allowedHost: String) {
            self.allowedHost = allowedHost
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let target = navigationAction.request.url,
                  target.scheme?.lowercased() == "https",
                  target.host?.lowercased() == allowedHost else {
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }
    }
}
