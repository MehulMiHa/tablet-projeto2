package com.eddy.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.IBinder
import android.util.Base64
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URL
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Keeps one small presence lease alive while the Eddy panel is in the background. */
class EddyPresenceService : Service() {
    companion object {
        @Volatile var running = false
            private set
    }

    private val worker = Executors.newSingleThreadScheduledExecutor()
    private val preferences by lazy { getSharedPreferences("eddy-device", MODE_PRIVATE) }
    private var started = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "pause") {
            preferences.edit().putBoolean("presencePaused", true).apply()
            stopSelf()
            return START_NOT_STICKY
        }
        if (started) return START_STICKY
        started = true
        val channel = "eddy-presence"
        val notification = if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(channel, "Ligação Eddy", NotificationManager.IMPORTANCE_LOW)
            )
            Notification.Builder(this, channel)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        val open = PendingIntent.getActivity(this, 18768, Intent(this, MobileActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val pause = PendingIntent.getService(this, 18769, Intent(this, javaClass).setAction("pause"), PendingIntent.FLAG_IMMUTABLE)
        startForeground(18768, notification.setSmallIcon(R.mipmap.eddy_mobile_icon)
            .setContentTitle("Eddy ligada").setContentText("Disponível em segundo plano")
            .setContentIntent(open).setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Pausar", pause).build()).build())
        running = true
        worker.scheduleWithFixedDelay({ runCatching { heartbeat() } }, 0, 40, TimeUnit.SECONDS)
        return START_STICKY
    }

    private fun heartbeat() {
        val access = HomeAccess.read(this) ?: return
        val name = preferences.getString("name", "").orEmpty()
        if (name.isBlank()) return
        val id = preferences.getString("presenceId", null) ?: UUID.randomUUID().toString().replace("-", "").also {
            preferences.edit().putString("presenceId", it).apply()
        }
        val tunnel = EmbeddedTunnel.presenceSnapshot()
        if (tunnel.state in listOf("stopped", "error")) {
            EmbeddedTunnel.start(applicationContext, access.address)
            return
        }
        if (!EmbeddedTunnel.available(tunnel)) return
        val manager = getSystemService(ConnectivityManager::class.java)
        @Suppress("DEPRECATION")
        val wifi = manager.allNetworks.firstOrNull {
            manager.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
        }
        val credentials = Base64.encodeToString(
            "${access.user}:${access.password}".toByteArray(), Base64.NO_WRAP
        )
        val http = URL(tunnel.origin + "/api/phone-presence").openConnection(Proxy.NO_PROXY) as HttpURLConnection
        val result = try {
            http.connectTimeout = 4000
            http.readTimeout = 5000
            http.instanceFollowRedirects = false
            http.requestMethod = "POST"
            http.doOutput = true
            http.setRequestProperty("Content-Type", "application/json")
            http.setRequestProperty("Authorization", "Basic $credentials")
            http.setRequestProperty("X-Eddy-Client", "android")
            http.setRequestProperty("X-Eddy-Tunnel-Key", tunnel.token)
            http.outputStream.use {
                it.write(JSONObject().put("id", id).put("name", name).put("wifi", wifi != null).toString().toByteArray())
            }
            if (http.responseCode != 200) return
            JSONObject(http.inputStream.bufferedReader().use { it.readText() })
        } finally { http.disconnect() }
        val address = result.optString("lanAddress")
        val token = result.optString("token")
        if (wifi == null || !address.matches(Regex("(10|192\\.168|172\\.(1[6-9]|2[0-9]|3[01]))(\\.\\d{1,3}){2,3}")) ||
            result.optInt("port") != 18768 || !token.matches(Regex("[a-f0-9]{32}"))) return
        wifi.socketFactory.createSocket().use { socket ->
            socket.soTimeout = 2500
            socket.connect(InetSocketAddress(address, 18768), 2000)
            socket.getOutputStream().write(
                "GET /presence/$token HTTP/1.1\r\nHost: $address:18768\r\nConnection: close\r\n\r\n".toByteArray()
            )
            socket.getInputStream().read()
        }
    }

    override fun onDestroy() {
        running = false
        worker.shutdownNow()
        super.onDestroy()
    }
}
