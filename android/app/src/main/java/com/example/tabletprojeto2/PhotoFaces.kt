package com.example.tabletprojeto2

import android.content.Context
import android.graphics.BitmapFactory
import android.media.ExifInterface
import java.io.ByteArrayInputStream
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.face.FaceDetection
import com.google.mlkit.vision.face.FaceDetectorOptions
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class PhotoFaces(context: Context) {
    private val store = context.getSharedPreferences("eddy-photo-faces-v1", Context.MODE_PRIVATE)
    private val executor = Executors.newSingleThreadExecutor()
    private val detector = FaceDetection.getClient(FaceDetectorOptions.Builder().setPerformanceMode(FaceDetectorOptions.PERFORMANCE_MODE_ACCURATE).setMinFaceSize(0.025f).build())
    fun request(id: String, callback: (String, String) -> Unit) {
        if (!id.matches(Regex("[a-f0-9]{32}"))) return
        executor.execute {
            val cached = store.getString(id, null)
            if (cached != null) { callback(id, cached); return@execute }
            try {
                val conn = URL("http://127.0.0.1:3000/api/frame/photos/$id").openConnection(Proxy.NO_PROXY) as HttpURLConnection
                conn.connectTimeout = 5000; conn.readTimeout = 10000
                val bytes = try { conn.inputStream.use { it.readBytes() } } finally { conn.disconnect() }
                if (bytes.size > 30_000_000) throw IllegalArgumentException("image too large")
                val info = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, info)
                var sample = 1
                while (maxOf(info.outWidth, info.outHeight) / sample > 1600) sample *= 2
                val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample }) ?: throw IllegalArgumentException("invalid image")
                val width = bitmap.width; val height = bitmap.height
                val orientation = ExifInterface(ByteArrayInputStream(bytes)).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
                val rotation = when (orientation) { ExifInterface.ORIENTATION_ROTATE_90 -> 90; ExifInterface.ORIENTATION_ROTATE_180 -> 180; ExifInterface.ORIENTATION_ROTATE_270 -> 270; else -> 0 }
                val faces = try { Tasks.await(detector.process(InputImage.fromBitmap(bitmap, rotation)), 15, TimeUnit.SECONDS) } finally { bitmap.recycle() }
                val output = JSONArray()
                val displayWidth = if (rotation == 90 || rotation == 270) height else width
                val displayHeight = if (rotation == 90 || rotation == 270) width else height
                faces.forEach { f -> val b = f.boundingBox; output.put(JSONObject().put("x", b.left.toDouble() / displayWidth).put("y", b.top.toDouble() / displayHeight).put("w", b.width().toDouble() / displayWidth).put("h", b.height().toDouble() / displayHeight)) }
                val result = output.toString()
                store.edit().putString(id, result).apply()
                android.util.Log.i("EddyPhotoFaces", "Photo analysis completed")
                callback(id, result)
            } catch (e: Exception) { android.util.Log.w("EddyPhotoFaces", "Photo analysis failed: " + e.javaClass.simpleName); callback(id, "null") }
        }
    }
    fun close() { executor.shutdownNow(); detector.close() }
    fun prune(ids: Set<String>) { executor.execute { val edit = store.edit(); store.all.keys.filter { it !in ids }.forEach { edit.remove(it) }; edit.apply() } }
}
