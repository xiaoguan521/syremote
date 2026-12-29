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
    private class VpnRequest(val id: String, val enroll: Boolean, val run: () -> Unit)
    @Volatile private var activeVpn: VpnRequest? = null
    // Keep the launcher reserved even if its request was cancelled. Its late
    // result must never be delivered to a new request.
    private var awaitingPermission = false
    private val bgExecutor = Executors.newSingleThreadExecutor()
    private val pollExecutor = Executors.newSingleThreadExecutor()
    private val apiExecutor = Executors.newCachedThreadPool()

    private val vpnConsentLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            awaitingPermission = false
            val request = activeVpn ?: return@registerForActivityResult
            if (result.resultCode == Activity.RESULT_OK) {
                startAuthorized(request)
            } else {
                finishVpn(request, "未获得 VPN 权限")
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
            }
        }

        webView.loadUrl("file:///android_asset/www/index.html")
    }

    override fun onDestroy() {
        activeVpn = null
        bgExecutor.shutdown()
        pollExecutor.shutdown()
        apiExecutor.shutdown()
        super.onDestroy()
    }

    private fun requestVpn(id: String, enroll: Boolean, work: () -> Unit) = runOnUiThread {
        if (isDestroyed) return@runOnUiThread
        if (awaitingPermission || activeVpn != null) {
            resolveJsPromise(id, false, "请先完成当前 VPN 操作")
            return@runOnUiThread
        }
        val request = VpnRequest(id, enroll, work)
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
        try {
            startVpnService()
            bgExecutor.execute {
                try {
                    if (activeVpn !== request) return@execute
                    check(SyRemoteVpnService.awaitEngineBound(5000L))
                    if (activeVpn !== request) return@execute
                    request.run()
                    if (activeVpn !== request) return@execute
                    Syremotets.notifyVPNGranted()
                    finishVpn(request)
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
        val safeId = requestId.replace("'", "")
        val payloadLiteral = if (ok) rawJsonOrError else JSONObject.quote(rawJsonOrError)
        val js = "window.__syremoteNativeResolve && window.__syremoteNativeResolve('$safeId', $ok, $payloadLiteral);"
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
        fun setExitNode(target: String) {
            bgExecutor.execute {
                try {
                    Syremotets.setExitNode(target)
                } catch (e: Exception) {
                    Log.e(TAG, "SetExitNode failed", e)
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
    }
}
