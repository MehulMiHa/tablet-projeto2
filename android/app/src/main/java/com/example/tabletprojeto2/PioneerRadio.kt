package com.example.tabletprojeto2

import android.util.Log
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import kotlin.math.roundToInt

internal class PioneerRadio {
    private var engaged = false
    private var relay: PioneerStreamRelay? = null

    @Synchronized
    fun play(station: String, volume: Double, cancelled: () -> Boolean): Boolean {
        val title = when (station) {
            "antena1" -> "Antena 1"
            "cidade" -> "Cidade FM"
            "comercial" -> "Rádio Comercial"
            "orbital" -> "Rádio Orbital"
            else -> return false
        }
        try {
            check(!cancelled())
            val power = query("?P", "PWR")
            if (power == "PWR1") {
                engaged = true
                send("PO")
            } else check(power == "PWR0")
            var ready = false
            for (attempt in 0 until 8) {
                check(!cancelled())
                if (runCatching { query("?P", "PWR") }.getOrNull() == "PWR0") {
                    ready = true
                    break
                }
                Thread.sleep(250)
            }
            check(ready)
            if (engaged) runCatching { transport("Stop") }
            engaged = true
            relay?.close()
            relay = null
            val current = readVolume() ?: volume
            if (current > 0) setVolume(0.0)
            val source = when (station) {
                "cidade" -> "https://stream-icy.bauermedia.pt/cidade.mp3"
                "comercial" -> "https://stream-icy.bauermedia.pt/comercial.mp3"
                "orbital" -> "https://ec2.yesstreaming.net:3025/stream"
                else -> "https://radiocast.rtp.pt/antena180a.mp3"
            }
            val url = PioneerStreamRelay(source, title).also { relay = it }.url
            val metadata = "<DIDL-Lite xmlns='urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/' " +
                "xmlns:dc='http://purl.org/dc/elements/1.1/' xmlns:upnp='urn:schemas-upnp-org:metadata-1-0/upnp/'>" +
                "<item id='1' parentID='0' restricted='1'><dc:title>$title</dc:title>" +
                "<upnp:class>object.item.audioItem.audioBroadcast</upnp:class>" +
                "<res protocolInfo='http-get:*:audio/mpeg:*'>$url</res></item></DIDL-Lite>"
            transport("SetAVTransportURI",
                "<CurrentURI>$url</CurrentURI><CurrentURIMetaData>${android.text.TextUtils.htmlEncode(metadata)}</CurrentURIMetaData>")
            transport("Play", "<Speed>1</Speed>")
            repeat(32) {
                check(!cancelled())
                if (transport("GetTransportInfo").contains("<CurrentTransportState>PLAYING</CurrentTransportState>")) return true
                Thread.sleep(300)
            }
            error("The receiver did not start playing")
        } catch (error: Exception) {
            Log.w("EddyPioneer", "Radio playback failed", error)
            stop()
            return false
        }
    }

    @Synchronized
    fun stop(): Boolean {
        relay?.close()
        relay = null
        if (!engaged) return true
        repeat(3) {
            if (runCatching { query("PF", "PWR") == "PWR1" }.getOrDefault(false)) {
                engaged = false
                return true
            }
        }
        return false
    }

    @Synchronized
    fun volume(value: Double) {
        if (engaged) runCatching { setVolume(value) }
    }

    fun readVolume(): Double? = runCatching {
        query("?V", "VOL").removePrefix("VOL").toInt().let { (it - 161) / 2.0 }
    }.getOrNull()

    private fun setVolume(value: Double) {
        val code = (value.coerceIn(-80.0, 0.0) * 2 + 161).roundToInt()
        send("${code.toString().padStart(3, '0')}VL")
    }

    private fun transport(action: String, args: String = ""): String {
        val service = "urn:schemas-upnp-org:service:AVTransport:1"
        val body = ("<?xml version='1.0' encoding='utf-8'?>" +
            "<s:Envelope xmlns:s='http://schemas.xmlsoap.org/soap/envelope/' " +
            "s:encodingStyle='http://schemas.xmlsoap.org/soap/encoding/'><s:Body>" +
            "<u:$action xmlns:u='$service'><InstanceID>0</InstanceID>$args</u:$action></s:Body></s:Envelope>")
            .toByteArray(Charsets.UTF_8)
        val connection = URL("http://$pioneerAddress:8080/AVTransport/ctrl").openConnection() as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 1500
            connection.readTimeout = 1800
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "text/xml; charset=utf-8")
            connection.setRequestProperty("SOAPACTION", "\" $service#$action\"".replace("\" ", "\""))
            connection.setFixedLengthStreamingMode(body.size)
            connection.outputStream.use { it.write(body) }
            return connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        } finally {
            connection.disconnect()
        }
    }

    private fun send(command: String) { exchange(command, null) }

    private fun query(command: String, prefix: String): String = exchange(command, prefix)

    private fun connect(port: Int): Socket {
        val socket = Socket()
        try {
            socket.connect(InetSocketAddress(pioneerAddress, port), 900)
            return socket
        } catch (error: java.io.IOException) {
            socket.close()
            throw error
        }
    }

    private fun exchange(command: String, prefix: String?): String = try {
        connect(8102)
    } catch (_: java.io.IOException) {
        connect(23)
    }.use { socket ->
        socket.soTimeout = 1100
        socket.getOutputStream().write((command + '\r').toByteArray(Charsets.US_ASCII))
        if (prefix == null) return ""
        val reader = socket.getInputStream().bufferedReader(Charsets.US_ASCII)
        repeat(24) {
            val line = reader.readLine() ?: error("No reply to $command")
            if (line.startsWith(prefix)) return line
        }
        error("Unexpected reply to $command")
    }
}
