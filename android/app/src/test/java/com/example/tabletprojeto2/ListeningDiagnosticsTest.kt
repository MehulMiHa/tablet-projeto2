package com.example.tabletprojeto2

import org.junit.Assert.*
import org.junit.Test

class ListeningDiagnosticsTest {
    @Test fun diagnosticsAreAggregateBoundedAndFinishOnlyOnce() {
        val diagnostics = ListeningDiagnostics()
        diagnostics.reset(1_000)
        val reports = ArrayList<String>()
        for (frame in 1..2000) {
            diagnostics.observe(if (frame % 3 == 0) 300.0 else 40.0, 180.0)
            diagnostics.report(1_000L + frame * 20, VoiceTurnBuffer.Outcome.WAIT)?.let { reports.add(it) }
        }
        assertEquals(6, reports.size)
        assertTrue(reports.first().contains("maxRms=300 threshold=180 voicedFrames=33"))
        val end = diagnostics.report(42_000, VoiceTurnBuffer.Outcome.COMPLETE)
        assertNotNull(end)
        assertTrue(end!!.contains("outcome=COMPLETE"))
        assertNull(diagnostics.report(42_020, VoiceTurnBuffer.Outcome.COMPLETE))
        assertNull(diagnostics.report(44_000, VoiceTurnBuffer.Outcome.WAIT))
    }

    @Test fun aFreshTurnDoesNotInheritPreviousMeasurements() {
        val diagnostics = ListeningDiagnostics()
        diagnostics.reset(1_000)
        diagnostics.observe(8000.0, 180.0)
        diagnostics.report(3_000, VoiceTurnBuffer.Outcome.COMPLETE)
        diagnostics.reset(4_000)
        diagnostics.observe(25.0, 180.0)
        assertEquals("listen elapsedMs=2000 frames=1 maxRms=25 threshold=180 voicedFrames=0 outcome=WAIT", diagnostics.report(6_000, VoiceTurnBuffer.Outcome.WAIT))
    }
}
