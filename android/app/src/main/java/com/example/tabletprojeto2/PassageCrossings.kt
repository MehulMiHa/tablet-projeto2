package com.example.tabletprojeto2

import kotlin.math.abs

/** Gives the person detector the first chance to confirm a close motion event. */
internal class PassageCrossings {
    private data class Crossing(val direction: Int, val at: Long)
    private val waiting = mutableListOf<Crossing>()
    private val detected = mutableListOf<Crossing>()
    private val fallback = mutableListOf<Crossing>()

    fun clear() {
        waiting.clear()
        detected.clear()
        fallback.clear()
    }

    fun motion(direction: Int, now: Long) {
        expire(now)
        if (!consume(detected, direction, now)) waiting.add(Crossing(direction, now))
    }

    fun person(direction: Int, now: Long): Boolean {
        expire(now)
        if (consume(waiting, direction, now)) return true
        if (consume(fallback, direction, now)) return false
        detected.add(Crossing(direction, now))
        return true
    }

    fun ready(now: Long): List<Int> {
        expire(now)
        val ready = waiting.filter { now - it.at >= MERGE_WINDOW }
        waiting.removeAll(ready.toSet())
        fallback.addAll(ready)
        return ready.map { it.direction }
    }

    private fun expire(now: Long) {
        detected.removeAll { now - it.at > MERGE_WINDOW }
        fallback.removeAll { now - it.at > MERGE_WINDOW * 2 }
    }

    private fun consume(events: MutableList<Crossing>, direction: Int, now: Long): Boolean {
        val match = events.filter { it.direction == direction && abs(now - it.at) <= MERGE_WINDOW }
            .minByOrNull { abs(now - it.at) } ?: return false
        return events.remove(match)
    }

    companion object {
        private const val MERGE_WINDOW = 600L
    }
}
