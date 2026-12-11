package com.example.tabletprojeto2

import kotlin.math.abs
import kotlin.math.hypot

internal data class PersonBox(val left: Float, val top: Float, val right: Float, val bottom: Float) {
    val width get() = right - left
    val height get() = bottom - top
    val x get() = (left + right) * 0.5f
    val y get() = (top + bottom) * 0.5f

    fun overlap(other: PersonBox): Float {
        val width = (minOf(right, other.right) - maxOf(left, other.left)).coerceAtLeast(0f)
        val height = (minOf(bottom, other.bottom) - maxOf(top, other.top)).coerceAtLeast(0f)
        return width * height / (this.width * this.height).coerceAtLeast(0.0001f)
    }
}

internal data class PersonObservation(val box: PersonBox, val x: Float, val y: Float, val score: Float)

internal fun mergePeople(bodies: List<PersonObservation>, poses: List<PersonObservation>): List<PersonObservation> {
    if (poses.isEmpty()) return bodies
    val unused = bodies.toMutableList()
    val result = poses.sortedByDescending { it.score }.map { pose ->
        val body = unused.filter { pose.box.overlap(it.box) >= 0.40f && abs(pose.box.x - it.box.x) <= 0.18f }
            .minByOrNull { hypot(pose.box.x - it.box.x, pose.box.y - it.box.y) }
        if (body != null) unused.remove(body)
        if (body == null) pose else pose.copy(score = maxOf(pose.score, body.score))
    }
    return result + unused.filter { body ->
        // A broad body box that wraps two separate poses is not a third person.
        poses.none { pose ->
            pose.box.overlap(body.box) >= 0.65f ||
                (body.box.overlap(pose.box) >= 0.60f && abs(body.x - pose.x) < 0.10f)
        }
    }
}
