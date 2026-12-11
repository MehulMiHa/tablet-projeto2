package com.example.tabletprojeto2

import java.net.URI

internal fun isEddyOrbitalStream(value: String): Boolean = runCatching {
    val uri = URI(value)
    uri.scheme == "https" && uri.host == "ec2.yesstreaming.net" && uri.port == 3025 &&
        uri.rawPath == "/stream" && uri.rawQuery == null && uri.rawFragment == null && uri.rawUserInfo == null
}.getOrDefault(false)

private val antena1Path = Regex("/liveradio/antena180a/(?:playlist\\.m3u8|chunklist\\.m3u8|media_[0-9]+\\.aac)")

internal fun isEddyAntena1Stream(value: String): Boolean = runCatching {
    val uri = URI(value)
    uri.scheme == "https" && uri.host == "streaming-live.rtp.pt" && uri.port in listOf(-1, 443) &&
        antena1Path.matches(uri.rawPath.orEmpty()) && uri.rawQuery == null && uri.rawFragment == null && uri.rawUserInfo == null
}.getOrDefault(false)
