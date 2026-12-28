import Foundation

enum HeadscaleClient {
    private static let session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 3.0
        cfg.timeoutIntervalForResource = 5.0
        return URLSession(configuration: cfg)
    }()

    /// Strict TailRemote viewer URL validator: https only, port 443 or 7443, no credentials, non-loopback.
    static func validateViewerURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(), scheme == "https",
              url.user == nil, url.password == nil,
              let host = url.host?.lowercased(), !host.isEmpty,
              host != "localhost", host != "127.0.0.1", host != "::1" else {
            return nil
        }
        if let port = url.port, port != 443 && port != 7443 {
            return nil
        }
        return url
    }

    static func probeHost(rawURL: String) async -> [String: Any] {
        let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ["reachable": false, "url": rawURL]
        }

        var candidates: [String] = []
        if trimmed.hasPrefix("https://") {
            let base = trimmed.hasSuffix("/") ? trimmed : "\(trimmed)/"
            candidates.append(base)
        } else if !trimmed.contains("://") {
            let host = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            candidates.append("https://\(host):7443/")
            candidates.append("https://\(host)/")
        }

        for base in candidates {
            guard validateViewerURL(base) != nil else { continue }
            let infoStr = base.hasSuffix("/") ? "\(base)api/info" : "\(base)/api/info"
            guard let url = URL(string: infoStr) else { continue }
            var req = URLRequest(url: url)
            req.httpMethod = "GET"
            req.timeoutInterval = 2.5
            do {
                let (_, resp) = try await session.data(for: req)
                if let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode) {
                    var activeSessions = 0
                    let statusStr = base.hasSuffix("/") ? "\(base)api/status" : "\(base)/api/status"
                    if let statusURL = URL(string: statusStr) {
                        var sReq = URLRequest(url: statusURL)
                        sReq.httpMethod = "GET"
                        sReq.timeoutInterval = 1.5
                        if let (sData, sResp) = try? await session.data(for: sReq),
                           let sHttp = sResp as? HTTPURLResponse, (200...299).contains(sHttp.statusCode),
                           let sObj = try? JSONSerialization.jsonObject(with: sData) as? [String: Any],
                           let sessions = sObj["activeSessions"] as? Int {
                            activeSessions = sessions
                        }
                    }
                    return [
                        "reachable": true,
                        "url": base,
                        "status": http.statusCode,
                        "activeSessions": activeSessions,
                    ]
                }
            } catch {
                continue
            }
        }

        return ["reachable": false, "url": candidates.first ?? rawURL, "activeSessions": 0]
    }

    static func syremoteAPIRequest(
        method: String,
        serverURL: String,
        apiPath: String,
        token: String,
        bodyJSON: String
    ) async -> [String: Any] {
        let base = serverURL
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let parsedBase = URL(string: base),
              let scheme = parsedBase.scheme?.lowercased(),
              let host = parsedBase.host?.lowercased(), !host.isEmpty else {
            return ["ok": false, "status": 400, "error": "控制服务器地址格式无效", "errorCode": "INVALID_SERVER"]
        }
        let isLoopback = host == "localhost" || host == "127.0.0.1" || host == "::1"
        guard scheme == "https" || (scheme == "http" && isLoopback) else {
            return ["ok": false, "status": 400, "error": "控制服务器地址必须使用 https://", "errorCode": "INVALID_SERVER"]
        }

        let upperMethod = method.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard ["GET", "POST", "PATCH", "DELETE"].contains(upperMethod) else {
            return ["ok": false, "status": 400, "error": "不支持的请求方法", "errorCode": "INVALID_METHOD"]
        }

        let cleanPath = apiPath.hasPrefix("/") ? apiPath : "/\(apiPath)"
        guard let fullURL = URL(string: "\(base)/syremote/api\(cleanPath)") else {
            return ["ok": false, "status": 400, "error": "请求路径无效", "errorCode": "INVALID_URL"]
        }

        var req = URLRequest(url: fullURL)
        req.httpMethod = upperMethod
        req.timeoutInterval = 15.0
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        let cleanToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanToken.isEmpty {
            req.setValue("Bearer \(cleanToken)", forHTTPHeaderField: "Authorization")
        }
        if upperMethod != "GET", !bodyJSON.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = bodyJSON.data(using: .utf8)
        }

        do {
            let (data, resp) = try await session.data(for: req)
            let statusCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let ok = (200...299).contains(statusCode)
            let parsedObj = try? JSONSerialization.jsonObject(with: data)
            if ok {
                return [
                    "ok": true,
                    "status": statusCode,
                    "data": parsedObj ?? [:],
                ]
            }
            if let errDict = parsedObj as? [String: Any],
               let errMsg = errDict["error"] as? String, !errMsg.isEmpty {
                return [
                    "ok": false,
                    "status": statusCode,
                    "error": errMsg,
                    "errorCode": (errDict["errorCode"] as? String) ?? "HTTP_ERROR",
                ]
            }
            if statusCode == 404 {
                return [
                    "ok": false,
                    "status": 404,
                    "error": "服务器尚未启用 SyRemote 多用户服务（请在 Headscale 配置中开启 syremote.enabled: true）",
                    "errorCode": "NOT_ENABLED",
                ]
            }
            return [
                "ok": false,
                "status": statusCode,
                "error": "服务器返回错误 (\(statusCode))",
                "errorCode": "HTTP_ERROR",
            ]
        } catch {
            return [
                "ok": false,
                "status": 0,
                "error": "无法连接服务器: \(error.localizedDescription)",
                "errorCode": "NETWORK_ERROR",
            ]
        }
    }

    static func fetchHeadscaleNodes(
        serverURL: String,
        apiKey: String,
        magicDnsSuffix: String = ""
    ) async throws -> [[String: Any]] {
        let base = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(base)/api/v1/node"),
              let scheme = url.scheme?.lowercased(), (scheme == "https" || scheme == "http") else {
            throw NSError(domain: "SyRemote", code: 1, userInfo: [NSLocalizedDescriptionKey: "无效的 Headscale 地址"])
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        req.timeoutInterval = 8.0

        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            throw NSError(domain: "SyRemote", code: code, userInfo: [NSLocalizedDescriptionKey: "Headscale API 返回 HTTP \(code)"])
        }

        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rawNodes = obj["nodes"] as? [[String: Any]] else {
            return []
        }

        let cleanSuffix = magicDnsSuffix
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))

        return rawNodes.compactMap { node in
            let id = String(describing: node["id"] ?? "")
            let givenName = (node["givenName"] as? String) ?? (node["name"] as? String) ?? "unknown"
            let ips = (node["ipAddresses"] as? [String]) ?? []
            let ipv4 = ips.first(where: { !$0.contains(":") }) ?? ips.first ?? ""
            let online = (node["online"] as? Bool) ?? false
            let forcedTags = (node["forcedTags"] as? [String]) ?? []
            let validTags = (node["validTags"] as? [String]) ?? []
            let tags = Array(Set(forcedTags + validTags))

            var dnsName = ((node["dnsName"] as? String) ?? "")
                .trimmingCharacters(in: CharacterSet(charactersIn: ". "))
            if dnsName.isEmpty {
                if !cleanSuffix.isEmpty && !givenName.contains(".") {
                    dnsName = "\(givenName).\(cleanSuffix)"
                } else {
                    dnsName = givenName
                }
            }

            return [
                "id": id,
                "hostName": givenName,
                "dnsName": dnsName,
                "ipv4": ipv4,
                "os": "windows",
                "online": online,
                "tags": tags,
            ]
        }
    }
}
