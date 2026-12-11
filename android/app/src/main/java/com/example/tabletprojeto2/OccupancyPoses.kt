package com.example.tabletprojeto2

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import org.tensorflow.lite.Interpreter
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.channels.FileChannel

/** Local pose detection for separating overlapping people. Only geometry leaves this class. */
internal class OccupancyPoses(context: Context) : AutoCloseable {
    private val interpreter = context.assets.openFd("people-multipose.tflite").use { asset ->
        asset.createInputStream().channel.use { channel ->
            val model = channel.map(FileChannel.MapMode.READ_ONLY, asset.startOffset, asset.length)
            Interpreter(model, Interpreter.Options().setNumThreads(2))
        }
    }
    private val image = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888)
    private val canvas = Canvas(image)
    private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
    private val pixels = IntArray(SIZE * SIZE)
    private val input = ByteBuffer.allocateDirect(SIZE * SIZE * 3).order(ByteOrder.nativeOrder())
    private val output = Array(1) { Array(6) { FloatArray(56) } }

    init {
        interpreter.resizeInput(0, intArrayOf(1, SIZE, SIZE, 3))
        interpreter.allocateTensors()
    }

    fun detect(bitmap: Bitmap): List<PersonObservation> {
        val scale = SIZE.toFloat() / maxOf(bitmap.width, bitmap.height)
        val width = bitmap.width * scale
        val height = bitmap.height * scale
        canvas.drawColor(android.graphics.Color.BLACK)
        canvas.drawBitmap(bitmap, null, RectF(0f, 0f, width, height), paint)
        image.getPixels(pixels, 0, SIZE, 0, 0, SIZE, SIZE)
        input.clear()
        for (pixel in pixels) {
            input.put((pixel shr 16).toByte())
            input.put((pixel shr 8).toByte())
            input.put(pixel.toByte())
        }
        input.rewind()
        interpreter.run(input, output)
        return output[0].mapNotNull { pose ->
            if (pose[55] < 0.28f) return@mapNotNull null
            val box = PersonBox(
                (pose[52] * SIZE / width).coerceIn(0f, 1f),
                (pose[51] * SIZE / height).coerceIn(0f, 1f),
                (pose[54] * SIZE / width).coerceIn(0f, 1f),
                (pose[53] * SIZE / height).coerceIn(0f, 1f)
            )
            if (box.width < 0.035f || box.height < 0.05f) return@mapNotNull null
            val shoulders = (5..6).filter { pose[it * 3 + 2] >= 0.30f }
            val head = (0..4).filter { pose[it * 3 + 2] >= 0.32f }
            val hips = (11..12).filter { pose[it * 3 + 2] >= 0.32f }
            val hasBodyGeometry = shoulders.size == 2 || head.size >= 2 ||
                (shoulders.isNotEmpty() && hips.isNotEmpty())
            if (!hasBodyGeometry) return@mapNotNull null
            val anchors = when {
                shoulders.size == 2 -> shoulders
                head.size >= 2 -> head
                else -> shoulders + hips
            }
            val x = (anchors.map { pose[it * 3 + 1] }.average().toFloat() * SIZE / width)
                .coerceIn(box.left, box.right)
            PersonObservation(box, x * 0.75f + box.x * 0.25f, box.y, pose[55].coerceAtLeast(0.36f))
        }
    }

    override fun close() {
        interpreter.close()
        image.recycle()
    }

    companion object { private const val SIZE = 256 }
}
