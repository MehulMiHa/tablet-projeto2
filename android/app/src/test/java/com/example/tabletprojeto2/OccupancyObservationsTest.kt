package com.example.tabletprojeto2

import org.junit.Assert.assertEquals
import org.junit.Test

class OccupancyObservationsTest {
    private fun observation(left: Float, right: Float, score: Float = 0.8f): PersonObservation {
        val box = PersonBox(left, 0.1f, right, 0.95f)
        return PersonObservation(box, box.x, box.y, score)
    }

    @Test fun overlappingPosesSplitOneBodyDetectionWithoutAddingAThirdPerson() {
        val mergedBody = observation(0.1f, 0.85f)
        val left = observation(0.17f, 0.52f)
        val right = observation(0.39f, 0.81f)
        assertEquals(listOf(left, right), mergePeople(listOf(mergedBody), listOf(left, right)))
    }

    @Test fun onePersonSeenByBothModelsCountsOnceAndAnIndependentBodyIsKept() {
        val pose = observation(0.17f, 0.52f)
        val body = observation(0.15f, 0.54f)
        val separate = observation(0.66f, 0.9f)
        assertEquals(listOf(pose, separate), mergePeople(listOf(body, separate), listOf(pose)))
    }
}
