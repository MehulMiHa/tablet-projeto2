package com.example.tabletprojeto2

import kotlin.math.abs

/**
 * Estimates lateral motion from small luminance patches. Matching is based on
 * local contrast so a change in exposure does not itself produce motion.
 */
internal class ClosePassageMotion {
    private var previous: IntArray? = null
    private var previousAt = 0L
    private var direction = 0
    private var frames = 0
    private var travel = 0
    private var crossed = false
    private var emitted = false
    private var lastMotion = 0L
    var frameDirection = 0
        private set
    var changedAt: Long? = null
        private set
    var nearbyMotionAt: Long? = null
        private set

    fun clear() {
        previous = null
        frameDirection = 0
        nearbyMotionAt = null
        changedAt = null
        clearPassage()
    }

    private fun clearPassage() {
        direction = 0
        frames = 0
        travel = 0
        crossed = false
        emitted = false
        lastMotion = 0
    }

    /** Returns -1 for left, +1 for right, or zero when no passage is complete. */
    fun observe(frame: IntArray, now: Long): Int {
        frameDirection = 0
        val old = previous
        val interval = now - previousAt
        previous = frame
        previousAt = now
        if (old == null || interval > 260) {
            clearPassage()
            return 0
        }
        if (now - lastMotion > 230) clearPassage()
        var brighter = 0
        var darker = 0
        for (i in frame.indices) {
            val difference = frame[i] - old[i]
            if (difference > 13) brighter++
            if (difference < -13) darker++
        }
        if (brighter + darker < frame.size * 0.025) return 0
        // A switching light or exposure step changes almost the whole frame together.
        if (maxOf(brighter, darker) > frame.size * 0.80) {
            clearPassage()
            return 0
        }

        changedAt = now
        val left = mutableListOf<Int>()
        val right = mutableListOf<Int>()
        var leftRows = 0
        var rightRows = 0
        var leftCrossing = false
        var rightCrossing = false
        for ((row, y) in (10..42 step 8).withIndex()) for (x in 12..60 step 8) {
            val dx = match(old, frame, x, y)
            if (dx < -1) {
                left.add(-dx)
                leftRows = leftRows or (1 shl row)
                leftCrossing = leftCrossing || (x >= WIDTH / 2 - 3 && x + dx <= WIDTH / 2 + 3)
            } else if (dx > 1) {
                right.add(dx)
                rightRows = rightRows or (1 shl row)
                rightCrossing = rightCrossing || (x <= WIDTH / 2 + 3 && x + dx >= WIDTH / 2 - 3)
            }
        }
        val movingRight = right.size >= 5 && right.size > left.size * 2 && Integer.bitCount(rightRows) >= 3
        val movingLeft = left.size >= 5 && left.size > right.size * 2 && Integer.bitCount(leftRows) >= 3
        if (!movingRight && !movingLeft) return 0
        val sign = if (movingRight) 1 else -1
        frameDirection = sign
        val votes = if (movingRight) right else left
        votes.sort()
        // Once counted, wait for a gap so one body does not count again as it leaves the image.
        if (emitted) {
            lastMotion = now
            nearbyMotionAt = now
            return 0
        }
        if (direction != sign) clearPassage()
        direction = sign
        lastMotion = now
        nearbyMotionAt = now
        crossed = crossed || if (movingRight) rightCrossing else leftCrossing
        travel += votes[votes.size / 2]
        frames++
        if (!crossed || travel < 16 || frames < 2) return 0
        emitted = true
        return sign
    }

    private fun match(old: IntArray, next: IntArray, x: Int, y: Int): Int {
        fun contrast(image: IntArray, xx: Int, yy: Int): Int {
            val i = yy * WIDTH + xx
            return image[i + 1] - image[i - 1]
        }
        val patch = IntArray(9)
        var texture = 0
        var index = 0
        for (dy in -2..2 step 2) for (dx in -2..2 step 2) {
            val edge = contrast(old, x + dx, y + dy)
            patch[index++] = edge
            texture += abs(edge)
        }
        if (texture < 85) return 0
        var best = Int.MAX_VALUE
        var bestX = 0
        var bestY = 0
        var zero = 0
        for (dy in -4..4 step 2) for (dx in -18..18 step 2) {
            if (x + dx !in 3 until WIDTH - 3) continue
            var cost = 0
            index = 0
            for (oy in -2..2 step 2) for (ox in -2..2 step 2) {
                cost += abs(patch[index++] - contrast(next, x + dx + ox, y + dy + oy))
            }
            if (dx == 0 && dy == 0) zero = cost
            if (cost < best) {
                best = cost
                bestX = dx
                bestY = dy
            }
        }
        if (best * 2 >= zero || best * 3 > texture || abs(bestX) <= abs(bestY)) return 0
        return bestX
    }

    companion object {
        const val WIDTH = 72
        const val HEIGHT = 54
    }
}
