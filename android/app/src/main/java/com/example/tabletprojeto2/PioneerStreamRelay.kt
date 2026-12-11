package com.example.tabletprojeto2

import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import javax.net.ssl.HttpsURLConnection

internal val pioneerAddress: String
    get() = BuildConfig.PIONEER_ADDRESS.ifBlank { error("Pioneer por configurar.") }

internal class PioneerStreamRelay(private val source: String, private val title: String) : AutoCloseable {
    private val receiver = InetAddress.getByName(pioneerAddress)
    private val localAddress = DatagramSocket().use {
        it.connect(receiver, 8080)
        it.localAddress
    }
    private val listener = ServerSocket().apply { bind(InetSocketAddress(localAddress, 0), 4) }
    private val path = "/${UUID.randomUUID()}.mp3"
    private val clients = ConcurrentHashMap.newKeySet<Socket>()
    val url = "http://${localAddress.hostAddress}:${listener.localPort}$path"

    init {
        Thread({
            while (!listener.isClosed) {
                val client = runCatching { listener.accept() }.getOrNull() ?: break
                if (client.inetAddress != receiver || clients.size >= 3) {
                    client.close()
                    continue
                }
                clients.add(client)
                if (listener.isClosed) {
                    client.close()
                    break
                }
                Thread({
                    try { client.use(::serve) }
                    catch (_: java.io.IOException) { }
                    finally { clients.remove(client) }
                }, "Pioneer radio stream").start()
            }
        }, "Pioneer radio listener").start()
    }

    private fun serve(client: Socket) {
        client.soTimeout = 3500
        val input = client.getInputStream().bufferedReader(Charsets.US_ASCII)
        val request = input.readLine()?.split(' ') ?: return
        if (request.size != 3 || request[0] !in listOf("GET", "HEAD") || request[1] != path) return
        var metadataRequested = false
        for (index in 0 until 32) {
            val line = input.readLine() ?: return
            if (line.isEmpty()) break
            if (line.equals("Icy-MetaData: 1", ignoreCase = true)) metadataRequested = true
            if (index == 31) return
        }
        val output = client.getOutputStream().buffered()
        val headers = "HTTP/1.0 200 OK\r\nContent-Type: audio/mpeg\r\nConnection: close\r\n" +
            "contentFeatures.dlna.org: DLNA.ORG_PN=MP3;DLNA.ORG_OP=00;DLNA.ORG_CI=0\r\n" +
            "icy-name: $title\r\n" + (if (metadataRequested) "icy-metaint: 16000\r\n" else "") + "\r\n"
        if (request[0] == "HEAD") {
            output.write(headers.toByteArray(Charsets.US_ASCII))
            output.flush()
            return
        }
        val upstream = URL(source).openConnection() as HttpsURLConnection
        try {
            upstream.connectTimeout = 4000
            upstream.readTimeout = 5000
            upstream.instanceFollowRedirects = false
            upstream.setRequestProperty("Icy-MetaData", "0")
            upstream.inputStream.use { stream ->
                output.write(headers.toByteArray(Charsets.US_ASCII))
                output.flush()
                val buffer = ByteArray(4096)
                val titleBytes = "StreamTitle='$title';".toByteArray(Charsets.ISO_8859_1)
                val blocks = (titleBytes.size + 15) / 16
                val metadata = titleBytes.copyOf(blocks * 16)
                var remaining = 16000
                while (!client.isClosed) {
                    val count = stream.read(buffer, 0, if (metadataRequested) minOf(buffer.size, remaining) else buffer.size)
                    if (count < 0) break
                    output.write(buffer, 0, count)
                    if (metadataRequested) {
                        remaining -= count
                        if (remaining == 0) {
                            output.write(blocks)
                            output.write(metadata)
                            remaining = 16000
                        }
                    }
                    output.flush()
                }
            }
        } finally {
            upstream.disconnect()
        }
    }

    override fun close() {
        runCatching { listener.close() }
        clients.forEach { runCatching { it.close() } }
    }
}
