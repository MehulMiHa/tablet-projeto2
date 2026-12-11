package com.example.tabletprojeto2

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.sqrt

/** Mouth opening sampled from PCM amplitude at the player's current timestamp. */
internal class SpeechEnvelope private constructor(private val levels: FloatArray) {
    fun levelAt(positionMs: Int): Double =
        (levels.getOrNull(positionMs / WINDOW_MS) ?: 0f).toDouble()

    companion object {
        private const val WINDOW_MS = 30

        fun fromWav(audio: ByteArray): SpeechEnvelope {
            val empty = SpeechEnvelope(FloatArray(0))
            if (audio.size < 44 || !audio.copyOfRange(0, 4).contentEquals("RIFF".toByteArray()) ||
                !audio.copyOfRange(8, 12).contentEquals("WAVE".toByteArray())) return empty
            val bytes = ByteBuffer.wrap(audio).order(ByteOrder.LITTLE_ENDIAN)
            var cursor = 12
            var frameSize = 0
            var rate = 0
            while (cursor <= audio.size - 8) {
                val name = String(audio, cursor, 4, Charsets.US_ASCII)
                val size = bytes.getInt(cursor + 4)
                val start = cursor + 8
                if (size < 0 || size > audio.size - start) return empty
                if (name == "fmt " && size >= 16) {
                    val channels = bytes.getShort(start + 2).toInt()
                    rate = bytes.getInt(start + 4)
                    if (bytes.getShort(start).toInt() != 1 || channels !in 1..2 ||
                        rate !in 8000..192000 || bytes.getShort(start + 14).toInt() != 16) return empty
                    frameSize = channels * 2
                }
                if (name == "data" && frameSize > 0) {
                    val samplesPerWindow = rate * WINDOW_MS / 1000 * (frameSize / 2)
                    val sampleCount = size / 2
                    val levels = FloatArray((sampleCount + samplesPerWindow - 1) / samplesPerWindow) { window ->
                        val first = window * samplesPerWindow
                        val end = minOf(first + samplesPerWindow, sampleCount)
                        var energy = 0.0
                        for (sample in first until end) {
                            val value = bytes.getShort(start + sample * 2).toDouble()
                            energy += value * value
                        }
                        val rms = sqrt(energy / (end - first))
                        if (rms < 120) 0f else (sqrt((rms - 120) / 6500).coerceIn(0.0, 1.0)).toFloat()
                    }
                    return SpeechEnvelope(levels)
                }
                cursor = start + size + (size and 1)
            }
            return empty
        }
    }
}
