package com.eddy.mobile

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URLEncoder
import java.text.Normalizer

/** Copies only the tree explicitly selected through Android's document picker. */
internal class FolderTransfer(
    private val context: Context,
    private val openRequest: (String) -> HttpURLConnection,
    private val progress: (JSONObject) -> Unit
) {
    private data class Entry(val uri: Uri, val name: String, val directory: Boolean, val bytes: Long?, val mime: String, val children: List<Entry>)
    @Volatile private var cancelled = false
    @Volatile private var request: HttpURLConnection? = null
    private var scanned = 0
    private var completed = 0
    private var total = 0
    private var transferred = 0L
    private var totalBytes = 0L
    private val visited = HashSet<String>()

    fun cancel() { cancelled = true; request?.disconnect() }
    private fun check() { if (cancelled || Thread.currentThread().isInterrupted) throw IOException("Envio cancelado.") }

    fun copy(tree: Uri, destination: String?): JSONObject {
        try {
            check()
            val rootId = DocumentsContract.getTreeDocumentId(tree)
            val rootUri = DocumentsContract.buildDocumentUriUsingTree(tree, rootId)
            val root = read(tree, rootUri, 0)
            if (!root.directory) throw IOException("Escolhe uma pasta.")
            val state = json("/api/family" + (destination?.let { "?parent=$it" } ?: ""))
            if (totalBytes > state.optLong("effectiveFreeBytes", 0)) throw IOException("O tablet não tem espaço livre suficiente para esta pasta.")
            total = scanned
            val names = HashSet<String>()
            for (key in listOf("files", "folders")) {
                val items = state.optJSONArray(key) ?: continue
                for (index in 0 until items.length()) names.add(items.getJSONObject(index).optString("name").lowercase(java.util.Locale.ROOT))
            }
            var rootName = root.name
            var suffix = 2
            while (rootName.lowercase(java.util.Locale.ROOT) in names) rootName = root.name.take(160) + " (${suffix++})"
            upload(root.copy(name = rootName), destination)
            return JSONObject().put("ok", true).put("files", completed).put("bytes", transferred).put("name", rootName)
        } catch (error: Exception) {
            return JSONObject().put("ok", false).put("cancelled", cancelled).put("files", completed)
                .put("message", if (cancelled) "Envio cancelado. Os $completed ficheiros já enviados foram conservados." else (error.message ?: "Não foi possível enviar a pasta.").take(250) + if (completed > 0) " Os $completed ficheiros já enviados foram conservados." else "")
        } finally { request?.disconnect(); request = null }
    }

    private fun read(tree: Uri, uri: Uri, depth: Int): Entry {
        check()
        if (depth > 32 || ++scanned > 10000) throw IOException("A pasta excede o limite de 10 000 itens ou 32 níveis.")
        val id = DocumentsContract.getDocumentId(uri)
        if (!visited.add(id)) throw IOException("A pasta contém uma referência repetida que não pode ser copiada.")
        val columns = arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE)
        val metadata = context.contentResolver.query(uri, columns, null, null, null)?.use { cursor ->
            if (!cursor.moveToFirst()) throw IOException("Não foi possível ler a pasta escolhida.")
            Triple(cursor.getString(0) ?: "", cursor.getString(1) ?: "application/octet-stream", if (cursor.isNull(2)) null else cursor.getLong(2))
        } ?: throw IOException("A pasta escolhida não está disponível.")
        val name = Normalizer.normalize(metadata.first, Normalizer.Form.NFC)
        if (name.isBlank() || name.length > 180 || name.any { it == '/' || it == '\\' || it.code < 32 }) throw IOException("Um dos nomes da pasta não é compatível com o tablet.")
        val directory = metadata.second == DocumentsContract.Document.MIME_TYPE_DIR
        if (!directory && metadata.third != null) {
            if (metadata.third!! < 0 || metadata.third!! > 8L * 1024 * 1024 * 1024) throw IOException("Um ficheiro excede o limite de 8 GB.")
            totalBytes = Math.addExact(totalBytes, metadata.third!!)
        }
        val children = ArrayList<Entry>()
        if (directory) {
            val childUri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, id)
            context.contentResolver.query(childUri, arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID), null, null, null)?.use { cursor ->
                while (cursor.moveToNext()) { check(); children.add(read(tree, DocumentsContract.buildDocumentUriUsingTree(tree, cursor.getString(0)), depth + 1)) }
            } ?: throw IOException("Não foi possível ler uma das subpastas.")
        }
        if (scanned % 40 == 0) progress(JSONObject().put("phase", "scanning").put("items", scanned))
        return Entry(uri, name, directory, metadata.third, metadata.second, children)
    }

    private fun upload(entry: Entry, parent: String?) {
        check()
        if (entry.directory) {
            val data = json("/api/family/folders", JSONObject().put("name", entry.name).put("parentId", parent ?: JSONObject.NULL))
            val folders = data.getJSONArray("folders")
            val id = (0 until folders.length()).map { folders.getJSONObject(it) }.firstOrNull { it.optString("name") == entry.name }?.getString("id")
                ?: throw IOException("O tablet não confirmou a pasta criada.")
            progress(JSONObject().put("phase", "uploading").put("name", entry.name).put("completed", completed).put("total", total))
            entry.children.forEach { upload(it, id) }
            return
        }
        val connection = openRequest("/api/family/files")
        request = connection
        try {
            connection.requestMethod = "POST"; connection.doOutput = true; connection.readTimeout = 60000
            connection.setRequestProperty("X-Eddy-Client", "android")
            connection.setRequestProperty("Content-Type", entry.mime.takeIf { it.matches(Regex("[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+")) } ?: "application/octet-stream")
            connection.setRequestProperty("X-File-Name", URLEncoder.encode(entry.name, "UTF-8").replace("+", "%20"))
            parent?.let { connection.setRequestProperty("X-Folder-Id", it) }
            if (entry.bytes != null) connection.setFixedLengthStreamingMode(entry.bytes) else connection.setChunkedStreamingMode(65536)
            var last = 0L
            var fileBytes = 0L
            context.contentResolver.openInputStream(entry.uri)?.use { input -> connection.outputStream.use { output ->
                val buffer = ByteArray(65536)
                while (true) {
                    check(); val count = input.read(buffer); if (count < 0) break
                    fileBytes += count
                    if (fileBytes > 8L * 1024 * 1024 * 1024) throw IOException("Um ficheiro excede o limite de 8 GB.")
                    output.write(buffer, 0, count)
                    if (android.os.SystemClock.elapsedRealtime() - last > 200) {
                        last = android.os.SystemClock.elapsedRealtime()
                        progress(JSONObject().put("phase", "uploading").put("name", entry.name).put("completed", completed).put("total", total).put("bytes", transferred + fileBytes).put("totalBytes", totalBytes))
                    }
                }
            } } ?: throw IOException("Não foi possível abrir um dos ficheiros.")
            response(connection)
            transferred += fileBytes; completed++
        } finally { connection.disconnect(); if (request === connection) request = null }
    }

    private fun json(path: String, body: JSONObject? = null): JSONObject {
        check()
        val connection = openRequest(path)
        request = connection
        try {
            if (body != null) {
                connection.requestMethod = "POST"; connection.doOutput = true
                connection.setRequestProperty("X-Eddy-Client", "android"); connection.setRequestProperty("Content-Type", "application/json")
                val bytes = body.toString().toByteArray(Charsets.UTF_8)
                connection.setFixedLengthStreamingMode(bytes.size)
                check(); connection.outputStream.use { it.write(bytes) }
            }
            return response(connection)
        } finally { connection.disconnect(); if (request === connection) request = null }
    }

    private fun response(connection: HttpURLConnection): JSONObject {
        check()
        val code = connection.responseCode
        val source = if (code in 200..299) connection.inputStream else connection.errorStream
        val bytes = ByteArrayOutputStream()
        source?.use { input ->
            val buffer = ByteArray(8192)
            while (true) { check(); val count = input.read(buffer); if (count < 0) break; if (bytes.size() + count > 2 * 1024 * 1024) throw IOException("O catálogo do tablet é demasiado grande."); bytes.write(buffer, 0, count) }
        }
        val data = runCatching { JSONObject(bytes.toString("UTF-8")) }.getOrElse { throw IOException("O tablet não confirmou a transferência.") }
        if (code !in 200..299) throw IOException(data.optString("error", "O tablet não aceitou o envio.").take(250))
        return data
    }
}
