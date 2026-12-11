package com.example.tabletprojeto2

import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SpeechEnvelopeTest {
    @Test fun mouthFollowsTheAudioAndClosesDuringSilence() {
        val samplesPerWindow = 480
        val samples = samplesPerWindow * 3
        val wav = ByteBuffer.allocate(44 + samples * 2).order(ByteOrder.LITTLE_ENDIAN)
        wav.put("RIFF".toByteArray()).putInt(wav.capacity() - 8).put("WAVEfmt ".toByteArray())
        wav.putInt(16).putShort(1).putShort(1).putInt(16000).putInt(32000).putShort(2).putShort(16)
        wav.put("data".toByteArray()).putInt(samples * 2)
        repeat(samples) { wav.putShort(if (it in samplesPerWindow until samplesPerWindow * 2) 4000 else 0) }

        val envelope = SpeechEnvelope.fromWav(wav.array())
        assertEquals(0.0, envelope.levelAt(15), 0.0)
        assertTrue(envelope.levelAt(45) > 0.5)
        assertEquals(0.0, envelope.levelAt(75), 0.0)
        assertEquals(0.0, envelope.levelAt(100), 0.0)
    }
}
