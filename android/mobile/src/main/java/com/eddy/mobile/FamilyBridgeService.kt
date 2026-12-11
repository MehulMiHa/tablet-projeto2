package com.eddy.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.net.Uri
import android.os.IBinder
import android.util.Base64
import java.io.BufferedInputStream
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Semaphore

/** Makes only the authenticated family SFTP service available on this phone. */
class FamilyBridgeService : Service() {
    companion object {
        const val PORT = 18022
        @Volatile var running = false
            private set
    }

    private val worker = Executors.newCachedThreadPool()
    private val slots = Semaphore(4)
    private val sockets = ConcurrentHashMap.newKeySet<Socket>()
    private var listener: ServerSocket? = null
    @Volatile private var tunnelId = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "stop") {
            stopSelf()
            return START_NOT_STICKY
        }
        tunnelId = intent?.getLongExtra("tunnelId", 0) ?: 0
        val channel = "eddy-family-bridge"
        val notification = if (android.os.Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager::class.java)
                .createNotificationChannel(NotificationChannel(channel, "Ficheiros Eddy", NotificationManager.IMPORTANCE_LOW))
            Notification.Builder(this, channel)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        val stop = PendingIntent.getService(this, 1, Intent(this, javaClass).setAction("stop"), PendingIntent.FLAG_IMMUTABLE)
        startForeground(8022, notification
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle("Ficheiros Eddy disponíveis")
            .setContentText("Os Meus Ficheiros pode ligar à Eddy")
            .addAction(Notification.Action.Builder(null, "Desligar", stop).build())
            .setOngoing(true).build())
        if (listener == null) {
            val bound = try {
                ServerSocket(PORT, 8, InetAddress.getByName("127.0.0.1"))
            } catch (_: IOException) {
                stopSelf()
                return START_NOT_STICKY
            }
            listener = bound
            running = true
            worker.execute {
                try {
                    while (!bound.isClosed) {
                        val local = bound.accept()
                        if (!slots.tryAcquire()) { local.close(); continue }
                        sockets.add(local)
                        worker.execute {
                            try { bridge(local) } catch (_: IOException) { }
                            finally { sockets.remove(local); local.close(); slots.release() }
                        }
                    }
                } catch (_: IOException) { }
            }
        }
        return START_NOT_STICKY
    }

    private fun bridge(local: Socket) {
        val access = HomeAccess.read(this) ?: return
        val tunnel = EmbeddedTunnel.snapshot(tunnelId)
        if (!EmbeddedTunnel.available(tunnel)) return
        val port = Uri.parse(tunnel.origin).port
        if (port !in 1..65535) return
        val remote = Socket()
        sockets.add(remote)
        try {
            remote.connect(java.net.InetSocketAddress("127.0.0.1", port), 5000)
            remote.soTimeout = 15000
            val credentials = "${access.user}:${access.password}"
            val auth = Base64.encodeToString(credentials.toByteArray(), Base64.NO_WRAP)
            val output = remote.getOutputStream()
            output.write(("GET /api/family/sftp-bridge HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n" +
                "Connection: Upgrade\r\nUpgrade: eddy-sftp\r\nAuthorization: Basic $auth\r\n" +
                "X-Eddy-Tunnel-Key: ${tunnel.token}\r\n\r\n").toByteArray(Charsets.US_ASCII))
            val input = BufferedInputStream(remote.getInputStream())
            val headers = StringBuilder()
            while (!headers.endsWith("\r\n\r\n")) {
                val byte = input.read()
                if (byte < 0 || headers.length >= 8192) return
                headers.append(byte.toChar())
            }
            if (!headers.startsWith("HTTP/1.1 101 ")) return
            remote.soTimeout = 0
            worker.execute {
                try { local.getInputStream().copyTo(output) } catch (_: IOException) { }
                finally { remote.close() }
            }
            input.copyTo(local.getOutputStream())
        } finally { sockets.remove(remote); remote.close() }
    }

    override fun onDestroy() {
        running = false
        listener?.close()
        sockets.forEach { it.close() }
        worker.shutdownNow()
        if (!EddyPresenceService.running) EmbeddedTunnel.stop(tunnelId)
        super.onDestroy()
    }
}
