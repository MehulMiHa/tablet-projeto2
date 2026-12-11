package com.example.tabletprojeto2

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PowerOutageDetectorTest {
    @Test fun requiresBothLossesAndStaysActiveUntilChargingReturns() {
        val detector = PowerOutageDetector()
        assertFalse(detector.update(true, true, 0))
        assertFalse(detector.update(false, true, 1000))
        assertTrue(detector.update(false, false, 6000))
        assertTrue(detector.update(false, true, 7000))
        assertFalse(detector.update(true, true, 8000))
    }

    @Test fun acceptsNetworkLossBeforeUnplugging() {
        val detector = PowerOutageDetector()
        assertFalse(detector.update(true, true, 0))
        assertFalse(detector.update(true, false, 1700))
        assertTrue(detector.update(false, false, 2100))
    }

    @Test fun ignoresIndependentLossesAndStartupOffline() {
        val detector = PowerOutageDetector()
        assertFalse(detector.update(false, false, 0))
        assertFalse(detector.update(true, true, 1000))
        assertFalse(detector.update(false, true, 2000))
        assertFalse(detector.update(false, false, 7001))
    }
}
