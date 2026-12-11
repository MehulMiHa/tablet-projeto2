package com.eddy.mobile

import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Bitmap
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.os.PersistableBundle
import android.provider.DocumentsContract
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.HttpAuthHandler
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ImageView
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import android.widget.ProgressBar
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.FilterInputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.util.concurrent.Executors

class MobileActivity : ComponentActivity() {
    private data class Connection(val address: String, val user: String, val password: String, val tunnel: EmbeddedTunnel.Snapshot) {
        val origin get() = tunnel.origin
        val authorization get() = "Basic ${Base64.encodeToString("$user:$password".toByteArray(), Base64.NO_WRAP)}"
    }

    private val pageBackground = Color.WHITE
    private val panel = Color.rgb(242, 242, 242)
    private val primary = Color.rgb(22, 22, 22)
    private val textColor = Color.rgb(18, 18, 18)
    private val muted = Color.rgb(84, 84, 84)
    private var tabletViewerFullscreen = false
    private val worker = Executors.newFixedThreadPool(2)
    private lateinit var root: FrameLayout
    private val lifecycleHandler = Handler(Looper.getMainLooper())
    private var foreground = false
    @Volatile private var tunnelId = 0L
    private var waitingForTunnel = false
    private var connectWhenReady = false
    private var tunnelDeadline = 0L
    private var loginInProgress = false
    private var uploadInProgress = false
    private var sharedItems: List<Uri> = emptyList()


    private var authorizationDialog: AlertDialog? = null
    private var authorizationURL = ""
    private val stopTunnel = Runnable { releaseTunnel() }
    private val waitForTunnel = object : Runnable {
        override fun run() {
            if (!waitingForTunnel || !foreground || isFinishing || isDestroyed) return
            val snapshot = EmbeddedTunnel.snapshot(tunnelId)
            if (snapshot.id != tunnelId) return
            reconcileAuthorization(snapshot)
            authorizeButton.visibility = if (snapshot.state == "needs-login" && loginURL(snapshot.authURL) != null) View.VISIBLE else View.GONE
            if (snapshot.state == "running") {
                waitingForTunnel = false
                setConnectionState("A abrir a moldura…", loading = true)
                if (connectWhenReady && web == null) { connectWhenReady = false; connect() }
            } else if (snapshot.state == "needs-login") {
                val ready = loginURL(snapshot.authURL) != null
                setConnectionState(if (ready) "Autoriza este telemóvel a partir de outro dispositivo." else "A preparar o pedido de acesso…", loading = !ready, authorize = ready)
                if (ready && promptedAuthorizationURL != snapshot.authURL) {
                    promptedAuthorizationURL = snapshot.authURL
                    authorizeAccess()
                }
                tunnelDeadline = SystemClock.elapsedRealtime() + 45_000
                lifecycleHandler.postDelayed(this, 500)
            } else if (snapshot.state == "error" || snapshot.state == "stopped") {
                waitingForTunnel = false
                connectWhenReady = false
                setConnectionState("Não foi possível preparar a ligação privada. Confirma a Internet e tenta novamente.", retry = true)
            } else if (SystemClock.elapsedRealtime() >= tunnelDeadline) {
                waitingForTunnel = false
                connectWhenReady = false
                setConnectionState("A ligação privada demorou demasiado. Confirma a Internet e tenta novamente.", retry = true)
            } else lifecycleHandler.postDelayed(this, 400)
        }
    }
    private lateinit var status: TextView
    private lateinit var retryButton: Button
    private lateinit var authorizeButton: Button
    private lateinit var loadingIndicator: ProgressBar
    private var promptedAuthorizationURL = ""
    private var web: WebView? = null
    private var connection: Connection? = null
    @Volatile private var generation = 0
    private var pickFiles: ValueCallback<Array<Uri>>? = null
    private var networkCallbackRegistered = false
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = EmbeddedTunnel.networkChanged(tunnelId)
        override fun onLost(network: Network) = EmbeddedTunnel.networkChanged(tunnelId)
        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) = EmbeddedTunnel.networkChanged(tunnelId)
        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) = EmbeddedTunnel.networkChanged(tunnelId)
    }
    private val checkTunnel = object : Runnable {
        override fun run() {
            if (isFinishing || isDestroyed) return
            checkSessionTunnel()
            if (foreground || transferOrPickerActive()) lifecycleHandler.postDelayed(this, 1_000)
        }
    }

    private val callAudioManager by lazy { getSystemService(AudioManager::class.java) }
    private var audioModeBeforeCall: Int? = null
    private val callAudioDevices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<AudioDeviceInfo>) = selectCallAudioOutput()
        override fun onAudioDevicesRemoved(removedDevices: Array<AudioDeviceInfo>) = selectCallAudioOutput()
    }

    private fun selectCallAudioOutput() {
        if (audioModeBeforeCall == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
        val audio = callAudioManager
        val devices = audio.availableCommunicationDevices
        val preferred = listOf(
            AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_HEARING_AID, AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET
        ).firstNotNullOfOrNull { type -> devices.firstOrNull { it.type == type } }
        if (preferred != null && audio.communicationDevice?.id != preferred.id) {
            audio.setCommunicationDevice(preferred)
        }
    }

    private fun setCallAudio(enabled: Boolean) {
        if (enabled) {
            val audio = callAudioManager
            if (audioModeBeforeCall == null) {
                audioModeBeforeCall = audio.mode
                audio.registerAudioDeviceCallback(callAudioDevices, lifecycleHandler)
            }
            audio.mode = AudioManager.MODE_IN_COMMUNICATION
            selectCallAudioOutput()
        } else {
            val previousMode = audioModeBeforeCall ?: return
            audioModeBeforeCall = null
            val audio = callAudioManager
            audio.unregisterAudioDeviceCallback(callAudioDevices)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) audio.clearCommunicationDevice()
            if (audio.mode == AudioManager.MODE_IN_COMMUNICATION) audio.mode = previousMode
        }
    }

    private var callPermissionRequest: android.webkit.PermissionRequest? = null
    private val callPermission = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val request = callPermissionRequest
        callPermissionRequest = null
        if (request != null) {
            if (hasCallPermissions() && foreground) request.grant(callResources)
            else request.deny()
        }
    }

    private val callResources = arrayOf(
        android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE,
        android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE
    )
    private val callPermissions = arrayOf(android.Manifest.permission.CAMERA, android.Manifest.permission.RECORD_AUDIO)
    private fun hasCallPermissions() = callPermissions.all {
        androidx.core.content.ContextCompat.checkSelfPermission(this, it) == android.content.pm.PackageManager.PERMISSION_GRANTED
    }

    private val picker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val selection = result.data?.clipData
        val files = if (result.resultCode == Activity.RESULT_OK && selection != null) {
            Array(selection.itemCount) { index -> selection.getItemAt(index).uri }
        } else WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        pickFiles?.onReceiveValue(files?.filter { it.scheme == "content" }?.toTypedArray())
        pickFiles = null
        scheduleTunnelStop()
    }
    private val originalPhotoPicker = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { files ->
        if (files.isNotEmpty()) {
            sharedItems = files
            connection?.let { sendSharedPhotos(it) }
        }
        scheduleTunnelStop()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (android.os.Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)
        acceptTabletViewerKey(intent)
        acceptSharedIntent(intent)
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networkCallback)
        networkCallbackRegistered = true
        WindowCompat.setDecorFitsSystemWindows(window, false)
        root = FrameLayout(this).apply { setBackgroundColor(pageBackground) }
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = if (tabletViewerFullscreen) androidx.core.graphics.Insets.NONE else
                insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, keyboard.bottom))
            insets
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val view = web
                if (view == null) leaveEddy()
                else view.evaluateJavascript("window.EddyCloseOverlay && window.EddyCloseOverlay()") { closed ->
                    if (closed != "true") leaveEddy()
                }
            }
        })
        showConnection()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        acceptTabletViewerKey(intent)
        acceptSharedIntent(intent)
        connection?.let { sendSharedPhotos(it) }
    }

    private fun acceptTabletViewerKey(intent: Intent) {
        val key = intent.getStringExtra("eddy.tablet-view-key") ?: return
        intent.removeExtra("eddy.tablet-view-key")
        if (key.matches(Regex("[a-f0-9]{64}"))) {
            getSharedPreferences("eddy-tablet-view", MODE_PRIVATE).edit().putString("key", key).apply()
            web?.reload()
        }
    }

    @Suppress("DEPRECATION")
    private fun acceptSharedIntent(intent: Intent?) {
        if (intent == null) return
        val uris = when (intent.action) {
            Intent.ACTION_SEND -> listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
            Intent.ACTION_SEND_MULTIPLE -> intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)?.toList().orEmpty()
            else -> return
        }
        val attachments = intent.clipData?.let { clip -> (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri } }.orEmpty()
        val shared = (uris + attachments).filter { it.scheme == "content" }.distinct()
        if (shared.isNotEmpty()) sharedItems = shared
        intent.action = null
    }

    private fun sendSharedPhotos(target: Connection) {
        if (sharedItems.isEmpty() || uploadInProgress || isFinishing || isDestroyed) return
        val items = sharedItems
        sharedItems = emptyList()
        uploadInProgress = true
        val dialog = AlertDialog.Builder(this).setTitle("A enviar para o tablet…").setMessage("A preparar os ficheiros.").setCancelable(false).show()
        worker.execute {
            var sent = 0
            var duplicates = 0
            var sentMotion = 0
            var stillOnly = 0
            val failures = mutableListOf<String>()
            items.forEachIndexed { index, uri ->
                runOnUiThread { if (!isDestroyed) dialog.setMessage("A enviar ${index + 1} de ${items.size}…") }
                try {
                    val name = contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                        if (cursor.moveToFirst()) cursor.getString(0) else null
                    }?.take(180)?.replace(Regex("[\\\\/\\p{Cntrl}]"), "_")?.ifBlank { null } ?: "ficheiro-${index + 1}"
                    val videoOnly = contentResolver.getType(uri)?.startsWith("video/") == true || name.endsWith(".mp4", ignoreCase = true)
                    val motion = sharedPhotoMotion(uri)
                    if (videoOnly && motion == null) throw IOException("Não foi possível ler o vídeo MP4 ou excede 24 MB.")
                    android.util.Log.i("EddyMotion", "Partilha: vídeo individual=$videoOnly, vídeo incorporado=${motion != null && !videoOnly}")
                    if (motion == null) stillOnly++
                    val jpeg = if (videoOnly) sharedVideoCover(uri) else sharedPhotoJpeg(uri)
                    val length = jpeg.size + (motion?.size ?: 0)
                    val conn = request(target, "/api/frame/photos")
                    try {
                        conn.requestMethod = "POST"
                        conn.doOutput = true
                        conn.readTimeout = 60000
                        conn.setRequestProperty("X-Eddy-Client", "android")
                        conn.setRequestProperty("X-Photo-Name", java.net.URLEncoder.encode(name, "UTF-8").replace("+", "%20"))
                        conn.setRequestProperty("Content-Type", "image/jpeg")
                        if (motion != null) conn.setRequestProperty("X-Eddy-Still-Length", jpeg.size.toString())
                        conn.setFixedLengthStreamingMode(length)
                        conn.outputStream.use {
                            it.write(jpeg)
                            if (motion != null) it.write(motion)
                        }
                        val status = conn.responseCode
                        if (status !in 200..299) {
                            val reason = runCatching {
                                val response = conn.errorStream?.bufferedReader()?.use { it.readText() }.orEmpty()
                                JSONObject(response).optString("error").trim().take(240)
                            }.getOrDefault("")
                            throw IOException(reason.ifBlank { "O tablet recusou o ficheiro (HTTP $status)." })
                        }
                        val response = conn.inputStream.bufferedReader().use { it.readText() }
                        if (runCatching { JSONObject(response).optBoolean("duplicate") }.getOrDefault(false)) duplicates++ else {
                            sent++
                            if (motion != null) sentMotion++
                        }
                    } finally { conn.disconnect() }
                } catch (e: Exception) { failures.add("${index + 1}: ${e.message ?: "falha no envio"}") }
            }
            runOnUiThread {
                uploadInProgress = false
                if (!isDestroyed && !isFinishing) {
                    dialog.dismiss()
                    val result = AlertDialog.Builder(this)
                        .setTitle(if (failures.isNotEmpty()) "Envio incompleto" else if (duplicates > 0 && sent == 0) "Já estava guardado" else "Enviado!")
                        .setMessage(buildString {
                            append("$sent de ${items.size} enviados.")
                            if (sentMotion > 0) append("\n$sentMotion com movimento.")
                            if (duplicates > 0) append("\n$duplicates já existiam na Moldura.")
                            if (stillOnly > 0) append("\n\n$stillOnly sem vídeo detetado. Se alguma for uma foto em movimento, escolhe o ficheiro original.")
                            if (failures.isNotEmpty()) append("\n\n" + failures.joinToString("\n"))
                        })
                        .setPositiveButton("OK", null)
                    if (stillOnly > 0) result.setNeutralButton("Escolher original") { _, _ ->
                        originalPhotoPicker.launch(arrayOf("image/*", "video/mp4"))
                    }
                    result.show()
                    web?.reload()
                }
                scheduleTunnelStop()
            }
        }
    }

    private fun sharedPhotoMotion(uri: Uri): ByteArray? {
        // Samsung and Google motion photos append ISO BMFF video to the still image.
        val limit = 64 * 1024 * 1024
        val data = contentResolver.openInputStream(uri)?.use { input ->
            val output = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(65536)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                if (output.size() + count > limit) return null
                output.write(buffer, 0, count)
            }
            output.toByteArray()
        } ?: return null
        fun type(at: Int) = String(data, at, 4, Charsets.US_ASCII)
        val bytes = java.nio.ByteBuffer.wrap(data)
        var bestStart = 0
        var bestLength = 0
        for (start in 0 until data.size - 16) {
            if (data[start + 4] != 'f'.code.toByte() || type(start + 4) != "ftyp") continue
            val first = bytes.getInt(start)
            if (first !in 16..256 || first > data.size - start) continue
            var end = start + first
            var movie = false
            var media = false
            while (end <= data.size - 8) {
                val box = type(end + 4)
                if (box.any { it !in ' '..'~' }) break
                val shortSize = Integer.toUnsignedLong(bytes.getInt(end))
                val header = if (shortSize == 1L) 16 else 8
                if (end > data.size - header) break
                val size = if (header == 16) bytes.getLong(end + 8) else shortSize
                if (size < header || size > data.size - end) break
                movie = movie || box == "moov"
                media = media || box == "mdat"
                end += size.toInt()
            }
            val length = end - start
            if (movie && media && length in (bestLength + 1)..(24 * 1024 * 1024)) {
                bestStart = start
                bestLength = length
            }
        }
        if (bestLength > 0) return data.copyOfRange(bestStart, bestStart + bestLength)
        return null
    }

    private fun sharedVideoCover(uri: Uri): ByteArray {
        val retriever = android.media.MediaMetadataRetriever()
        try {
            retriever.setDataSource(this, uri)
            val frame = retriever.getFrameAtTime(0, android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                ?: throw IOException("Não foi possível criar a capa do vídeo.")
            val scale = minOf(1.0, 2048.0 / maxOf(frame.width, frame.height))
            val cover = Bitmap.createScaledBitmap(frame, maxOf(1, (frame.width * scale).toInt()),
                maxOf(1, (frame.height * scale).toInt()), true)
            try { return encodeSharedJpeg(cover) }
            finally {
                if (cover !== frame) cover.recycle()
                frame.recycle()
            }
        } finally { retriever.release() }
    }

    private fun sharedPhotoJpeg(uri: Uri): ByteArray {
        val bitmap = if (android.os.Build.VERSION.SDK_INT >= 28) {
            val source = android.graphics.ImageDecoder.createSource(contentResolver, uri)
            android.graphics.ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
                decoder.allocator = android.graphics.ImageDecoder.ALLOCATOR_SOFTWARE
                val factor = minOf(1.0, 2048.0 / maxOf(info.size.width, info.size.height))
                decoder.setTargetSize(maxOf(1, (info.size.width * factor).toInt()), maxOf(1, (info.size.height * factor).toInt()))
            }
        } else {
            val options = android.graphics.BitmapFactory.Options().apply { inSampleSize = 2 }
            contentResolver.openInputStream(uri)?.use { android.graphics.BitmapFactory.decodeStream(it, null, options) } ?: throw IOException("Não foi possível abrir a imagem.")
        }
        try { return encodeSharedJpeg(bitmap) } finally { bitmap.recycle() }
    }

    private fun encodeSharedJpeg(bitmap: Bitmap): ByteArray {
        for (quality in listOf(86, 72, 55)) {
            val out = java.io.ByteArrayOutputStream()
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, quality, out)) throw IOException("Não foi possível preparar a foto.")
            if (out.size() <= 8 * 1024 * 1024) return out.toByteArray()
        }
        throw IOException("A fotografia é demasiado grande.")
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density + .5f).toInt()

    private fun rounded(color: Int, radius: Int = 16) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radius).toFloat()
    }

    private fun LinearLayout.label(copy: String, size: Float, color: Int, gap: Int, bold: Boolean = false): TextView {
        val label = TextView(this@MobileActivity).apply {
            text = copy
            textSize = size
            setTextColor(color)
            if (bold) typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        }
        addView(label, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(gap) })
        return label
    }

    private fun LinearLayout.action(copy: String, prominent: Boolean, action: () -> Unit): Button {
        val button = Button(this@MobileActivity).apply {
            text = copy
            isAllCaps = false
            textSize = 16f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            stateListAnimator = null
            setTextColor(if (prominent) pageBackground else primary)
            background = rounded(if (prominent) primary else panel)
            setOnClickListener { action() }
        }
        addView(button, LinearLayout.LayoutParams(-1, dp(52)).apply { topMargin = dp(12) })
        return button
    }

    private fun configuredAddress(): String? = HomeAccess.read(this)?.address
    private fun configured(): Boolean = configuredAddress() != null

    private fun configureHomeAccess() {
        val fields = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(12), dp(24), 0)
        }
        fun field(label: String, type: Int) = android.widget.EditText(this).apply {
            hint = label
            inputType = type
            setSingleLine()
            fields.addView(this)
        }
        val text = android.text.InputType.TYPE_CLASS_TEXT
        val address = field("Endereço privado do tablet", text or android.text.InputType.TYPE_TEXT_VARIATION_URI)
        val user = field("Utilizador", text)
        val password = field("Palavra-passe", text or android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD)
        HomeAccess.read(this)?.let { address.setText(it.address); user.setText(it.user) }
        val dialog = AlertDialog.Builder(this).setTitle("Configurar acesso à Eddy").setView(fields)
            .setNegativeButton("Cancelar", null).setPositiveButton("Guardar", null).create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val host = parseAddress(address.text.toString().trim())
                val account = user.text.toString().trim()
                val secret = password.text.toString()
                when {
                    host == null -> address.error = "Endereço privado inválido."
                    account !in setOf("eddy", "familia") -> user.error = "Usa eddy ou familia."
                    secret.isEmpty() -> password.error = "Indica a palavra-passe."
                    !HomeAccess.save(this, HomeAccess(host, account, secret)) -> password.error = "Não foi possível guardar o acesso."
                    else -> {
                        dialog.dismiss()
                        waitingForTunnel = false
                        showConnection()
                        beginTunnel(connectAfter = true)
                    }
                }
            }
        }
        dialog.show()
    }

    private fun setConnectionState(message: String, loading: Boolean = false, retry: Boolean = false, authorize: Boolean = false) {
        status.text = message
        loadingIndicator.visibility = if (loading) View.VISIBLE else View.GONE
        retryButton.visibility = if (retry && configured()) View.VISIBLE else View.GONE
        authorizeButton.visibility = if (authorize) View.VISIBLE else View.GONE
    }

    private fun showConnection(message: String = "") {
        generation++
        closeAuthorization()
        loginInProgress = false
        closeWeb()
        val scroll = ScrollView(this).apply { isFillViewport = true }
        val stack = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(34), dp(36), dp(34), dp(36))
        }
        scroll.addView(stack, FrameLayout.LayoutParams(-1, -2))
        root.removeAllViews()
        root.addView(scroll, FrameLayout.LayoutParams(-1, -1))
        val icon = ImageView(this).apply {
            setImageDrawable(applicationInfo.loadIcon(packageManager))
            contentDescription = null
        }
        stack.addView(icon, LinearLayout.LayoutParams(dp(92), dp(92)).apply { gravity = Gravity.CENTER_HORIZONTAL })
        loadingIndicator = ProgressBar(this).apply { indeterminateTintList = ColorStateList.valueOf(primary) }
        stack.addView(loadingIndicator, LinearLayout.LayoutParams(dp(30), dp(30)).apply { gravity = Gravity.CENTER_HORIZONTAL; topMargin = dp(32) })
        status = stack.label("", 16f, muted, 24).apply {
            gravity = Gravity.CENTER
            setLineSpacing(dp(4).toFloat(), 1f)
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        authorizeButton = stack.action("Autorizar acesso privado", true, ::authorizeAccess).apply { visibility = View.GONE }
        retryButton = stack.action("Tentar novamente", false, ::connect).apply { visibility = View.GONE }
        stack.action("Configurar acesso", false, ::configureHomeAccess)
        if (configured()) setConnectionState(message.ifEmpty { "A preparar a ligação privada…" }, loading = message.isEmpty(), retry = message.isNotEmpty())
        else setConnectionState("Esta instalação precisa de ser configurada.")
        stack.isFocusableInTouchMode = true
        stack.requestFocus()
        scheduleTunnelStop()
    }

    private fun transferOrPickerActive(): Boolean =
        pickFiles != null || uploadInProgress

    private fun leaveEddy() {
        // Keep the activity and its transfers alive when leaving with Back.
        if (transferOrPickerActive()) moveTaskToBack(true) else finish()
    }

    private fun beginTunnel(connectAfter: Boolean) {
        if (!foreground || isFinishing || isDestroyed) return
        lifecycleHandler.removeCallbacks(stopTunnel)
        connectWhenReady = connectWhenReady || connectAfter
        if (web != null && connection?.let(::connectionTunnelAvailable) == true) return
        val address = configuredAddress()
        if (!configured() || address == null) {
            setConnectionState("Esta instalação precisa de ser configurada.")
            return
        }
        if (!waitingForTunnel) {
            closeAuthorization()
            promptedAuthorizationURL = ""
            tunnelId = EmbeddedTunnel.start(applicationContext, address)
            waitingForTunnel = true
            tunnelDeadline = SystemClock.elapsedRealtime() + 45_000
            setConnectionState("A estabelecer a ligação privada…", loading = true)
        }
        lifecycleHandler.removeCallbacks(waitForTunnel)
        lifecycleHandler.post(waitForTunnel)
    }

    private fun startPresence() {
        if (EddyPresenceService.running || !foreground) return
        val device = getSharedPreferences("eddy-device", MODE_PRIVATE)
        if (device.getString("name", "").isNullOrBlank() || device.getBoolean("presencePaused", false)) return
        androidx.core.content.ContextCompat.startForegroundService(this, Intent(this, EddyPresenceService::class.java))
    }

    private fun scheduleTunnelStop() {
        lifecycleHandler.removeCallbacks(stopTunnel)
        if (!foreground && !transferOrPickerActive()) lifecycleHandler.postDelayed(stopTunnel, 3_000)
    }

    private fun releaseTunnel() {
        if (foreground || transferOrPickerActive()) return
        if (FamilyBridgeService.running || EddyPresenceService.running) return
        waitingForTunnel = false
        connectWhenReady = false
        lifecycleHandler.removeCallbacks(waitForTunnel)
        closeAuthorization()
        if (web != null) showConnection("A ligação privada volta a ligar quando abrires a Eddy.")
        else {
            generation++
            loginInProgress = false
            if (::status.isInitialized) setConnectionState("A ligação privada volta a ligar quando abrires a Eddy.")
        }
        lifecycleHandler.removeCallbacks(stopTunnel)
        // The only HTTP destination in this process is the private loopback proxy.
        EmbeddedTunnel.stop(tunnelId)
        lifecycleHandler.removeCallbacks(checkTunnel)
    }

    private fun loginURL(raw: String): Uri? = try {
        Uri.parse(raw).takeIf { it.scheme == "https" && it.host == "login.tailscale.com" &&
            it.port in listOf(-1, 443) && it.userInfo == null && it.fragment == null }
    } catch (_: Exception) { null }

    private fun authorizeAccess() {
        val snapshot = EmbeddedTunnel.snapshot(tunnelId)
        val uri = loginURL(snapshot.authURL) ?: return
        if (snapshot.id != tunnelId || snapshot.state != "needs-login") return
        if (authorizationDialog?.isShowing == true && authorizationURL == uri.toString()) return
        closeAuthorization()
        val link = uri.toString()
        val qr = try {
            val matrix = QRCodeWriter().encode(link, BarcodeFormat.QR_CODE, 512, 512,
                mapOf(EncodeHintType.MARGIN to 4, EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M))
            val pixels = IntArray(512 * 512) { index -> if (matrix[index % 512, index / 512]) Color.BLACK else Color.WHITE }
            Bitmap.createBitmap(pixels, 512, 512, Bitmap.Config.ARGB_8888)
        } catch (_: Exception) {
            status.text = "Não foi possível preparar o pedido de acesso. Tenta novamente."
            return
        }
        val contents = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(8), dp(24), dp(8))
        }
        contents.label("Lê este código com outro telemóvel ou abre a ligação num computador. Autoriza o acesso com a conta da família nesse dispositivo.", 15f, muted, 0)
        val image = ImageView(this).apply {
            setImageBitmap(qr)
            adjustViewBounds = true
            scaleType = ImageView.ScaleType.FIT_CENTER
            setBackgroundColor(Color.WHITE)
            contentDescription = "Código QR para autorizar este telemóvel noutro dispositivo"
        }
        contents.addView(image, LinearLayout.LayoutParams(-1, dp(250)).apply { topMargin = dp(18) })
        contents.label("Mantém a Eddy aberta enquanto autorizas o acesso no outro dispositivo. O pedido fecha automaticamente quando estiver concluído.", 14f, muted, 16)
        contents.label("Pedido de acesso", 13f, primary, 16, true)
        val linkLabel = contents.label(link, 13f, textColor, 6).apply {
            setTextIsSelectable(true)
        }
        val scroll = ScrollView(this).apply { addView(contents) }
        val dialog = AlertDialog.Builder(this)
            .setTitle("Autorizar noutro dispositivo")
            .setView(scroll)
            .setPositiveButton("Fechar", null)
            .setNeutralButton("Copiar ligação") { _, _ -> }
            .create()
        dialog.setOnDismissListener {
            image.setImageDrawable(null)
            linkLabel.text = ""
            if (authorizationDialog === dialog) { authorizationDialog = null; authorizationURL = "" }
        }
        authorizationURL = link
        authorizationDialog = dialog
        dialog.setCanceledOnTouchOutside(false)
        dialog.show()
        dialog.window?.setBackgroundDrawable(rounded(panel, 24))
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setTextColor(primary)
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL).apply {
            setTextColor(primary)
            setOnClickListener {
                val active = EmbeddedTunnel.snapshot(tunnelId)
                if (active.id != tunnelId || active.state != "needs-login" || active.authURL != link) { closeAuthorization(); return@setOnClickListener }
                val clip = ClipData.newPlainText("Pedido de acesso Eddy", link).apply {
                    description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
                }
                getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
                Toast.makeText(this@MobileActivity, "Ligação copiada.", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun reconcileAuthorization(snapshot: EmbeddedTunnel.Snapshot) {
        if (authorizationDialog != null && (snapshot.id != tunnelId || snapshot.state != "needs-login" || snapshot.authURL != authorizationURL)) closeAuthorization()
    }

    private fun closeAuthorization() {
        authorizationDialog?.dismiss()
        authorizationDialog = null
        authorizationURL = ""
    }

    private fun parseAddress(input: String): String? {
        val uri = Uri.parse(if (input.startsWith("http://")) input else "http://$input")
        val host = uri.host ?: return null
        val parts = host.split('.')
        if (parts.size != 4 || parts.any { !it.matches(Regex("[0-9]{1,3}")) || it.toInt() !in 0..255 }) return null
        if (parts[0] != "100" || parts[1].toInt() !in 64..127 || uri.userInfo != null ||
            uri.port !in listOf(-1, 8787) || uri.query != null || uri.fragment != null || !uri.path.isNullOrEmpty() && uri.path != "/") return null
        return parts.joinToString(".") { it.toInt().toString() }
    }

    private fun connectionTunnelAvailable(target: Connection): Boolean = EmbeddedTunnel.available(target.tunnel)

    private fun checkSessionTunnel() {
        reconcileAuthorization(EmbeddedTunnel.snapshot(tunnelId))
        val current = connection ?: return
        if (!isFinishing && !isDestroyed && web != null && !connectionTunnelAvailable(current)) {
            showConnection("A ligação privada foi interrompida.")
            if (foreground) beginTunnel(connectAfter = true)
        }
    }

    override fun onResume() {
        super.onResume()
        web?.onResume()
        EmbeddedTunnel.networkChanged(tunnelId)
        checkSessionTunnel()
    }

    override fun onStart() {
        super.onStart()
        foreground = true
        getSharedPreferences("eddy-device", MODE_PRIVATE).edit().remove("presencePaused").apply()
        lifecycleHandler.removeCallbacks(stopTunnel)
        beginTunnel(connectAfter = true)
        lifecycleHandler.removeCallbacks(checkTunnel)
        lifecycleHandler.post(checkTunnel)
    }

    override fun onStop() {
        foreground = false
        setCallAudio(false)
        setTabletViewerFullscreen(false)
        web?.evaluateJavascript("window.dispatchEvent(new Event('eddy:mobile-background'))", null)
        // Playback stops on leaving; uploads continue until their completion callback releases the tunnel.
        web?.evaluateJavascript("document.querySelectorAll('audio,video').forEach(function(media){media.pause();})", null)
        web?.onPause()
        scheduleTunnelStop()
        super.onStop()
    }

    private fun setTabletViewerFullscreen(enabled: Boolean) {
        tabletViewerFullscreen = enabled
        val controller = WindowCompat.getInsetsController(window, root)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (enabled) controller.hide(WindowInsetsCompat.Type.systemBars())
        else controller.show(WindowInsetsCompat.Type.systemBars())
        ViewCompat.requestApplyInsets(root)
    }

    private fun connect() {
        if (loginInProgress || !foreground) return
        val address = configuredAddress()
        if (!configured() || address == null) { setConnectionState("Esta instalação precisa de ser configurada."); return }
        val snapshot = EmbeddedTunnel.snapshot(tunnelId)
        if (snapshot.target == address && snapshot.state == "needs-login") {
            connectWhenReady = true
            authorizeAccess()
            return
        }
        if (snapshot.target != address || snapshot.state != "running" || !EmbeddedTunnel.available(snapshot)) {
            if (snapshot.target != address) waitingForTunnel = false
            beginTunnel(connectAfter = true)
            return
        }
        val access = HomeAccess.read(this) ?: return
        val candidate = Connection(address, access.user, access.password, snapshot)
        val session = ++generation
        loginInProgress = true
        setConnectionState("A abrir a Eddy…", loading = true)
        worker.execute {
            val error = try {
                val request = request(candidate, "/api/session")
                try {
                    when (request.responseCode) {
                        200 -> {
                            val role = request.inputStream.bufferedReader().use { JSONObject(it.readLine()).optString("role") }
                            if (role in listOf("owner", "family")) null else "A Eddy do tablet precisa de ser atualizada."
                        }
                        401, 403 -> "Esta instalação precisa de atualizar o acesso à família."
                        404 -> "A Eddy do tablet precisa de ser atualizada."
                        429 -> "Demasiadas tentativas. Aguarda 30 segundos e volta a tentar."
                        else -> "A Eddy do tablet ainda está a iniciar."
                    }
                } finally { request.disconnect() }
            } catch (_: Exception) { "O tablet não respondeu. Confirma se está ligado à Internet e tenta novamente." }
            runOnUiThread {
                if (session != generation || isFinishing || isDestroyed) return@runOnUiThread
                loginInProgress = false
                if (error != null || !connectionTunnelAvailable(candidate)) {
                    setConnectionState(error ?: "A ligação privada mudou. Tenta novamente para retomar.", retry = true)
                } else {
                    connection = candidate
                    showWeb(candidate)
                    androidx.core.content.ContextCompat.startForegroundService(this, Intent(this, FamilyBridgeService::class.java).putExtra("tunnelId", tunnelId))
                    sendSharedPhotos(candidate)
                }
            }
        }
    }

    private fun request(target: Connection, path: String): HttpURLConnection {
        if (!connectionTunnelAvailable(target) || !path.startsWith("/") || path.startsWith("//")) throw IOException("A ligação privada mudou.")
        return (URL(target.origin + path).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
            useCaches = false
            instanceFollowRedirects = false
            connectTimeout = 7000
            readTimeout = 15000
            setRequestProperty("Authorization", target.authorization)
            setRequestProperty("X-Eddy-Tunnel-Key", target.tunnel.token)
        }
    }

    private fun allowed(uri: Uri, target: Connection): Boolean =
        uri.scheme == "http" && uri.host == "127.0.0.1" && uri.port == Uri.parse(target.origin).port && uri.userInfo == null

    @SuppressLint("SetJavaScriptEnabled")
    private fun showWeb(target: Connection) {
        val session = ++generation
        val view = WebView(this)
        web = view
        view.visibility = View.INVISIBLE
        view.setBackgroundColor(pageBackground)
        view.settings.apply {
            cacheMode = WebSettings.LOAD_NO_CACHE
            offscreenPreRaster = true
            javaScriptEnabled = true
            mediaPlaybackRequiresUserGesture = false
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false)
        view.addJavascriptInterface(object {
            @JavascriptInterface fun authorization(): String = if (session == generation && view === web) target.authorization else ""
            @JavascriptInterface fun tunnelHeader(): String = if (session == generation && view === web && connectionTunnelAvailable(target)) target.tunnel.token else ""

            @JavascriptInterface fun molduraOnly(): Boolean = session == generation && view === web
            @JavascriptInterface fun pageReady() = runOnUiThread {
                if (session != generation || view !== web) return@runOnUiThread
                startPresence()
                view.postVisualStateCallback(session.toLong(), object : WebView.VisualStateCallback() {
                    override fun onComplete(requestId: Long) {
                        if (session != generation || view !== web) return
                        for (index in root.childCount - 1 downTo 0) {
                            if (root.getChildAt(index) !== view) root.removeViewAt(index)
                        }
                        view.visibility = View.VISIBLE
                    }
                })
            }
            @JavascriptInterface fun tabletViewerKey(): String =
                if (session == generation && view === web) getSharedPreferences("eddy-tablet-view", MODE_PRIVATE).getString("key", "").orEmpty() else ""
            @JavascriptInterface fun callAudioActive(enabled: Boolean) = runOnUiThread {
                if (session == generation && view === web && (!enabled || foreground)) setCallAudio(enabled)
            }

            @JavascriptInterface fun saveTabletPairing(key: String): Boolean {
                return session == generation && view === web && key.matches(Regex("[a-f0-9]{64}")) &&
                    getSharedPreferences("eddy-tablet-view", MODE_PRIVATE).edit().putString("key", key).commit()
            }

            @JavascriptInterface fun callRelayPort(): Int =
                if (session == generation && view === web) EmbeddedTunnel.callRelayPort(tunnelId, target.authorization, tabletViewerKey()) else 0

            @JavascriptInterface fun deviceName(): String =
                if (session == generation && view === web)
                    getSharedPreferences("eddy-device", MODE_PRIVATE).getString("name", "").orEmpty()
                else ""

            @JavascriptInterface fun setInitialDeviceName(value: String): String {
                if (session != generation || view !== web) return ""
                val name = value.trim().take(40)
                val preferences = getSharedPreferences("eddy-device", MODE_PRIVATE)
                synchronized(preferences) {
                    val existing = preferences.getString("name", "").orEmpty()
                    if (existing.isNotEmpty()) return existing
                    if (name.isEmpty() || !preferences.edit().putString("name", name).commit()) return ""
                    runOnUiThread { startPresence() }
                    return name
                }
            }

            @JavascriptInterface fun tabletViewerFullscreen(enabled: Boolean) = runOnUiThread {
                if (session == generation && view === web && (!enabled || foreground)) setTabletViewerFullscreen(enabled)
            }

            @JavascriptInterface fun uploadState(active: Boolean) = runOnUiThread {
                if (session == generation && view === web) {
                    uploadInProgress = active
                    scheduleTunnelStop()
                }
            }

        }, "EddyMobile")
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                !allowed(request.url, target) || request.url.path != "/"

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                if (request.url.path.orEmpty().startsWith("/api/family")) return WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                if (!allowed(request.url, target) || !connectionTunnelAvailable(target) || session != generation) {
                    runOnUiThread { if (session == generation) checkSessionTunnel() }
                    return WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                }
                if (request.method != "GET" && request.method != "HEAD") return null
                // Supply this connection's account for every image and API read, including after changing accounts.
                return try {
                    val query = request.url.encodedQuery?.let { "?$it" }.orEmpty()
                    val response = request(target, request.url.encodedPath.orEmpty() + query)
                    response.requestMethod = request.method
                    request.requestHeaders.entries.firstOrNull { it.key.equals("Range", ignoreCase = true) }?.value?.let {
                        response.setRequestProperty("Range", it)
                    }
                    val code = response.responseCode
                    val contentType = response.contentType?.substringBefore(';') ?: "application/octet-stream"
                    val headers = response.headerFields.filterKeys { it != null }.mapValues { it.value.joinToString(", ") }
                    val bytes = if (request.method == "HEAD") ByteArrayInputStream(ByteArray(0))
                        else if (code < 400) response.inputStream else response.errorStream ?: ByteArrayInputStream(ByteArray(0))
                    val stream = object : FilterInputStream(bytes) {
                        override fun close() { try { super.close() } finally { response.disconnect() } }
                    }
                    val encoding = if (contentType.startsWith("text/") || contentType.contains("json") || contentType.contains("javascript")) "UTF-8" else null
                    WebResourceResponse(contentType, encoding, code, response.responseMessage ?: "Response", headers, stream)
                } catch (_: Exception) {
                    WebResourceResponse("text/plain", "UTF-8", 503, "Unavailable", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                }
            }

            override fun onReceivedHttpAuthRequest(view: WebView, handler: HttpAuthHandler, host: String, realm: String) {
                val knownHost = host == "127.0.0.1" || host == "127.0.0.1:${Uri.parse(target.origin).port}"
                if (session == generation && knownHost && realm == "Eddy" && connectionTunnelAvailable(target) && handler.useHttpAuthUsernamePassword()) {
                    handler.proceed(target.user, target.password)
                } else handler.cancel()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame && session == generation) showConnection("Perdeu-se a ligação ao tablet.")
            }

            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                if (request.isForMainFrame && session == generation) showConnection("Volta a ligar ao Eddy para abrir os ficheiros.")
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (session == generation) showConnection("A página fechou. Volta a ligar ao tablet.")
                return true
            }
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: android.webkit.PermissionRequest) {
                val origin = request.origin
                val expected = Uri.parse(target.origin)
                if (session != generation || view !== web || !foreground ||
                    origin.scheme != expected.scheme || origin.host != expected.host || origin.port != expected.port ||
                    request.resources.toSet() != callResources.toSet()) {
                    request.deny()
                } else if (hasCallPermissions()) {
                    request.grant(callResources)
                } else if (callPermissionRequest == null) {
                    callPermissionRequest = request
                    callPermission.launch(callPermissions)
                } else request.deny()
            }

            override fun onPermissionRequestCanceled(request: android.webkit.PermissionRequest) {
                if (callPermissionRequest === request) callPermissionRequest = null
            }

            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                pickFiles?.onReceiveValue(null)
                pickFiles = callback
                val intent = params.createIntent().apply { addCategory(Intent.CATEGORY_OPENABLE) }
                try { picker.launch(intent) }
                catch (_: Exception) { callback.onReceiveValue(null); pickFiles = null }
                return true
            }
        }
        root.addView(view, FrameLayout.LayoutParams(-1, -1))
        view.loadUrl(target.origin + "/", mapOf("Authorization" to target.authorization, "X-Eddy-Tunnel-Key" to target.tunnel.token))
        lifecycleHandler.postDelayed({
            if (session == generation && view === web && view.visibility != View.VISIBLE) {
                showConnection("A página não abriu. Tenta novamente.")
            }
        }, 15000)
    }

    private fun closeWeb() {
        setCallAudio(false)
        callPermissionRequest?.deny()
        callPermissionRequest = null
        pickFiles?.onReceiveValue(null)
        pickFiles = null
        uploadInProgress = false
        val view = web ?: return
        web = null
        (view.parent as? ViewGroup)?.removeView(view)
        view.removeJavascriptInterface("EddyMobile")
        view.destroy()
    }

    override fun onDestroy() {
        generation++
        closeAuthorization()
        lifecycleHandler.removeCallbacksAndMessages(null)
        if (networkCallbackRegistered) {
            getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networkCallback)
            networkCallbackRegistered = false
        }
        closeWeb()
        worker.shutdownNow()
        if (!isChangingConfigurations && !FamilyBridgeService.running && !EddyPresenceService.running) {
            EmbeddedTunnel.stop(tunnelId)
        }
        super.onDestroy()
    }
}
