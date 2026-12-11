package com.example.tabletprojeto2

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.ImageFormat
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.media.Image
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock

internal class RoomOccupancy(context: Context, private val publish: (Int?, String) -> Unit) {
    private val app = context.applicationContext
    private val camera = app.getSystemService(CameraManager::class.java)
    private val thread = HandlerThread("Eddy room occupancy").apply { start() }
    private val worker = Handler(thread.looper)
    private var device: CameraDevice? = null
    private var reader: ImageReader? = null
    private var session: CameraCaptureSession? = null
    private var generation = 0
    private var count: Int? = null
    private var insideLeft = true
    private val flow = ClosePassageMotion()
    private var lastFlowAt = 0L
    private var passage = SlicePassage()
    private var left = 10
    private var right = 40
    private var threshold = 9
    private var lastDebug = 0L
    private var captureBackgroundAt = 0L
    private var previousBand: Array<FloatArray>? = null
    @Volatile var debugging = false
    @Volatile var preview = ""
    @Volatile var diagnostics = "{}"
        private set

    fun configure(left: Int, right: Int, threshold: Int) {
        worker.post {
            if (this.left == left && this.right == right && this.threshold == threshold) return@post
            this.left = left
            this.right = right
            this.threshold = threshold
            passage = SlicePassage()
            flow.clear()
            previousBand = null
        }
    }

    fun captureEmptyBackground() {
        worker.post { captureBackgroundAt = SystemClock.elapsedRealtime() + 3000 }
    }

    fun touch() { worker.post { passage.interact(SystemClock.elapsedRealtime()) } }

    fun resetEmpty() {
        worker.post {
            count = 0
            passage.ignoreCurrentPassage()
            publish(count, if (session != null) "reset" else "starting")
        }
    }

    fun start(rotation: Int, enterLeft: Boolean) {
        worker.post {
            stopCamera()
            insideLeft = enterLeft
            publish(null, "starting")
            open(rotation)
        }
    }

    fun stop() { worker.post { stopCamera(); publish(null, "off") } }
    fun close() { worker.post { stopCamera(); thread.quitSafely() } }

    private fun stopCamera() {
        generation++
        session?.close()
        device?.close()
        reader?.close()
        session = null
        device = null
        reader = null
        passage = SlicePassage()
        flow.clear()
        lastFlowAt = 0L
        captureBackgroundAt = 0
        diagnostics = "{}"
        preview = ""
        previousBand = null
        count = null
    }

    @SuppressLint("MissingPermission")
    private fun open(rotation: Int) {
        val token = generation
        try {
            val id = camera.cameraIdList.first {
                camera.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_FRONT
            }
            val characteristics = camera.getCameraCharacteristics(id)
            val angle = ((characteristics.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 270) + rotation) % 360
            val sizes = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)!!
                .getOutputSizes(ImageFormat.YUV_420_888)
            val size = sizes.filter { it.width >= 320 && it.height >= 240 }.minByOrNull {
                kotlin.math.abs(it.width - 480) + kotlin.math.abs(it.height - 360)
            } ?: error("No compatible camera size")
            val frames = ImageReader.newInstance(size.width, size.height, ImageFormat.YUV_420_888, 3)
            reader = frames
            frames.setOnImageAvailableListener({ source ->
                if (token != generation) return@setOnImageAvailableListener
                val now = SystemClock.elapsedRealtime()
                source.acquireLatestImage()?.use { frame ->
                    runCatching { analyse(frame, angle, now) }
                        .onFailure { error -> worker.post { fail(token, error) } }
                }
            }, worker)
            camera.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(opened: CameraDevice) {
                    if (token != generation) { opened.close(); return }
                    device = opened
                    try {
                        opened.createCaptureSession(listOf(frames.surface), object : CameraCaptureSession.StateCallback() {
                            override fun onConfigured(configured: CameraCaptureSession) {
                                if (token != generation) { configured.close(); return }
                                session = configured
                                try {
                                    val request = opened.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW)
                                    request.addTarget(frames.surface)
                                    configured.setRepeatingRequest(request.build(), null, worker)
                                    publish(count, "active")
                                } catch (error: Exception) { fail(token, error) }
                            }
                            override fun onConfigureFailed(configured: CameraCaptureSession) { configured.close(); fail(token) }
                        }, worker)
                    } catch (error: Exception) { fail(token, error) }
                }
                override fun onDisconnected(opened: CameraDevice) { opened.close(); fail(token) }
                override fun onError(opened: CameraDevice, error: Int) { opened.close(); fail(token) }
            }, worker)
        } catch (error: Exception) { fail(token, error) }
    }

    private fun fail(token: Int, error: Throwable? = null) {
        if (token != generation) return
        android.util.Log.w("EddyOccupancy", "Room camera unavailable", error)
        stopCamera()
        publish(null, "error")
    }

    private fun analyse(image: Image, angle: Int, now: Long) {
        val width = image.width
        val height = image.height
        val buffers = image.planes.map { it.buffer }
        fun sample(index: Int, x: Int, row: Int): Int {
            val plane = image.planes[index]
            return buffers[index].get(row * plane.rowStride + x * plane.pixelStride).toInt() and 255
        }
        fun coordinates(horizontal: Double, vertical: Double): Pair<Int, Int> {
            val mirror = 1.0 - horizontal
            val x = when (angle) { 90 -> vertical; 180 -> 1 - mirror; 270 -> 1 - vertical; else -> mirror }
            val yy = when (angle) { 90 -> 1 - mirror; 180 -> 1 - vertical; 270 -> mirror; else -> vertical }
            return (x * width).toInt().coerceIn(0, width - 1) to (yy * height).toInt().coerceIn(0, height - 1)
        }
        fun rgb(x: Int, row: Int): Int {
            val lum = sample(0, x, row)
            val blue = sample(1, x / 2, row / 2) - 128
            val red = sample(2, x / 2, row / 2) - 128
            return android.graphics.Color.rgb((lum + 1.402f * red).toInt().coerceIn(0, 255),
                (lum - 0.344f * blue - 0.714f * red).toInt().coerceIn(0, 255),
                (lum + 1.772f * blue).toInt().coerceIn(0, 255))
        }
        val colors = IntArray(2)
        val uprightWidth = if (angle % 180 == 0) width else height
        val frame = Array(2) { band ->
            val result = FloatArray(54 * 5 * 3)
            val center = (if (band == 0) left else right) / 100.0
            var redSum = 0
            var greenSum = 0
            var blueSum = 0
            for (row in 0 until 54) for (column in 0 until 5) {
                val (x, yy) = coordinates(center + (column - 2.0) / uprightWidth, (row + 0.5) / 54)
                val color = rgb(x, yy)
                val red = android.graphics.Color.red(color)
                val green = android.graphics.Color.green(color)
                val blue = android.graphics.Color.blue(color)
                redSum += red
                greenSum += green
                blueSum += blue
                val total = (red + green + blue).coerceAtLeast(30)
                val index = (row * 5 + column) * 3
                result[index] = 100f * red / total
                result[index + 1] = 100f * green / total
                result[index + 2] = 100f * sample(0, x, yy) / 255f
            }
            colors[band] = (redSum / 270 shl 16) or (greenSum / 270 shl 8) or (blueSum / 270)
            result
        }
        val previous = previousBand
        if (previous != null && passage.occupied.any { it }) {
            val movement = frame.indices.maxOf { band ->
                frame[band].indices.sumOf { kotlin.math.abs(frame[band][it] - previous[band][it]).toDouble() } / frame[band].size
            }
            if (movement > 4.0) passage.interact(now)
        }
        previousBand = frame
        val capturing = captureBackgroundAt > now
        if (captureBackgroundAt != 0L && !capturing) {
            captureBackgroundAt = 0
            passage = SlicePassage()
            flow.clear()
            previousBand = null
        }
        // Sample fixed areas away from the two counting lines. A median rejects
        // an isolated patch covered by a person or a local reflection.
        val light = FloatArray(7 * 3)
        for (patch in 0..6) {
            val outsideLeft = left.toDouble()
            val outsideRight = 100.0 - right
            val leftSide = outsideLeft > outsideRight
            val farMargin = if (leftSide) outsideLeft else outsideRight
            val fraction = if (patch % 2 == 0) 0.22 else 0.62
            val xx = if (leftSide) farMargin * fraction / 100 else 1 - farMargin * fraction / 100
            for (row in 0..2) for (column in -2..2) {
                val (x, yy) = coordinates((xx + column * 0.008).coerceIn(0.005, 0.995), (patch + 0.25 + row * 0.22) / 7)
                val color = rgb(x, yy)
                val red = android.graphics.Color.red(color)
                val green = android.graphics.Color.green(color)
                val blue = android.graphics.Color.blue(color)
                val total = (red + green + blue).coerceAtLeast(30)
                light[patch * 3] += (100f * red / total) / 15
                light[patch * 3 + 1] += (100f * green / total) / 15
                light[patch * 3 + 2] += (100f * sample(0, x, yy) / 255f) / 15
            }
        }
        var crossingDirection = 0
        if (now - lastFlowAt >= 38 && !capturing) {
            lastFlowAt = now
            val from = ((left - 14) / 100.0).coerceAtLeast(0.0)
            val to = ((right + 14) / 100.0).coerceAtMost(1.0)
            val pixels = IntArray(ClosePassageMotion.WIDTH * ClosePassageMotion.HEIGHT) { index ->
                val column = index % ClosePassageMotion.WIDTH
                val row = index / ClosePassageMotion.WIDTH
                val (x, yy) = coordinates(from + (column + 0.5) * (to - from) / ClosePassageMotion.WIDTH,
                    (row + 0.5) / ClosePassageMotion.HEIGHT)
                sample(0, x, yy)
            }
            crossingDirection = flow.observe(pixels, now)
        }
        val motionDirection = if (lastFlowAt == now) flow.frameDirection else 0
        val direction = if (capturing) 0 else passage.observe(frame, now, threshold.toFloat(), light, motionDirection, crossingDirection)
        if (debugging && now - lastDebug >= 220) {
            lastDebug = now
            diagnostics = org.json.JSONObject().put("result", if (capturing) "Liberta a passagem · " + ((captureBackgroundAt - now + 999) / 1000) + " s" else passage.result).put("left", left)
                .put("right", right).put("threshold", threshold).put("flow", flow.frameDirection)
                .put("zones", org.json.JSONArray((0..1).map { index ->
                    org.json.JSONObject().put("active", passage.occupied[index])
                        .put("diff", passage.difference[index].toDouble())
                        .put("color", colors[index].toString(16).padStart(6, '0'))
                        .put("on", passage.onset[index]).put("off", passage.offset[index])
                })).toString()
            val pixels = IntArray(144 * 108) { i ->
                val (x, yy) = coordinates((i % 144 + 0.5) / 144, (i / 144 + 0.5) / 108)
                rgb(x, yy)
            }
            val bitmap = android.graphics.Bitmap.createBitmap(pixels, 144, 108, android.graphics.Bitmap.Config.ARGB_8888)
            val output = java.io.ByteArrayOutputStream()
            try {
                bitmap.compress(android.graphics.Bitmap.CompressFormat.JPEG, 55, output)
                if (debugging) preview = android.util.Base64.encodeToString(output.toByteArray(), android.util.Base64.NO_WRAP)
            } finally { bitmap.recycle() }
        }
        if (direction == 0) return
        android.util.Log.d("EddyOccupancy", "${passage.result}; onset=${passage.onset.joinToString()} offset=${passage.offset.joinToString()}")
        val entering = (direction < 0) == insideLeft
        if (entering) count = (count ?: 0) + 1
        else count = count?.let { (it - 1).coerceAtLeast(0) }
        publish(count, if (entering) "entry" else "exit")
    }
}
