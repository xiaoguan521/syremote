package com.xiaoguan521.syremote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Log
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import syremotets.PlatformCallback
import syremotets.Syremotets

/**
 * Embedded Tailscale VpnService for SyRemote Android.
 * Owns the system TUN descriptor (for 100.64.0.0/10 + MagicDNS 100.100.100.100) so
 * WebRTC UDP streams in RemoteViewerActivity reach PCs directly at 120fps without
 * requiring the official Tailscale Android app.
 */
class SyRemoteVpnService : VpnService(), PlatformCallback {

    companion object {
        private const val TAG = "SyRemoteVPN"
        private const val CHANNEL_ID = "syremote_vpn_channel"
        private const val NOTIF_ID = 1001
        const val ACTION_START = "com.xiaoguan521.syremote.START_VPN"
        const val ACTION_STOP = "com.xiaoguan521.syremote.STOP_VPN"

        @Volatile
        var activeInstance: SyRemoteVpnService? = null
            private set
    }

    private var activeTunPfd: ParcelFileDescriptor? = null

    override fun onCreate() {
        super.onCreate()
        activeInstance = this
        ensureNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            closeVPN()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        startForeground(NOTIF_ID, buildNotification("SyRemote 组网运行中"))

        Thread {
            try {
                val dataDir = filesDir.resolve("tailscale").absolutePath
                val host = Build.MODEL.replace(Regex("[^a-zA-Z0-9-]"), "-").lowercase().ifBlank { "syremote-android" }
                Syremotets.updateInterfaces(NetworkMonitor.buildInterfacesJson())
                Syremotets.init(dataDir, host, this)
                Syremotets.notifyVPNGranted()
            } catch (e: Exception) {
                Log.e(TAG, "Failed to initialize embedded Tailscale engine", e)
            }
        }.start()

        return START_STICKY
    }

    override fun onRevoke() {
        Log.w(TAG, "VPN permission revoked by system")
        Thread {
            try {
                Syremotets.disconnect()
            } catch (_: Exception) {
            }
        }.start()
        closeVPN()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        super.onRevoke()
    }

    override fun onDestroy() {
        closeVPN()
        if (activeInstance === this) {
            activeInstance = null
        }
        super.onDestroy()
    }

    // --- PlatformCallback implementation (gomobile maps Go int -> Kotlin Long) ---

    override fun protectFD(fd: Long): Boolean {
        return try {
            protect(fd.toInt())
        } catch (e: Exception) {
            Log.w(TAG, "protect($fd) failed: ${e.message}")
            false
        }
    }

    @Throws(Exception::class)
    override fun configureVPN(configJSON: String?): Long {
        if (configJSON.isNullOrBlank()) return -1L

        val json = JSONObject(configJSON)
        val mtu = json.optInt("mtu", 1280).coerceIn(1280, 1500)
        val addresses = json.optJSONArray("addresses")
        val routes = json.optJSONArray("routes")
        val dnsServers = json.optJSONArray("dnsServers")
        val searchDomains = json.optJSONArray("searchDomains")

        val builder = Builder()
            .setSession("SyRemote")
            .setMtu(mtu)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            builder.setMetered(false)
        }

        if (addresses != null) {
            for (i in 0 until addresses.length()) {
                val cidr = addresses.optString(i)
                val parts = cidr.split("/")
                if (parts.size == 2) {
                    val prefix = parts[1].toIntOrNull() ?: continue
                    try {
                        builder.addAddress(parts[0], prefix)
                    } catch (e: Exception) {
                        Log.w(TAG, "skip invalid address $cidr: ${e.message}")
                    }
                }
            }
        }

        var addedRoute = false
        if (routes != null) {
            for (i in 0 until routes.length()) {
                val cidr = routes.optString(i)
                val parts = cidr.split("/")
                if (parts.size == 2) {
                    val prefix = parts[1].toIntOrNull() ?: continue
                    try {
                        builder.addRoute(parts[0], prefix)
                        addedRoute = true
                    } catch (e: Exception) {
                        Log.w(TAG, "skip invalid route $cidr: ${e.message}")
                    }
                }
            }
        }
        if (!addedRoute) {
            // Ensure CGNAT Tailscale subnet is always routed into TUN
            builder.addRoute("100.64.0.0", 10)
        }

        if (dnsServers != null) {
            for (i in 0 until dnsServers.length()) {
                val ns = dnsServers.optString(i)
                if (ns.isNotBlank()) {
                    try {
                        builder.addDnsServer(ns)
                    } catch (e: Exception) {
                        Log.w(TAG, "skip dns $ns: ${e.message}")
                    }
                }
            }
        }

        if (searchDomains != null) {
            for (i in 0 until searchDomains.length()) {
                val domain = searchDomains.optString(i)
                if (domain.isNotBlank()) {
                    builder.addSearchDomain(domain)
                }
            }
        }

        val pfd = builder.establish() ?: throw IllegalStateException("VpnService.Builder.establish() returned null")

        // Close any previous PFD wrapper if still held locally; hand detached FD to Go wireguard-go.
        try {
            activeTunPfd?.close()
        } catch (_: Exception) {
        }
        activeTunPfd = null

        val fd = pfd.detachFd()
        return fd.toLong()
    }

    override fun closeVPN() {
        try {
            activeTunPfd?.close()
        } catch (_: Exception) {
        }
        activeTunPfd = null
    }

    override fun onLog(line: String?) {
        if (!line.isNullOrBlank()) {
            Log.d(TAG, line)
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java)
            val ch = NotificationChannel(
                CHANNEL_ID,
                "SyRemote 组网服务",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "保持 SyRemote 内置 Tailscale VPN 通道运行"
            }
            nm.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(text: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java)
        val pi = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle("SyRemote")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(pi)
            .build()
    }
}
