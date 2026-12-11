package com.example.tabletprojeto2

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** Uploads one captured turn while keeping the original WAV available for recovery. */
internal class LiveVoiceUpload(executor: Executor, sessionId: String) {
    private val frames = LinkedBlockingQueue<ByteArray>(800)
    private val end = ByteArray(0)
    private val result = CompletableFuture<JSONObject?>()
    @Volatile private var connection: HttpURLConnection? = null

    init {
        executor.execute {
            try {
                if (result.isDone) return@execute
                val request = URL("http://127.0.0.1:3000/api/assistant/live")
                    .openConnection(Proxy.NO_PROXY) as HttpURLConnection
                connection = request
                if (result.isDone) return@execute
                request.requestMethod = "POST"
                request.doOutput = true
                request.connectTimeout = 1500
                request.readTimeout = 6500
                request.instanceFollowRedirects = false
                request.setRequestProperty("Content-Type", "application/octet-stream")
                request.setRequestProperty("X-Eddy-Session", sessionId)
                request.setChunkedStreamingMode(2048)
                request.outputStream.use { target ->
                    while (!result.isDone) {
                        val frame = frames.poll(17, TimeUnit.SECONDS) ?: break
                        if (frame === end) break
                        target.write(frame)
                        target.flush()
                    }
                }
                if (!result.isDone && request.responseCode == 200) {
                    result.complete(request.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) })
                }
            } catch (_: Exception) {
                // A failed live turn falls back to the existing WAV request.
            } finally {
                result.complete(null)
                connection?.disconnect()
            }
        }
    }

    fun offer(pcm: ByteArray) {
        if (!result.isDone && !frames.offer(pcm)) cancel()
    }

    fun finish(): JSONObject? {
        frames.offer(end)
        return runCatching { result.get(6500, TimeUnit.MILLISECONDS) }.getOrNull()
    }

    fun cancel() {
        result.complete(null)
        frames.offer(end)
        connection?.disconnect()
    }
}
