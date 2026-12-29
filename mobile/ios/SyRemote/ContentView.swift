import SwiftUI
import WebKit

struct ContentView: View {
    @State private var activeSession: RemoteSessionTarget?

    var body: some View {
        ZStack {
            Color(red: 13 / 255, green: 16 / 255, blue: 22 / 255)
                .ignoresSafeArea()

            DashboardWebView { target in
                activeSession = target
            }
            .ignoresSafeArea()
        }
        .fullScreenCover(item: $activeSession) { target in
            RemoteViewerView(target: target) {
                activeSession = nil
            }
        }
    }
}

private struct DashboardWebView: UIViewRepresentable {
    let onOpenRemote: (RemoteSessionTarget) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onOpenRemote: onOpenRemote)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.userContentController.add(context.coordinator, name: "syremote")

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.isOpaque = false
        wv.backgroundColor = UIColor(red: 13 / 255, green: 16 / 255, blue: 22 / 255, alpha: 1)
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.scrollView.bounces = false
        context.coordinator.webView = wv
        NotificationCenter.default.addObserver(context.coordinator, selector: #selector(Coordinator.didBecomeActive),
                                               name: UIApplication.didBecomeActiveNotification, object: nil)

        if let wwwURL = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "www") {
            wv.loadFileURL(wwwURL, allowingReadAccessTo: wwwURL.deletingLastPathComponent())
        }
        return wv
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKScriptMessageHandler {
        weak var webView: WKWebView?
        let onOpenRemote: (RemoteSessionTarget) -> Void

        init(onOpenRemote: @escaping (RemoteSessionTarget) -> Void) {
            self.onOpenRemote = onOpenRemote
        }

        @objc func didBecomeActive() {
            webView?.evaluateJavaScript("window.__syremoteRefresh?.()")
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let dict = message.body as? [String: Any],
                  let id = dict["id"] as? String,
                  let action = dict["action"] as? String else {
                return
            }
            let payload = (dict["payload"] as? [String: Any]) ?? [:]

            Task { @MainActor in
                switch action {
                case "openRemoteViewer":
                    if let urlStr = payload["url"] as? String,
                       let url = HeadscaleClient.validateViewerURL(urlStr) {
                        let title = (payload["title"] as? String) ?? "远程桌面"
                        self.onOpenRemote(RemoteSessionTarget(url: url, title: title))
                        self.resolve(id: id, ok: true, value: ["opened": true])
                    } else {
                        self.resolve(id: id, ok: false, value: "控制链接必须为有效的 HTTPS (443/7443) 地址")
                    }

                case "openSettings":
                    let opened = await UIApplication.shared.open(URL(string: UIApplication.openSettingsURLString)!)
                    self.resolve(id: id, ok: opened, value: opened)

                case "openTailscaleApp":
                    if let tsURL = URL(string: "tailscale://"), UIApplication.shared.canOpenURL(tsURL) {
                        let opened = await UIApplication.shared.open(tsURL)
                        if opened {
                            self.resolve(id: id, ok: true, value: ["opened": true])
                        } else {
                            self.resolve(id: id, ok: false, value: "请手动打开 Tailscale 并连接 VPN")
                        }
                    } else {
                        self.resolve(id: id, ok: false, value: "未安装官方 Tailscale App")
                    }

                case "probeHost":
                    let urlStr = (payload["url"] as? String) ?? ""
                    let result = await HeadscaleClient.probeHost(rawURL: urlStr)
                    self.resolve(id: id, ok: true, value: result)

                case "fetchHeadscaleNodes":
                    let server = (payload["serverUrl"] as? String) ?? ""
                    let apiKey = (payload["apiKey"] as? String) ?? ""
                    let magicDnsSuffix = (payload["magicDnsSuffix"] as? String) ?? ""
                    do {
                        let nodes = try await HeadscaleClient.fetchHeadscaleNodes(
                            serverURL: server,
                            apiKey: apiKey,
                            magicDnsSuffix: magicDnsSuffix
                        )
                        self.resolve(id: id, ok: true, value: nodes)
                    } catch {
                        self.resolve(id: id, ok: false, value: error.localizedDescription)
                    }

                case "syremoteApi":
                    let method = (payload["method"] as? String) ?? "GET"
                    let server = (payload["serverUrl"] as? String) ?? ""
                    let apiPath = (payload["path"] as? String) ?? ""
                    let token = (payload["token"] as? String) ?? ""
                    let bodyJson = (payload["bodyJson"] as? String) ?? ""
                    let res = await HeadscaleClient.syremoteAPIRequest(
                        method: method,
                        serverURL: server,
                        apiPath: apiPath,
                        token: token,
                        bodyJSON: bodyJson
                    )
                    self.resolve(id: id, ok: true, value: res)

                default:
                    self.resolve(id: id, ok: false, value: "unknown action: \(action)")
                }
            }
        }

        @MainActor
        private func resolve(id: String, ok: Bool, value: Any) {
            guard let wv = webView else { return }
            let encodedValue: String
            if let str = value as? String {
                let data = try? JSONSerialization.data(withJSONObject: [str])
                let arrStr = data.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
                encodedValue = String(arrStr.dropFirst().dropLast())
            } else if JSONSerialization.isValidJSONObject(value),
                      let data = try? JSONSerialization.data(withJSONObject: value),
                      let jsonStr = String(data: data, encoding: .utf8) {
                encodedValue = jsonStr
            } else {
                encodedValue = "null"
            }

            let safeID = id.replacingOccurrences(of: "'", with: "")
            let js = "window.__syremoteNativeResolve('\(safeID)', \(ok ? "true" : "false"), \(encodedValue));"
            wv.evaluateJavaScript(js)
        }
    }
}
