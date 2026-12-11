package com.example.tabletprojeto2

/** Estimates a power cut from two falling edges, then watches for mains recovery. */
internal class PowerOutageDetector(private val coincidenceMs: Long = 5000) {
    private var wasCharging: Boolean? = null
    private var wasConnected: Boolean? = null
    private var unpluggedAt: Long? = null
    private var disconnectedAt: Long? = null
    var active = false
        private set

    fun update(charging: Boolean, connected: Boolean, now: Long): Boolean {
        if (charging) {
            active = false
            unpluggedAt = null
        } else if (wasCharging == true) unpluggedAt = now

        if (connected) disconnectedAt = null
        else if (wasConnected == true) disconnectedAt = now
        wasCharging = charging
        wasConnected = connected

        val power = unpluggedAt
        val network = disconnectedAt
        if (!charging && !connected && power != null && network != null &&
            kotlin.math.abs(power - network) <= coincidenceMs) active = true
        return active
    }
}
