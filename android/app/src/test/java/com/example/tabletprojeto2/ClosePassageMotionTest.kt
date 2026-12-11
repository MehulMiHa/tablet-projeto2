package com.example.tabletprojeto2

import org.junit.Assert.assertEquals
import org.junit.Test
import kotlin.random.Random

class ClosePassageMotionTest {
    private val width = ClosePassageMotion.WIDTH
    private val height = ClosePassageMotion.HEIGHT
    private val random = Random(31)
    private val background = IntArray(width * height) { random.nextInt(20, 75) }
    private val foreground = IntArray(28 * height) { random.nextInt(80, 190) }

    private fun image(position: Int, extraLight: Int = 0) = IntArray(width * height) { i ->
        val x = i % width - position
        val base = if (x in 0 until 28) foreground[(i / width) * 28 + x] else background[i]
        base + extraLight
    }

    private fun feed(detector: ClosePassageMotion, positions: List<Int>, start: Long = 1000L) =
        positions.mapIndexed { i, x -> detector.observe(image(x), start + i * 65L) }.filter { it != 0 }

    @Test fun clippedMovingForegroundCountsOnceInEitherDirection() {
        assertEquals(listOf(1), feed(ClosePassageMotion(), (-16..68 step 8).toList()))
        assertEquals(listOf(-1), feed(ClosePassageMotion(), (64 downTo -16 step 8).toList()))
    }

    @Test fun twoPassagesWithBriefGapAreCountedSeparately() {
        val detector = ClosePassageMotion()
        val path = (-16..72 step 8).toList()
        assertEquals(listOf(1), feed(detector, path))
        assertEquals(listOf(1), feed(detector, path, start = 1950))
    }

    @Test fun lampSwitchAndPassingNearOneEdgeDoNotCount() {
        val detector = ClosePassageMotion()
        for (i in 0..10) {
            assertEquals(0, detector.observe(image(80, if (i % 3 == 0) 48 else 0), 1000 + i * 65L))
        }
        assertEquals(emptyList<Int>(), feed(ClosePassageMotion(), listOf(-28, -24, -20, -16, -12, -8, -4)))
    }

    @Test fun detectorAndMotionAreMergedButTwoDetectedPeopleAreCounted() {
        val crossings = PassageCrossings()
        crossings.motion(1, 1000)
        assertEquals(true, crossings.person(1, 1100))
        assertEquals(true, crossings.person(1, 1150))
        assertEquals(emptyList<Int>(), crossings.ready(1700))
        crossings.motion(-1, 1900)
        assertEquals(listOf(-1), crossings.ready(2500))
        assertEquals(false, crossings.person(-1, 2400))
    }
}
