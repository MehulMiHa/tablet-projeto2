package com.example.tabletprojeto2

import kotlin.math.abs

internal class SlicePassage {
    private var background: Array<FloatArray>? = null
    private val recent = ArrayDeque<Array<FloatArray>>(20)
    private var referenceLight: FloatArray? = null
    private val recentLight = ArrayDeque<FloatArray>(20)
    val occupied = BooleanArray(2)
    val onset = LongArray(2) { -1 }
    val offset = LongArray(2) { -1 }
    val difference = FloatArray(2)
    var result = "À espera"
        private set
    private var lastActivity = 0L
    private var invalid = false
    private var timedOut = false
    private var rightVotes = 0
    private var leftVotes = 0
    private var lastEdgeScan = 0L
    private var recentTravelDirection = 0
    private var recentTravelAt = -1L
    private var countedWhileOccupied = false
    private val candidates = LongArray(2) { -1 }

    fun ignoreCurrentPassage() {
        invalid = occupied.any { it }
        recentTravelAt = -1L
        candidates.fill(-1)
    }

    fun interact(now: Long) { lastActivity = now }

    fun observe(
        frame: Array<FloatArray>, now: Long, threshold: Float,
        light: FloatArray = floatArrayOf(), motionDirection: Int = 0, crossingDirection: Int = 0
    ): Int {
        if (lastEdgeScan != 0L && now - lastEdgeScan > 350) {
            candidates.fill(-1)
            if (occupied.any { it }) invalid = true
        }
        lastEdgeScan = now
        if (crossingDirection != 0) {
            recentTravelDirection = crossingDirection
            recentTravelAt = now
        }
        val reference = background ?: frame.map { it.copyOf() }.toTypedArray().also { background = it }
        val baseline = referenceLight
        val correction = FloatArray(3)
        if (baseline != null && baseline.size == light.size && light.size >= 9) {
            for (channel in correction.indices) {
                val shifts = FloatArray(light.size / 3) { patch ->
                    val index = patch * 3 + channel
                    light[index] - baseline[index]
                }.apply { sort() }
                val median = shifts[shifts.size / 2]
                val tolerance = if (channel == 2) 10f else 4f
                if (shifts.count { abs(it - median) <= tolerance } * 3 >= shifts.size * 2) {
                    correction[channel] = median.coerceIn(-40f, 40f)
                }
            }
        }
        val wasClear = occupied.none { it }
        val next = BooleanArray(2)
        for (band in 0..1) {
            val pixels = frame[band]
            var sum = 0f
            for (i in pixels.indices step 3) {
                sum += 0.65f * (abs(pixels[i] - reference[band][i] - correction[0]) +
                    abs(pixels[i + 1] - reference[band][i + 1] - correction[1])) / 2f +
                    0.35f * abs(pixels[i + 2] - reference[band][i + 2] - correction[2])
            }
            difference[band] = sum / (pixels.size / 3)
            next[band] = difference[band] >= threshold * if (occupied[band]) 0.75f else 1f
        }
        for (i in next.indices) {
            if (next[i] == occupied[i]) candidates[i] = -1
            else if (candidates[i] < 0) {
                candidates[i] = now
                next[i] = occupied[i]
            }
        }
        val clear = next.none { it }
        if (wasClear && !clear) {
            onset.fill(-1)
            offset.fill(-1)
            lastActivity = now
            invalid = false
            timedOut = false
            countedWhileOccupied = false
            rightVotes = 0
            leftVotes = 0
        }
        if (!wasClear || !clear) {
            if (motionDirection > 0) rightVotes++
            if (motionDirection < 0) leftVotes++
        }
        for (i in 0..1) {
            if (next[i] == occupied[i]) continue
            lastActivity = now
            if (next[i]) {
                if (onset[i] >= 0) invalid = true else onset[i] = candidates[i]
            } else offset[i] = candidates[i]
            candidates[i] = -1
        }
        if (!clear && now - lastActivity >= 20_000) {
            invalid = true
            timedOut = true
        }
        next.copyInto(occupied)
        if (!clear) {
            if (!countedWhileOccupied && !invalid && crossingDirection != 0 &&
                (onset.all { it >= 0 } || onset.any { it >= 0 && now - it >= 160 })) {
                val onsetGap = abs(onset[1] - onset[0])
                val ordered = if (onset[0] < onset[1]) 1 else -1
                if (onset.any { it < 0 } || onsetGap <= 75 || ordered == crossingDirection) {
                    countedWhileOccupied = true
                    recentTravelAt = -1L
                    result = if (crossingDirection > 0) "Entrada · movimento" else "Saída · movimento"
                    return crossingDirection
                }
            }
            if (!countedWhileOccupied) result = if (timedOut) "Espera por passagem livre" else "A seguir"
            return 0
        }
        if (wasClear) {
            // Freeze at the first candidate frame, even before it is confirmed.
            if (candidates.all { it < 0 } && motionDirection == 0) rememberClearFrame(frame, light, reference)
            return 0
        }

        fun order(times: LongArray): Int {
            val delta = times[1] - times[0]
            return if (abs(delta) < 30) 0 else if (delta > 0) 1 else -1
        }
        val onsetGap = abs(onset[1] - onset[0])
        val offsetGap = abs(offset[1] - offset[0])
        val overlapped = onset.max() < offset.min()
        // At arm's length both bands can be covered in one or two camera frames.
        val startDirection = order(onset)
        val endDirection = order(offset)
        val votedDirection = when {
            rightVotes >= 2 && rightVotes > leftVotes * 2 -> 1
            leftVotes >= 2 && leftVotes > rightVotes * 2 -> -1
            else -> 0
        }
        val hasBoth = onset.all { it >= 0 } && offset.all { it >= 0 }
        val travel = if (recentTravelAt >= onset.filter { it >= 0 }.minOrNull()!! - 75 && recentTravelAt in (now - 1100)..now)
            recentTravelDirection else 0
        val direction = when {
            invalid || countedWhileOccupied -> 0
            !hasBoth && travel != 0 -> travel
            !hasBoth -> {
                // A clipped trajectory may never reach the centre of the motion grid.
                val duration = offset.max() - onset.max()
                when {
                    duration !in 120L..1200L -> 0
                    rightVotes >= 3 && leftVotes == 0 -> 1
                    leftVotes >= 3 && rightVotes == 0 -> -1
                    else -> 0
                }
            }
            startDirection != 0 && startDirection == endDirection -> startDirection
            onsetGap <= 75 && endDirection != 0 && overlapped &&
                (endDirection == votedDirection || (votedDirection == 0 && offsetGap >= 200)) -> endDirection
            endDirection == 0 && overlapped && startDirection != 0 &&
                (startDirection == votedDirection || (votedDirection == 0 && onsetGap >= 55 &&
                    offset.min() - onset.max() >= 120)) -> startDirection
            startDirection == 0 && endDirection == 0 && overlapped -> travel
            else -> 0
        }
        recentTravelAt = -1L
        result = when (direction) {
            1 -> "Entrada"
            -1 -> "Saída"
            else -> when {
                countedWhileOccupied -> result
                timedOut -> "Tempo excedido"
                else -> "Passagem incerta"
            }
        }
        return direction
    }

    private fun rememberClearFrame(frame: Array<FloatArray>, light: FloatArray, reference: Array<FloatArray>) {
        val removed = if (recent.size == 20) recent.removeFirst() else null
        val removedLight = if (recentLight.size == 20) recentLight.removeFirst() else null
        recent.addLast(frame)
        recentLight.addLast(light)
        for (band in frame.indices) for (i in frame[band].indices) {
            val value = reference[band][i]
            reference[band][i] = value + (frame[band][i] - (removed?.get(band)?.get(i) ?: value)) / recent.size
        }
        val baseline = referenceLight ?: light.copyOf().also { referenceLight = it }
        for (i in light.indices) {
            baseline[i] += (light[i] - (removedLight?.get(i) ?: baseline[i])) / recentLight.size
        }
    }

}
