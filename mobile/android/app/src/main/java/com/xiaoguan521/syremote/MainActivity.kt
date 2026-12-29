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
    private var pendingAfterVpnPermission: (() -> Unit)? = null
    @Volatile
    private var activeEnrollOpId: String = ""
    private val bgExecutor = Executors.newSingleThreadExecutor()
    private val pollExecutor = Executors.newSingleThreadExecutor()

    private val vpnConsentLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val action = pendingAfterVpnPermission
            pendingAfterVpnPermission = null
            if (result.resultCode == Activity.RESULT_OK) {
                // C08: Do not start VPN service if the initiating operation was already cancelled.
                if (action != null) {
                    startVpnService()
                    action.invoke()
                }
            } else {
                Log.w(TAG, "User declined Android VPN permission")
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
        bgExecutor.shutdown()
        pollExecutor.shutdown()
        super.onDestroy()
    }

    private fun ensureVpnPermissionAndRun(block: () -> Unit) {
        val prep = VpnService.prepare(this)
        if (prep != null) {
            pendingAfterVpnPermission = block
            vpnConsentLauncher.launch(prep)
        } else {
            startVpnService()
            block()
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
            bgExecutor.execute {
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
            bgExecutor.execute {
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
        fun cancelPendingEnroll() {
            activeEnrollOpId = ""
            runOnUiThread {
                pendingAfterVpnPermission = null
            }
        }

        @JavascriptInterface
        fun enrollWithOp(opId: String, loginServer: String, authKey: String, hostname: String) {
            val cleanOp = opId.trim()
            if (cleanOp.isEmpty()) {
                enroll(loginServer, authKey, hostname)
                return
            }
            activeEnrollOpId = cleanOp
            runOnUiThread {
                if (activeEnrollOpId != cleanOp) return@runOnUiThread
                ensureVpnPermissionAndRun {
                    if (activeEnrollOpId != cleanOp) return@ensureVpnPermissionAndRun
                    bgExecutor.execute {
                        try {
                            if (activeEnrollOpId != cleanOp) return@execute
                            SyRemoteVpnService.awaitEngineBound(5000L)
                            if (activeEnrollOpId != cleanOp) return@execute
                            Syremotets.updateInterfaces(NetworkMonitor.buildInterfacesJson())
                            Syremotets.enroll(loginServer, authKey, hostname)
                            Syremotets.notifyVPNGranted()
                            runOnUiThread {
                                webView.evaluateJavascript("window.__syremoteRefresh && window.__syremoteRefresh()", null)
                            }
                        } catch (e: Exception) {
                            Log.e(TAG, "EnrollWithOp failed", e)
                        }
                    }
                }
            }
        }

        @JavascriptInterface
        fun enroll(loginServer: String, authKey: String, hostname: String) {
            runOnUiThread {
                ensureVpnPermissionAndRun {
                    bgExecutor.execute {
                        try {
                            // Wait for SyRemoteVpnService to bind PlatformCallback before enrolling
                            SyRemoteVpnService.awaitEngineBound(5000L)
                            Syremotets.updateInterfaces(NetworkMonitor.buildInterfacesJson())
                            Syremotets.enroll(loginServer, authKey, hostname)
                            Syremotets.notifyVPNGranted()
                            runOnUiThread {
                                webView.evaluateJavascript("window.__syremoteRefresh && window.__syremoteRefresh()", null)
                            }
                        } catch (e: Exception) {
                            Log.e(TAG, "Enroll failed", e)
                        }
                    }
                }
            }
        }

        @JavascriptInterface
        fun connect() {
            runOnUiThread {
                ensureVpnPermissionAndRun {
                    bgExecutor.execute {
                        try {
                            SyRemoteVpnService.awaitEngineBound(5000L)
                            Syremotets.connect()
                            Syremotets.notifyVPNGranted()
                            runOnUiThread {
                                webView.evaluateJavascript("window.__syremoteRefresh && window.__syremoteRefresh()", null)
                            }
                        } catch (e: Exception) {
                            Log.e(TAG, "Connect failed", e)
                        }
                    }
                }
            }
        }

        @JavascriptInterface
        fun disconnect() {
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
