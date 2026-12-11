package com.example.tabletprojeto2

import org.junit.Assert.*
import org.junit.Test

class WakePhraseGateTest {
    @Test fun decoderCanFinishTheWakeWordDuringTheFollowingSilence() {
        val gate = WakePhraseGate()
        // The real Vosk fixture publishes "eddy" at 860 ms, after PCM is silent.
        for (time in 0L..700L step 20) gate.observe(if (time in 140L..660L) 420.0 else 0.0, time)
        for (time in 720L..860L step 20) gate.observe(0.0, time)
        assertTrue(gate.recentSpeech(860))
        assertFalse(gate.recentSpeech(2200))
    }

    @Test fun silenceAndAPreviousConversationCannotArmTheWakeGate() {
        val gate = WakePhraseGate()
        gate.observe(0.0, 1000)
        assertFalse(gate.recentSpeech(1000))
        gate.observe(500.0, 2000)
        gate.reset()
        assertFalse(gate.recentSpeech(2100))
    }
}
