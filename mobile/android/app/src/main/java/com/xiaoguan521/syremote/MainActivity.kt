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
import syremotets.Syremotets

class MainActivity : AppCompatActivity() {

    companion object {
        private const val TAG = "SyRemoteMain"
    }

    private lateinit var webView: WebView
    private var pendingAfterVpnPermission: (() -> Unit)? = null

    private val vpnConsentLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            if (result.resultCode == Activity.RESULT_OK) {
                startVpnService()
                val action = pendingAfterVpnPermission
                pendingAfterVpnPermission = null
                action?.invoke()
            } else {
                pendingAfterVpnPermission = null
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

        // Initialize embedded Go backend early so status & saved profile load immediately
        Thread {
            try {
                val dataDir = filesDir.resolve("tailscale").absolutePath
                val host = Build.MODEL.replace(Regex("[^a-zA-Z0-9-]"), "-").lowercase().ifBlank { "syremote-android" }
                Syremotets.updateInterfaces(NetworkMonitor.buildInterfacesJson())
                Syremotets.init(dataDir, host, SyRemoteVpnService.activeInstance)
            } catch (e: Exception) {
                Log.e(TAG, "Early Go init error", e)
            }
        }.start()

        webView.loadUrl("file:///android_asset/www/index.html")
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
        val intent = Intent(this, SyRemoteVpnService::class.java).apply {
            action = SyRemoteVpnService.ACTION_START
        }
        ContextCompat.startForegroundService(this, intent)
    }

    inner class AndroidBridge {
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
        fun parseEnrollJSON(raw: String): String {
            return try {
                Syremotets.parseEnrollJSON(raw)
            } catch (_: Exception) {
                "{}"
            }
        }

        @JavascriptInterface
        fun enroll(loginServer: String, authKey: String, hostname: String) {
            runOnUiThread {
                ensureVpnPermissionAndRun {
                    Thread {
                        try {
                            Syremotets.updateInterfaces(NetworkMonitor.buildInterfacesJson())
                            Syremotets.enroll(loginServer, authKey, hostname)
                            Syremotets.notifyVPNGranted()
                            runOnUiThread {
                                webView.evaluateJavascript("window.__syremoteRefresh && window.__syremoteRefresh()", null)
                            }
                        } catch (e: Exception) {
                            Log.e(TAG, "Enroll failed", e)
                        }
                    }.start()
                }
            }
        }

        @JavascriptInterface
        fun connect() {
            runOnUiThread {
                ensureVpnPermissionAndRun {
                    Thread {
                        try {
                            Syremotets.connect()
                            Syremotets.notifyVPNGranted()
                            runOnUiThread {
                                webView.evaluateJavascript("window.__syremoteRefresh && window.__syremoteRefresh()", null)
                            }
                        } catch (e: Exception) {
                            Log.e(TAG, "Connect failed", e)
                        }
                    }.start()
                }
            }
        }

        @JavascriptInterface
        fun disconnect() {
            Thread {
                try {
                    Syremotets.disconnect()
                    val stopIntent = Intent(this@MainActivity, SyRemoteVpnService::class.java).apply {
                        action = SyRemoteVpnService.ACTION_STOP
                    }
                    startService(stopIntent)
                } catch (e: Exception) {
                    Log.e(TAG, "Disconnect failed", e)
                }
            }.start()
        }

        @JavascriptInterface
        fun logout() {
            Thread {
                try {
                    Syremotets.logout()
                    val stopIntent = Intent(this@MainActivity, SyRemoteVpnService::class.java).apply {
                        action = SyRemoteVpnService.ACTION_STOP
                    }
                    startService(stopIntent)
                } catch (e: Exception) {
                    Log.e(TAG, "Logout failed", e)
                }
            }.start()
        }

        @JavascriptInterface
        fun setExitNode(target: String) {
            Thread {
                try {
                    Syremotets.setExitNode(target)
                } catch (e: Exception) {
                    Log.e(TAG, "SetExitNode failed", e)
                }
            }.start()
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
