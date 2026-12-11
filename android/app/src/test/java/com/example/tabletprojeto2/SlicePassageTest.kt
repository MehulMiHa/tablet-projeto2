package com.example.tabletprojeto2

import org.junit.Assert.assertEquals
import org.junit.Test

class SlicePassageTest {
    private fun run(vararg states: Int): List<Int> {
        val passage = SlicePassage()
        return states.flatMap { listOf(it, it) }.mapIndexed { i, state ->
            passage.observe(Array(2) { band -> FloatArray(3) { if ((state and (1 shl band)) != 0) 50f else 0f } }, i * 45L, 9f)
        }.filter { it != 0 }
    }

    @Test fun overlapCountsInBothDirections() {
        assertEquals(listOf(1, -1), run(0, 1, 3, 2, 0, 2, 3, 1, 0))
    }

    @Test fun reversalAndSimultaneousLightDoNotCount() {
        assertEquals(emptyList<Int>(), run(0, 1, 3, 1, 0, 3, 3))
    }

    @Test fun closePassageWithTiedOffsetsNeedsDirectionalEvidence() {
        fun events(direction: Int): List<Int> {
            val passage = SlicePassage()
            val states = listOf(0, 0, 1, 1, 3, 3, 0, 0)
            return states.mapIndexed { i, state ->
                val frame = Array(2) { band -> FloatArray(3) { if ((state and (1 shl band)) != 0) 50f else 0f } }
                passage.observe(frame, i * 40L, 9f, motionDirection = if (i in 3..5) direction else 0)
            }.filter { it != 0 }
        }
        assertEquals(listOf(1), events(1))
        assertEquals(emptyList<Int>(), events(-1))
        assertEquals(emptyList<Int>(), events(0))
    }

    @Test fun timeoutDoesNotLearnAnOccupiedFrame() {
        val passage = SlicePassage()
        fun frame(value: Float) = Array(2) { FloatArray(3) { value } }
        passage.observe(frame(0f), 1, 9f)
        for (i in 1..530) passage.observe(frame(50f), i * 45L, 9f)
        assertEquals(true, passage.occupied.all { it })
        passage.observe(frame(0f), 21_240, 9f)
        assertEquals(0, passage.observe(frame(0f), 21_280, 9f))
        assertEquals(true, passage.occupied.none { it })
    }

    @Test fun closeCrossingCanBeRecoveredFromOrderedReleaseAfterNearlySimultaneousStart() {
        val passage = SlicePassage()
        fun step(state: Int, at: Long) =
            passage.observe(Array(2) { band -> FloatArray(3) { if ((state and (1 shl band)) != 0) 50f else 0f } }, at, 9f)
        assertEquals(0, step(0, 0))
        assertEquals(0, step(2, 33))
        assertEquals(0, step(3, 66))
        assertEquals(0, step(3, 99))
        assertEquals(0, step(2, 430))
        assertEquals(0, step(2, 463))
        assertEquals(0, step(2, 695))
        assertEquals(0, step(0, 720))
        assertEquals(1, step(0, 753))
    }

    @Test fun commonChangeInColourAndBrightnessKeepsTheBandsClear() {
        val passage = SlicePassage()
        val background = floatArrayOf(25f, 30f, 45f)
        val newColour = floatArrayOf(43f, 25f, 70f)
        passage.observe(Array(2) { background.copyOf() }, 0, 9f, FloatArray(21) { background[it % 3] })
        for (i in 1..5) {
            assertEquals(0, passage.observe(Array(2) { newColour.copyOf() }, i * 33L, 9f,
                FloatArray(21) { newColour[it % 3] }))
            assertEquals(true, passage.occupied.none { it })
        }
    }

    @Test fun clearOnsetCanResolveAQuickCommonRelease() {
        val passage = SlicePassage()
        fun step(state: Int, at: Long) =
            passage.observe(Array(2) { band -> FloatArray(3) { if ((state and (1 shl band)) != 0) 50f else 0f } }, at, 9f)
        assertEquals(0, step(0, 0))
        assertEquals(0, step(1, 33))
        assertEquals(0, step(1, 66))
        assertEquals(0, step(3, 100))
        assertEquals(0, step(3, 133))
        assertEquals(0, step(3, 220))
        assertEquals(0, step(0, 260))
        assertEquals(1, step(0, 293))
    }

    @Test fun clippedPassageNeedsConsistentMotionAcrossSeveralFrames() {
        fun events(votes: List<Int>): List<Int> {
            val passage = SlicePassage()
            return listOf(0, 1, 1, 1, 1, 1, 0, 0).mapIndexed { i, state ->
                passage.observe(arrayOf(FloatArray(3) { state * 50f }, FloatArray(3)),
                    50L * i, 9f, motionDirection = votes.getOrElse(i - 2) { 0 })
            }.filter { it != 0 }
        }
        assertEquals(listOf(-1), events(listOf(-1, -1, -1)))
        assertEquals(listOf(1), events(listOf(1, 1, 1)))
        assertEquals(emptyList<Int>(), events(listOf(-1, -1, -1, 1)))
        assertEquals(emptyList<Int>(), events(listOf(1, 1)))
    }

    @Test fun isolatedBandNeedsCompletedTravelBeforeCounting() {
        fun events(travel: Int): List<Int> {
            val passage = SlicePassage()
            return listOf(0, 1, 1, 1, 0, 0).mapIndexed { i, state ->
                val bands = arrayOf(FloatArray(3) { state * 50f }, FloatArray(3))
                passage.observe(bands, 40L * i, 9f, crossingDirection = if (i == 3) travel else 0)
            }.filter { it != 0 }
        }
        assertEquals(listOf(-1), events(-1))
        assertEquals(emptyList<Int>(), events(0))
    }

    @Test fun motionCanCountBeforeAStuckLightingChangeClearsWithoutCountingTwice() {
        val passage = SlicePassage()
        fun step(value: Float, at: Long, travel: Int = 0) = passage.observe(
            Array(2) { FloatArray(3) { value } }, at, 9f, crossingDirection = travel)
        assertEquals(0, step(0f, 0))
        assertEquals(0, step(50f, 40))
        assertEquals(0, step(50f, 80))
        assertEquals(1, step(50f, 180, 1))
        assertEquals(0, step(50f, 240, 1))
        assertEquals(0, step(0f, 280))
        assertEquals(0, step(0f, 320))
    }
}
