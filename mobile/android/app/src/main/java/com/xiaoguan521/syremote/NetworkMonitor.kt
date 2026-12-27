package com.xiaoguan521.syremote

import org.json.JSONArray
import org.json.JSONObject
import java.net.NetworkInterface

/**
 * Enumerates Android network interfaces in Java/Kotlin and serializes them to JSON
 * so Go's netmon.RegisterInterfaceGetter works cleanly on Android 11+ (where raw
 * netlink interface enumeration fails with permission denied).
 */
object NetworkMonitor {
    fun buildInterfacesJson(): String {
        val arr = JSONArray()
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return "[]"
            while (ifaces.hasMoreElements()) {
                val nif = ifaces.nextElement()
                val obj = JSONObject()
                obj.put("name", nif.name ?: "")
                obj.put("index", nif.index)
                obj.put("mtu", nif.mtu)
                obj.put("up", nif.isUp)
                obj.put("loopback", nif.isLoopback)
                obj.put("multicast", nif.supportsMulticast())
                obj.put("pointToPoint", nif.isPointToPoint)
                obj.put("broadcast", !nif.isLoopback && !nif.isPointToPoint)

                val addrs = JSONArray()
                for (ia in nif.interfaceAddresses) {
                    val addr = ia.address ?: continue
                    val hostAddr = addr.hostAddress?.substringBefore('%') ?: continue
                    addrs.put("$hostAddr/${ia.networkPrefixLength}")
                }
                obj.put("addrs", addrs)
                arr.put(obj)
            }
        } catch (_: Exception) {
            // Best-effort snapshot
        }
        return arr.toString()
    }
}
