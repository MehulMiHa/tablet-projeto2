package com.example.tabletprojeto2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Real PCM fixtures only: these tests never instantiate AudioRecord or TTS. */
class VoiceTurnBufferTest {
    private val rate = 16_000
    private val quiet = ShortArray(320)
    private val spoken = ShortArray(320) { if (it % 2 == 0) 600 else -600 }

    @Test fun silenceAndShortNoiseDoNotUploadAnUtterance() {
        val silence = VoiceTurnBuffer(rate)
        silence.reset(1_000)
        for (frame in 1 until 600) assertEquals(VoiceTurnBuffer.Outcome.WAIT, silence.accept(quiet, quiet.size, 1_000L + frame * 20, 180.0))
        assertEquals(VoiceTurnBuffer.Outcome.NO_SPEECH, silence.accept(quiet, quiet.size, 13_000, 180.0))
        val noise = VoiceTurnBuffer(rate)
        noise.reset(1_000)
        for (frame in 1 until 600) {
            val samples = if (frame <= 3) spoken else quiet
            assertEquals(VoiceTurnBuffer.Outcome.WAIT, noise.accept(samples, samples.size, 1_000L + frame * 20, 180.0))
        }
        assertEquals(VoiceTurnBuffer.Outcome.NO_SPEECH, noise.accept(quiet, quiet.size, 13_000, 180.0))
        assertEquals(44, noise.wav().size)
    }

    @Test fun aSpokenTurnEndsAfterSilenceAndProducesValidMonoPcmWav() {
        val buffer = VoiceTurnBuffer(rate)
        buffer.reset(1_000)
        for (frame in 1..15) assertEquals(VoiceTurnBuffer.Outcome.WAIT, buffer.accept(quiet, 320, 1_000L + frame * 20, 180.0))
        for (frame in 16..40) assertEquals(VoiceTurnBuffer.Outcome.WAIT, buffer.accept(spoken, 320, 1_000L + frame * 20, 180.0))
        for (frame in 41..72) assertEquals(VoiceTurnBuffer.Outcome.WAIT, buffer.accept(quiet, 320, 1_000L + frame * 20, 180.0))
        assertEquals(VoiceTurnBuffer.Outcome.COMPLETE, buffer.accept(quiet, 320, 2_460, 180.0))
        val wav = buffer.wav()
        val fields = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals("RIFF", wav.copyOfRange(0, 4).toString(Charsets.US_ASCII))
        assertEquals("WAVE", wav.copyOfRange(8, 12).toString(Charsets.US_ASCII))
        assertEquals(wav.size - 8, fields.getInt(4))
        assertEquals(1, fields.getShort(20).toInt())
        assertEquals(1, fields.getShort(22).toInt())
        assertEquals(rate, fields.getInt(24))
        assertEquals(rate * 2, fields.getInt(28))
        assertEquals(16, fields.getShort(34).toInt())
        assertEquals(wav.size - 44, fields.getInt(40))
        assertTrue(wav.size > 44 + rate)
    }

    @Test fun continuousSpeechIsCappedAndResetDoesNotRetainEarlierAudio() {
        val buffer = VoiceTurnBuffer(rate)
        buffer.reset(1_000)
        for (frame in 1 until 750) assertEquals(VoiceTurnBuffer.Outcome.WAIT, buffer.accept(spoken, 320, 1_000L + frame * 20, 180.0))
        assertEquals(VoiceTurnBuffer.Outcome.COMPLETE, buffer.accept(spoken, 320, 16_000, 180.0))
        assertTrue(buffer.wav().size <= 44 + rate * 2 * 15)
        buffer.reset(20_000)
        assertEquals(44, buffer.wav().size)
        assertEquals(VoiceTurnBuffer.Outcome.WAIT, buffer.accept(quiet, 320, 20_020, 180.0))
    }

    @Test fun echoCooldownDiscardsPcmAndKeepsTheFullResponseWindow() {
        val buffer = VoiceTurnBuffer(rate)
        buffer.reset(1_000)
        for (time in 1_020L until 1_600L step 20) {
            assertEquals(VoiceTurnBuffer.Outcome.WAIT, buffer.accept(spoken, 320, time, 180.0, notBefore = 1_600))
        }
        assertEquals("The previous TTS tail must never be retained", 44, buffer.wav().size)
        for (time in 1_600L until 13_600L step 20) {
            assertEquals(VoiceTurnBuffer.Outcome.WAIT, buffer.accept(quiet, 320, time, 180.0, notBefore = 1_600))
        }
        assertEquals(VoiceTurnBuffer.Outcome.NO_SPEECH, buffer.accept(quiet, 320, 13_600, 180.0, notBefore = 1_600))
    }

    @Test fun aLateReplyStillGetsItsFullAudioBudget() {
        val buffer = VoiceTurnBuffer(rate)
        buffer.reset(1_000)
        for (time in 1_020L until 12_000L step 20) {
            assertEquals(VoiceTurnBuffer.Outcome.WAIT, buffer.accept(quiet, 320, time, 180.0))
        }
        var completedAt = 0L
        for (time in 12_000L..27_000L step 20) {
            if (buffer.accept(spoken, 320, time, 180.0) == VoiceTurnBuffer.Outcome.COMPLETE) {
                completedAt = time
                break
            }
        }
        assertTrue("Thinking before speaking must not truncate the spoken reply", completedAt in 26_000L..27_000L)
        assertTrue(buffer.wav().size <= 44 + rate * 2 * 15)
    }
}
