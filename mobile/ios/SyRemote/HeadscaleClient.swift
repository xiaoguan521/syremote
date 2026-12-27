import Foundation

enum HeadscaleClient {
    private static let session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 3.0
        cfg.timeoutIntervalForResource = 5.0
        return URLSession(configuration: cfg)
    }()

    static func probeHost(rawURL: String) async -> [String: Any] {
        let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ["reachable": false, "url": rawURL]
        }

        var candidates: [String] = []
        if trimmed.hasPrefix("https://") || trimmed.hasPrefix("http://") {
            let base = trimmed.hasSuffix("/") ? trimmed : "\(trimmed)/"
            candidates.append(base)
        } else {
            let host = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            candidates.append("https://\(host):7443/")
            candidates.append("https://\(host)/")
        }

        for base in candidates {
            let infoStr = base.hasSuffix("/") ? "\(base)api/info" : "\(base)/api/info"
            guard let url = URL(string: infoStr) else { continue }
            var req = URLRequest(url: url)
            req.httpMethod = "GET"
            req.timeoutInterval = 2.5
            do {
                let (_, resp) = try await session.data(for: req)
                if let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode) {
                    return [
                        "reachable": true,
                        "url": base,
                        "status": http.statusCode,
                    ]
                }
            } catch {
                continue
            }
        }

        return ["reachable": false, "url": candidates.first ?? rawURL]
    }

    static func fetchHeadscaleNodes(serverURL: String, apiKey: String) async throws -> [[String: Any]] {
        let base = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(base)/api/v1/node") else {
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

        return rawNodes.compactMap { node in
            let id = String(describing: node["id"] ?? "")
            let givenName = (node["givenName"] as? String) ?? (node["name"] as? String) ?? "unknown"
            let ips = (node["ipAddresses"] as? [String]) ?? []
            let ipv4 = ips.first(where: { !$0.contains(":") }) ?? ips.first ?? ""
            let online = (node["online"] as? Bool) ?? false
            let forcedTags = (node["forcedTags"] as? [String]) ?? []
            let validTags = (node["validTags"] as? [String]) ?? []
            let tags = Array(Set(forcedTags + validTags))

            // Prefer full DNS name when present; fallback to givenName or IPv4
            let dnsName = (node["dnsName"] as? String)?.trimmingCharacters(in: CharacterSet(charactersIn: "."))
                ?? givenName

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
