package com.xiaoguan521.syremote

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import org.json.JSONObject
import syremotets.Syremotets
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    companion object {
        private const val TAG = "SyRemoteMain"
    }

    private lateinit var webView: WebView
    private class VpnRequest(val id: String, val enroll: Boolean, val consentOnly: Boolean, val run: () -> Unit)
    @Volatile private var activeVpn: VpnRequest? = null
    // Keep the launcher reserved even if its request was cancelled. Its late
    // result must never be delivered to a new request.
    private var awaitingPermission = false
    private val bgExecutor = Executors.newSingleThreadExecutor()
    private val initialProfile = java.util.concurrent.CountDownLatch(1)
    private val pollExecutor = Executors.newSingleThreadExecutor()
    private val apiExecutor = Executors.newCachedThreadPool()

    private val notifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    private fun offerNotifications() {
        if (Build.VERSION.SDK_INT < 33 || isFinishing || isDestroyed) return
        val permission = android.Manifest.permission.POST_NOTIFICATIONS
        val prefs = getPreferences(MODE_PRIVATE)
        if (checkSelfPermission(permission) == android.content.pm.PackageManager.PERMISSION_GRANTED ||
            prefs.getBoolean("notificationOffered", false)) return
        runCatching {
            notifications.launch(permission)
            prefs.edit().putBoolean("notificationOffered", true).apply()
        }.onFailure { Log.w(TAG, "Unable to request notification permission", it) }
    }

    private val vpnConsentLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            awaitingPermission = false
            val request = activeVpn ?: return@registerForActivityResult
            if (result.resultCode == Activity.RESULT_OK) {
                startAuthorized(request)
            } else {
                finishVpn(request, "VPN 授权未完成，请重试并允许连接，或检查系统中是否有其他始终开启的 VPN")
            }
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this)
        setContentView(webView)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = true
            cacheMode = WebSettings.LOAD_DEFAULT
        }
        webView.webViewClient = WebViewClient()
        webView.webChromeClient = WebChromeClient()
        webView.addJavascriptInterface(AndroidBridge(), "SyRemoteAndroid")

        // Initialize embedded Go backend early so saved profile loads immediately
        bgExecutor.execute {
            try {
                val dataDir = filesDir.resolve("tailscale").absolutePath
                val host = Build.MODEL.replace(Regex("[^a-zA-Z0-9-]"), "-").lowercase().ifBlank { "syremote-android" }
                Syremotets.updateInterfaces(NetworkMonitor.buildInterfacesJson())
                Syremotets.init(dataDir, host, SyRemoteVpnService.activeInstance)
            } catch (e: Exception) {
                Log.e(TAG, "Early Go init error", e)
            } finally {
                initialProfile.countDown()
            }
        }

        webView.loadUrl("file:///android_asset/www/index.html")
    }

    private val refreshNetwork: () -> Unit = {
        runOnUiThread {
            if (!isDestroyed && ::webView.isInitialized) {
                webView.evaluateJavascript("window.__syremoteRefresh?.()", null)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        SyRemoteVpnService.statusListener = refreshNetwork
        refreshNetwork()
    }

    override fun onPause() {
        if (SyRemoteVpnService.statusListener === refreshNetwork) {
            SyRemoteVpnService.statusListener = null
        }
        super.onPause()
    }

    override fun onDestroy() {
        activeVpn = null
        bgExecutor.shutdown()
        pollExecutor.shutdown()
        apiExecutor.shutdown()
        super.onDestroy()
    }

    private fun requestVpn(id: String, enroll: Boolean, consentOnly: Boolean = false, work: () -> Unit) = runOnUiThread {
        if (isDestroyed) return@runOnUiThread
        if (awaitingPermission || activeVpn != null) {
            resolveJsPromise(id, false, "请先完成当前 VPN 操作")
            return@runOnUiThread
        }
        val request = VpnRequest(id, enroll, consentOnly, work)
        activeVpn = request
        try {
            val intent = VpnService.prepare(this)
            if (intent == null) {
                startAuthorized(request)
            } else {
                awaitingPermission = true
                vpnConsentLauncher.launch(intent)
            }
        } catch (e: Exception) {
            awaitingPermission = false
            finishVpn(request, "无法请求 VPN 权限")
        }
    }

    private fun finishVpn(request: VpnRequest, error: String? = null) = runOnUiThread {
        if (activeVpn !== request) return@runOnUiThread
        activeVpn = null
        resolveJsPromise(request.id, error == null, error ?: "true")
    }

    private fun startAuthorized(request: VpnRequest) {
        if (activeVpn !== request || isDestroyed) return
        if (request.consentOnly) {
            finishVpn(request)
            return
        }
        try {
            startVpnService()
            bgExecutor.execute {
                try {
                    if (activeVpn !== request) return@execute
                    if (!SyRemoteVpnService.awaitEngineBound(15000L)) {
                        finishVpn(request, "VPN 服务初始化失败或超时，请重新接入")
                        return@execute
                    }
                    if (activeVpn !== request) return@execute
                    request.run()
                    if (activeVpn !== request) return@execute
                    Syremotets.notifyVPNGranted()
                    runOnUiThread {
                        if (activeVpn === request) {
                            finishVpn(request)
                            offerNotifications()
                        }
                    }
                } catch (e: Exception) {
                    finishVpn(request, if (request.enroll) "接入网络失败" else "连接失败")
                }
            }
        } catch (e: Exception) {
            finishVpn(request, "无法启动 VPN 服务")
        }
    }

    private fun startVpnService() {
        SyRemoteVpnService.resetBindLatchIfNotActive()
        val intent = Intent(this, SyRemoteVpnService::class.java).apply {
            action = SyRemoteVpnService.ACTION_START
        }
        ContextCompat.startForegroundService(this, intent)
    }

    private fun resolveJsPromise(requestId: String, ok: Boolean, rawJsonOrError: String) {
        val safeId = JSONObject.quote(requestId)
        val payloadLiteral = if (ok) rawJsonOrError else JSONObject.quote(rawJsonOrError)
        val js = "window.__syremoteNativeResolve && window.__syremoteNativeResolve($safeId, $ok, $payloadLiteral);"
        runOnUiThread {
            if (!isDestroyed) {
                webView.evaluateJavascript(js, null)
            }
        }
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun requestDevicesAsync(requestId: String) {
            pollExecutor.execute {
                try {
                    Syremotets.updateInterfaces(NetworkMonitor.buildInterfacesJson())
                    initialProfile.await(5, java.util.concurrent.TimeUnit.SECONDS)
                    val json = Syremotets.getDevicesJSON()
                    resolveJsPromise(requestId, true, json)
                } catch (e: Exception) {
                    resolveJsPromise(requestId, false, e.message ?: "status error")
                }
            }
        }

        @JavascriptInterface
        fun getDevicesJSON(): String {
            return try {
                Syremotets.updateInterfaces(NetworkMonitor.buildInterfacesJson())
                Syremotets.getDevicesJSON()
            } catch (e: Exception) {
                """{"ok":false,"devices":[],"error":"${e.message?.replace("\"", "'") ?: "error"}"}"""
            }
        }

        @JavascriptInterface
        fun accountApiAsync(
            requestId: String,
            method: String,
            serverUrl: String,
            apiPath: String,
            token: String,
            bodyJson: String
        ) {
            apiExecutor.execute {
                try {
                    val json = Syremotets.accountAPIRequest(method, serverUrl, apiPath, token, bodyJson)
                    resolveJsPromise(requestId, true, json)
                } catch (e: Exception) {
                    resolveJsPromise(requestId, false, e.message ?: "account api error")
                }
            }
        }

        @JavascriptInterface
        fun waitAssistTargetAsync(
            requestId: String,
            targetNodeId: String,
            targetDnsName: String,
            fallbackUrl: String
        ) {
            apiExecutor.execute {
                try {
                    val json = Syremotets.waitAndProbeAssistTarget(targetNodeId, targetDnsName, fallbackUrl, 10)
                    resolveJsPromise(requestId, true, json)
                } catch (e: Exception) {
                    resolveJsPromise(requestId, false, e.message ?: "assist probe error")
                }
            }
        }

        @JavascriptInterface
        fun parseEnrollJSON(raw: String): String {
            return try {
                Syremotets.parseEnrollJSON(raw)
            } catch (_: Exception) {
                "{}"
            }
        }

        @JavascriptInterface
        fun cancelPendingEnroll() = runOnUiThread {
            activeVpn?.takeIf { it.enroll }?.let { finishVpn(it, "已取消接入") }
        }

        @JavascriptInterface
        fun cancelVpnOp(id: String) = runOnUiThread {
            activeVpn?.takeIf { it.id == id }?.let { finishVpn(it, "操作已取消") }
        }

        @JavascriptInterface
        fun prepareVpnWithOp(id: String) {
            // Consent before obtaining a short-lived enrollment key. Recheck on use.
            requestVpn(id, true, consentOnly = true) {}
        }

        @JavascriptInterface
        fun enrollWithOp(id: String, loginServer: String, authKey: String, hostname: String) {
            requestVpn(id, true) {
                Syremotets.updateInterfaces(NetworkMonitor.buildInterfacesJson())
                Syremotets.enroll(loginServer, authKey, hostname)
            }
        }

        @JavascriptInterface
        fun connectWithOp(id: String) {
            requestVpn(id, false) { Syremotets.connect() }
        }

        @JavascriptInterface
        fun disconnect() {
            runOnUiThread { activeVpn?.let { finishVpn(it, "已取消连接") } }
            bgExecutor.execute {
                try {
                    Syremotets.disconnect()
                    val stopIntent = Intent(this@MainActivity, SyRemoteVpnService::class.java).apply {
                        action = SyRemoteVpnService.ACTION_STOP
                    }
                    startService(stopIntent)
                } catch (e: Exception) {
                    Log.e(TAG, "Disconnect failed", e)
                }
            }
        }

        @JavascriptInterface
        fun logout() {
            bgExecutor.execute {
                try {
                    Syremotets.logout()
                    val stopIntent = Intent(this@MainActivity, SyRemoteVpnService::class.java).apply {
                        action = SyRemoteVpnService.ACTION_STOP
                    }
                    startService(stopIntent)
                } catch (e: Exception) {
                    Log.e(TAG, "Logout failed", e)
                }
            }
        }

        @JavascriptInterface
        fun setExitNodeAsync(requestId: String, nodeId: String, publicKey: String, allowLan: Boolean) {
            bgExecutor.execute {
                try {
                    Syremotets.setExitNode(nodeId, publicKey, allowLan)
                    resolveJsPromise(requestId, true, "true")
                } catch (e: Exception) {
                    Log.e(TAG, "SetExitNode failed", e)
                    resolveJsPromise(requestId, false, e.message ?: "切换出口节点失败")
                }
            }
        }

        @JavascriptInterface
        fun readClipboard(): String {
            var text = ""
            val latch = java.util.concurrent.CountDownLatch(1)
            runOnUiThread {
                try {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    text = cm.primaryClip?.getItemAt(0)?.coerceToText(this@MainActivity)?.toString() ?: ""
                } catch (_: Exception) {
                } finally {
                    latch.countDown()
                }
            }
            latch.await()
            return text
        }

        @JavascriptInterface
        fun openRemoteViewer(url: String, title: String) {
            if (!Syremotets.validateViewerURL(url)) {
                Log.w(TAG, "Blocked invalid remote viewer URL: $url")
                return
            }
            runOnUiThread {
                val intent = Intent(this@MainActivity, RemoteViewerActivity::class.java).apply {
                    putExtra(RemoteViewerActivity.EXTRA_URL, url)
                    putExtra(RemoteViewerActivity.EXTRA_TITLE, title)
                }
                startActivity(intent)
            }
        }

        @JavascriptInterface
        fun checkUpdateAsync(requestId: String) {
            apiExecutor.execute {
                try {
                    val result = fetchLatestReleaseForAndroid()
                    resolveJsPromise(requestId, true, result.toString())
                } catch (e: Exception) {
                    resolveJsPromise(requestId, false, e.message ?: "检查更新失败")
                }
            }
        }

        @JavascriptInterface
        fun installUpdateAsync(
            requestId: String,
            downloadUrl: String,
            checksumsUrl: String,
            assetName: String
        ) {
            apiExecutor.execute {
                try {
                    val statusMsg = downloadVerifyAndInstallApk(downloadUrl, checksumsUrl, assetName)
                    val out = JSONObject().put("started", true).put("message", statusMsg)
                    resolveJsPromise(requestId, true, out.toString())
                } catch (e: Exception) {
                    resolveJsPromise(requestId, false, e.message ?: "更新失败")
                }
            }
        }
    }

    private fun isAllowedReleaseUrl(raw: String): Boolean {
        return try {
            val uri = android.net.Uri.parse(raw.trim())
            uri.scheme.equals("https", ignoreCase = true) &&
                uri.host.equals("github.com", ignoreCase = true) &&
                (uri.path ?: "").startsWith("/xiaoguan521/syremote/releases/")
        } catch (_: Exception) {
            false
        }
    }

    private fun isNewerSemver(current: String, latest: String): Boolean {
        val parse = { v: String ->
            v.trim().trimStart('v', 'V').split('-')[0].split('.').map { it.toIntOrNull() ?: 0 }
        }
        val a = parse(current)
        val b = parse(latest)
        for (i in 0 until maxOf(a.size, b.size, 3)) {
            val x = a.getOrElse(i) { 0 }
            val y = b.getOrElse(i) { 0 }
            if (y != x) return y > x
        }
        return false
    }

    private fun httpGetText(urlStr: String, timeoutMs: Int = 15000): String {
        val conn = (java.net.URL(urlStr).openConnection() as java.net.HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "SyRemote-Android/${packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"}")
            setRequestProperty("Accept", "application/vnd.github+json")
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) {
                throw IllegalStateException("HTTP $code")
            }
            return conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        } finally {
            conn.disconnect()
        }
    }

    private fun fetchLatestReleaseForAndroid(): JSONObject {
        val body = httpGetText("https://api.github.com/repos/xiaoguan521/syremote/releases/latest")
        val release = JSONObject(body)
        val currentVersion = packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"
        val latestVersion = release.optString("tag_name").trim().trimStart('v', 'V')
        val releaseUrl = release.optString("html_url")
        val assets = release.optJSONArray("assets")

        var apkName = ""
        var apkUrl = ""
        var sumsUrl = ""
        var fallbackSumsUrl = ""

        if (assets != null) {
            for (i in 0 until assets.length()) {
                val a = assets.getJSONObject(i)
                val name = a.optString("name")
                val lower = name.lowercase()
                val url = a.optString("browser_download_url")
                if (lower.endsWith("-android.apk") || (apkUrl.isEmpty() && lower.endsWith(".apk"))) {
                    apkName = name
                    apkUrl = url
                } else if (lower == "sha256sums-android.txt") {
                    sumsUrl = url
                } else if (lower == "sha256sums.txt") {
                    fallbackSumsUrl = url
                }
            }
        }
        if (sumsUrl.isEmpty()) sumsUrl = fallbackSumsUrl

        return JSONObject()
            .put("currentVersion", currentVersion)
            .put("latestVersion", latestVersion)
            .put("updateAvailable", isNewerSemver(currentVersion, latestVersion))
            .put("releaseUrl", releaseUrl)
            .put("assetName", apkName)
            .put("downloadUrl", apkUrl)
            .put("checksumsUrl", sumsUrl)
            .put("mode", if (apkUrl.isNotEmpty() && sumsUrl.isNotEmpty()) "android-apk" else "browser")
    }

    private fun downloadVerifyAndInstallApk(
        downloadUrl: String,
        checksumsUrl: String,
        assetName: String
    ): String {
        require(isAllowedReleaseUrl(downloadUrl) && isAllowedReleaseUrl(checksumsUrl)) {
            "更新下载地址校验失败"
        }
        val cleanName = java.io.File(assetName).name
        require(cleanName.endsWith(".apk", ignoreCase = true)) { "安装包文件名无效" }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
            runOnUiThread {
                val intent = Intent(
                    android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    android.net.Uri.parse("package:$packageName")
                )
                startActivity(intent)
            }
            return "请先允许 SyRemote 安装未知应用，然后再次点击「下载并更新」"
        }

        val sumsText = httpGetText(checksumsUrl)
        var expectedHash = ""
        for (line in sumsText.lineSequence()) {
            val parts = line.trim().split(Regex("\\s+"))
            if (parts.size >= 2 && parts[1].trimStart('*') == cleanName && parts[0].length == 64) {
                expectedHash = parts[0].lowercase()
                break
            }
        }
        require(expectedHash.isNotEmpty()) { "未找到 $cleanName 的 SHA-256 校验值" }

        val updatesDir = java.io.File(cacheDir, "updates").apply { mkdirs() }
        val apkFile = java.io.File(updatesDir, "pending-$cleanName")
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        val conn = (java.net.URL(downloadUrl).openConnection() as java.net.HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 20000
            readTimeout = 180000
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "SyRemote-Android/${packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"}")
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw IllegalStateException("下载安装包失败 (HTTP $code)")
            conn.inputStream.use { input ->
                apkFile.outputStream().use { output ->
                    val buf = ByteArray(16 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        digest.update(buf, 0, n)
                        output.write(buf, 0, n)
                    }
                }
            }
        } finally {
            conn.disconnect()
        }

        val actualHash = digest.digest().joinToString("") { "%02x".format(it) }
        if (actualHash != expectedHash) {
            apkFile.delete()
            throw IllegalStateException("安装包 SHA-256 校验失败，已自动取消安装")
        }

        val apkUri = androidx.core.content.FileProvider.getUriForFile(
            this,
            "$packageName.fileprovider",
            apkFile
        )
        runOnUiThread {
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(apkUri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(installIntent)
        }
        return "校验通过，正在调起系统安装器"
    }
}
