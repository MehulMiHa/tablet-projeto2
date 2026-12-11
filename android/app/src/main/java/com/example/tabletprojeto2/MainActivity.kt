package com.example.tabletprojeto2

import android.Manifest
import android.annotation.SuppressLint
import android.annotation.TargetApi
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Color
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebViewRenderProcess
import android.webkit.WebViewRenderProcessClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.FileNotFoundException
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors

class MainActivity : ComponentActivity() {
    private val handler = Handler(Looper.getMainLooper())
    private val preferences by lazy { getSharedPreferences("eddy-display", MODE_PRIVATE) }
    private lateinit var container: FrameLayout
    private var webView: WebView? = null
    @Volatile private var resumed = false
    private var charging = true
    private var batteryPercent = -1
    private var dimmed = false
    @Volatile private var emergencyBrightness = false
    private var receiverRegistered = false
    private var rendererFailures = 0
    private var pendingCamera: PermissionRequest? = null
    private var flushScheduled = false
    private var persistedAlerts = "[]"
    private var recoveryClock: TextView? = null
    private var recoveryContent: LinearLayout? = null
    private lateinit var serverWatchdog: LocalServerWatchdog
    private lateinit var assistantVoice: EddyVoiceController
    private val assistantWorker = Executors.newSingleThreadExecutor()
    private val liveVoiceWorker = Executors.newSingleThreadExecutor()
    private val liveVoiceLock = Any()
    private var liveVoiceUpload: LiveVoiceUpload? = null

    private fun offerLiveVoice(pcm: ByteArray) = synchronized(liveVoiceLock) {
        val upload = liveVoiceUpload ?: LiveVoiceUpload(liveVoiceWorker, voiceSession).also { liveVoiceUpload = it }
        upload.offer(pcm)
    }

    private fun cancelLiveVoice() = synchronized(liveVoiceLock) {
        liveVoiceUpload?.cancel()
        liveVoiceUpload = null
    }
    private val photoFaces by lazy { PhotoFaces(applicationContext) }
    @Volatile private var voiceSession = ""
    @Volatile private var assistantTurn = 0L
    @Volatile private var assistantRequest: HttpURLConnection? = null
    @Volatile private var assistantEnabled = false
    @Volatile private var eddyEnabled = true
    @Volatile private var assistantMuted = false
    @Volatile private var assistantSuspended = false
    @Volatile private var generation = 0L
    @Volatile private var trustedPage = false
    @Volatile private var destroyed = false
    @Volatile private var snapshot = "{}"

    private val persistSnapshot = Runnable {
        flushScheduled = false
        preferences.edit().putString(SNAPSHOT_KEY, snapshot).apply()
        persistedAlerts = snapshotAlerts(snapshot).toString()
    }
    private val stableRenderer = Runnable { rendererFailures = 0 }
    private val retryPanel = Runnable { if (!destroyed && resumed) createWebView() }
    private val stalledRenderer = Runnable {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) terminateRenderer()
    }
    private val tickRecovery = object : Runnable {
        override fun run() {
            recoveryClock?.text = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date())
            if (!destroyed && recoveryClock != null) {
                container.translationX = ((System.currentTimeMillis() / 60_000) % 5 - 2).toFloat()
                handler.postDelayed(this, 30_000)
            }
        }
    }
    private var occupancyEnabled = true
    private var occupancyState = "off"
    private var occupancyCount: Int? = null
    private val occupancy by lazy {
        RoomOccupancy(this) { count, status -> handler.post {
            if (!destroyed) {
                if (!occupancyEnabled && status != "off") return@post
                occupancyCount = count
                occupancyState = if (status in listOf("reset", "entry", "exit")) "active" else status
                if (status == "error") handler.postDelayed({
                    if (!destroyed && resumed && occupancyEnabled && occupancyState == "error") startOccupancy()
                }, 3000)
                webView?.evaluateJavascript("window.dispatchEvent(new CustomEvent('eddy:occupancy',{detail:{reset:${status == "reset"},direction:${if (status == "entry") 1 else if (status == "exit") -1 else 0}}}));", null)
            }
        } }
    }
    private val occupancyPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted && occupancyEnabled) { if (resumed) startOccupancy() }
        else {
            occupancyState = "permission"
            webView?.evaluateJavascript("window.dispatchEvent(new Event('eddy:occupancy'));", null)
        }
    }

    private var videoCall = false

    private fun startOccupancy() {
        if (videoCall) return
        val angle = when (windowManager.defaultDisplay.rotation) {
            android.view.Surface.ROTATION_90 -> 90
            android.view.Surface.ROTATION_180 -> 180
            android.view.Surface.ROTATION_270 -> 270
            else -> 0
        }
        occupancy.configure(
            preferences.getInt("occupancyCalibrationLeftPercent", 10),
            preferences.getInt("occupancyCalibrationRightPercent", 40),
            preferences.getInt("occupancyCalibrationThreshold", 9)
        )
        occupancy.start(angle, false)
    }

    private val cameraPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val request = pendingCamera
        pendingCamera = null
        if (request != null) {
            if (granted && trustedPage && !destroyed) request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
            else request.deny()
        }
    }
    private val microphonePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted && !destroyed && assistantEnabled) assistantVoice.setEnabled(eddyEnabled && !assistantMuted)
        else {
            assistantEnabled = false
            preferences.edit().putBoolean("assistantEnabled", false).apply()
            publishAssistant(JSONObject().put("type", "error").put("state", "permission").put("message", "Autoriza o microfone para chamar o Eddy."))
        }
        publishAssistantSettings()
    }
    private val outage = PowerOutageDetector()
    private var powerInputs: Pair<Boolean, Boolean>? = null
    private var blackoutView: View? = null
    private var outageAlarmVolume: Int? = null
    private val powerConnectivity by lazy { getSystemService(android.net.ConnectivityManager::class.java) }
    private val powerNetworkCallback = object : android.net.ConnectivityManager.NetworkCallback() {
        override fun onLost(network: android.net.Network) { handler.post { observePower() } }
        override fun onCapabilitiesChanged(network: android.net.Network, capabilities: android.net.NetworkCapabilities) {
            handler.post { observePower() }
        }
    }
    private val powerMonitor = object : Runnable {
        override fun run() {
            if (destroyed) return
            observePower()
            handler.postDelayed(this, 1000)
        }
    }

    private fun observePower() {
        if (destroyed) return
        @Suppress("DEPRECATION")
        val connected = powerConnectivity.allNetworks.any { network ->
            val capabilities = powerConnectivity.getNetworkCapabilities(network)
            capabilities != null && capabilities.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_NOT_VPN) &&
                capabilities.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
                (capabilities.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) ||
                    capabilities.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET))
        }
        val battery = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return
        val hasMains = battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0
        val inputs = hasMains to connected
        if (powerInputs == inputs) return
        powerInputs = inputs
        Log.i("EddyPower", "charging=$hasMains network=$connected")
        val previous = outage.active
        if (outage.update(hasMains, connected, SystemClock.elapsedRealtime()) == previous) return
        Log.i("EddyPower", "outageActive=${outage.active}")
        if (outage.active) {
            if (EddyTvAccessibility.isViewing()) {
                EddyTvAccessibility.stop()
                startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
            }
            if (::container.isInitialized && blackoutView == null) {
                blackoutView = View(this).apply {
                    setBackgroundColor(android.graphics.Color.BLACK)
                    isClickable = true
                    container.addView(this, FrameLayout.LayoutParams(-1, -1))
                }
            }
        } else {
            clearPowerBlackout()
            restoreOutageAlarmVolume()
        }
        publishPowerOutage()
    }

    private fun clearPowerBlackout() {
        blackoutView?.let { container.removeView(it) }
        blackoutView = null
    }

    private fun restoreOutageAlarmVolume() {
        val previous = outageAlarmVolume ?: return
        outageAlarmVolume = null
        val audio = getSystemService(android.media.AudioManager::class.java)
        runCatching { audio.setStreamVolume(android.media.AudioManager.STREAM_ALARM, previous, 0) }
    }

    private fun publishPowerOutage() = evaluate("window.eddyPowerOutage?.(${outage.active})")

    private val batteryWorker = Executors.newSingleThreadExecutor()
    private val batteryReport = object : Runnable {
        override fun run() {
            if (destroyed) return
            val manager = getSystemService(BatteryManager::class.java)
            val level = manager.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
            val plugged = manager.isCharging || registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
                ?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)?.let { it != 0 } == true
            if (level in 0..100) batteryWorker.execute {
                runCatching {
                    val connection = URL("http://127.0.0.1:3000/api/assistant/tablet-status")
                        .openConnection(Proxy.NO_PROXY) as HttpURLConnection
                    try {
                        connection.connectTimeout = 2000
                        connection.readTimeout = 2000
                        connection.requestMethod = "POST"
                        connection.doOutput = true
                        connection.setRequestProperty("Content-Type", "application/json")
                        connection.outputStream.use {
                            it.write(JSONObject().put("percent", level).put("charging", plugged).toString().toByteArray())
                        }
                        connection.inputStream.close()
                    } finally { connection.disconnect() }
                }
            }
            handler.postDelayed(this, 30000)
        }
    }

    private val batteryReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == Intent.ACTION_BATTERY_CHANGED) {
                charging = intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0
                val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, 0)
                if (level in 0..scale && scale > 0) batteryPercent = (100 * level + scale / 2) / scale
                observePower()
                publishPowerOutage()
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        occupancyEnabled = preferences.getBoolean("occupancyManualEnabled", true)
        // Remove the separate web profile used by the retired Spotify player.
        val retiredProfile = java.io.File(applicationInfo.dataDir, "app_webview_spotify")
        deleteSharedPreferences("spotify-playback")
        if (retiredProfile.isDirectory) Thread({
            if (!retiredProfile.deleteRecursively()) Log.w(TAG, "Unable to remove retired web profile")
        }, "eddy-web-profile-cleanup").start()
        snapshot = preferences.getString(SNAPSHOT_KEY, "{}") ?: "{}"
        persistedAlerts = snapshotAlerts(snapshot).toString()
        container = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        setContentView(container)
        configureWindow()
        assistantEnabled = preferences.getBoolean("assistantEnabled", false)
        eddyEnabled = preferences.getBoolean("eddyEnabled", true)
        assistantMuted = preferences.getBoolean("assistantMuted", false)
        assistantVoice = EddyVoiceController(applicationContext, { event ->
            publishAssistant(event)
        }, ::transcribeAssistant, ::offerLiveVoice, ::cancelLiveVoice)
        if (eddyEnabled && assistantEnabled && !assistantMuted && ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) assistantVoice.setEnabled(true)
        handler.post(batteryReport)
        powerConnectivity.registerNetworkCallback(
            android.net.NetworkRequest.Builder().addCapability(android.net.NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build(),
            powerNetworkCallback
        )
        handler.post(powerMonitor)
        ContextCompat.registerReceiver(this, batteryReceiver, IntentFilter(Intent.ACTION_BATTERY_CHANGED), ContextCompat.RECEIVER_NOT_EXPORTED)
        receiverRegistered = true
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = evaluate("window.dispatchEvent(new Event('eddy:back'))")
        })
        serverWatchdog = LocalServerWatchdog(applicationContext)
        serverWatchdog.start()
        createWebView()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        EddyTvAccessibility.eddyResumed()
        restoreTvMediaVolume()
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        configureWindow()
        EddyKiosk.enter(this)
        if (!emergencyBrightness && !assistantSuspended) assistantVoice.onResume()
        if (webView == null) createWebView() else webView?.onResume()
        if (occupancyEnabled) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) startOccupancy()
            else if (!preferences.getBoolean("occupancyPermissionAsked", false)) {
                preferences.edit().putBoolean("occupancyPermissionAsked", true).apply()
                occupancyPermission.launch(Manifest.permission.CAMERA)
            } else occupancyState = "permission"
        }
        applyBrightness()
        publishPowerOutage()
    }

    override fun onPause() {
        resumed = false
        cancelLiveVoice()
        assistantTurn++
        assistantRequest?.disconnect()
        videoCall = false
        assistantVoice.suspendCapture(false)
        occupancy.stop()
        assistantVoice.onPause()
        pendingCamera?.deny()
        pendingCamera = null
        webView?.onPause()
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        window.attributes = window.attributes.apply { screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE }
        super.onPause()
    }

    internal fun detachTvControls(): View? {
        val view = webView ?: return null
        if (destroyed || resumed || !trustedPage || view.parent !== container) return null
        container.removeView(view)
        view.onResume()
        return view
    }

    internal fun showDemoStage() {
        webView?.evaluateJavascript("window.EddyAssistant?.roomDemoLine({type:'room-demo-start'});", null)
    }

    internal fun showDemoSpeech(clip: String, duration: Int) {
        val labels = mapOf(
            "preparar" to "Vou preparar tudo para a demonstração.",
            "painel" to "Já encontrei a televisão. Vou abrir a ligação.",
            "quase" to "Está quase! Estou à espera da imagem.",
            "comecar" to "Ok, vamos começar.",
            "opening" to "Vou mostrar-te o que consigo fazer.",
            "tv" to "Quem é que desligou tudo?",
            "falhou" to "A preparação da demonstração das funcionalidades falhou."
        )
        val label = JSONObject.quote(labels[clip] ?: return)
        webView?.evaluateJavascript("window.EddyAssistant?.roomDemoLine({type:'room-demo-line',text:$label,external:true,levels:Array.from({length:${duration.coerceAtLeast(0)}/40},(_,i)=>0.12+0.38*Math.abs(Math.sin(i*1.17)))});", null)
    }

    internal fun showTvControls() {
        webView?.evaluateJavascript("window.dispatchEvent(new Event('eddy:tv-controls-open'));", null)
    }

    internal fun showTvAnnouncement(text: String, label: String) {
        assistantVoice.tvAnnouncement = true
        val detail = JSONObject().put("text", text).put("label", label)
        webView?.evaluateJavascript("window.dispatchEvent(new CustomEvent('eddy:tv-announcement',{detail:$detail}));", null)
    }

    internal fun stopTvAnnouncement() {
        assistantVoice.tvAnnouncement = false
        assistantVoice.cancel()
        webView?.evaluateJavascript("window.dispatchEvent(new Event('eddy:tv-announcement-closed'));", null)
    }

    internal fun restoreTvControls(view: View) {
        if (destroyed || view !== webView) return
        container.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        webView?.evaluateJavascript("window.dispatchEvent(new Event('eddy:tv-controls-closed'));", null)
        if (!resumed) webView?.onPause()
    }

    private fun restoreTvMediaVolume() {
        val previous = preferences.getInt("tvPreviousMediaVolume", -1)
        if (previous < 0) return
        val audio = getSystemService(android.media.AudioManager::class.java)
        audio.setStreamVolume(android.media.AudioManager.STREAM_MUSIC, previous, 0)
        preferences.edit().remove("tvPreviousMediaVolume").apply()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) configureWindow()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (resumed) EddyKiosk.enter(this)
        if (intent.getBooleanExtra("clock-demo", false)) handler.postDelayed({
            if (resumed) evaluate("window.dispatchEvent(new Event('eddy:demo-clock-wake'))")
        }, 500)
    }

    private val pioneerRadio = PioneerRadio()
    private val pioneerRequest = java.util.concurrent.atomic.AtomicInteger()
    private val pioneerWorker = java.util.concurrent.Executors.newSingleThreadExecutor()

    override fun onDestroy() {
        EddyTvAccessibility.stop()
        stopPioneerOnWorker()
        occupancy.close()
        pioneerWorker.shutdown()
        destroyed = true
        trustedPage = false
        generation++
        handler.removeCallbacksAndMessages(null)
        powerConnectivity.unregisterNetworkCallback(powerNetworkCallback)
        restoreOutageAlarmVolume()
        assistantVoice.close()
        cancelLiveVoice()
        assistantTurn++
        assistantRequest?.disconnect()
        batteryWorker.shutdownNow()
        assistantWorker.shutdownNow()
        liveVoiceWorker.shutdownNow()
        photoFaces.close()
        serverWatchdog.close()
        pendingCamera?.deny()
        pendingCamera = null
        if (receiverRegistered) unregisterReceiver(batteryReceiver)
        persistSnapshot.run()
        webView?.let { disposeWebView(it) }
        super.onDestroy()
    }

    private fun configureWindow() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
    }

    internal fun keepAssistantAvailableOnTv() {
        if (!destroyed && !emergencyBrightness && !assistantSuspended) assistantVoice.onResume()
    }

    private fun assistantAvailable() = resumed || EddyTvAccessibility.isViewing()

    private fun publishAssistant(event: JSONObject) {
        if (!destroyed) evaluate("window.dispatchEvent(new CustomEvent('eddy:assistant-native',{detail:$event}))")
    }

    private fun publishAssistantSettings() = publishAssistant(JSONObject().put("type", "settings")
        .put("eddyEnabled", eddyEnabled)
        .put("enabled", assistantEnabled).put("microphoneEnabled", assistantEnabled && !assistantMuted).put("muted", assistantMuted)
        .put("microphoneGranted", ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED))

    private fun setAssistantEnabled(value: Boolean) {
        if (!value) cancelAssistantTurn()
        assistantEnabled = value
        preferences.edit().putBoolean("assistantEnabled", value).apply()
        if (eddyEnabled && value && ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            microphonePermission.launch(Manifest.permission.RECORD_AUDIO)
        } else assistantVoice.setEnabled(eddyEnabled && value && !assistantMuted)
        if (emergencyBrightness || assistantSuspended) assistantVoice.onPause()
        publishAssistantSettings()
    }

    private fun setMicrophoneEnabled(value: Boolean) {
        if (value && assistantMuted) {
            assistantMuted = false
            preferences.edit().putBoolean("assistantMuted", false).apply()
        }
        setAssistantEnabled(value)
    }

    private fun cancelAssistantTurn() {
        cancelLiveVoice()
        assistantTurn++
        assistantRequest?.disconnect()
        assistantVoice.cancel()
    }

    private fun suspendAssistant(value: Boolean) {
        if (assistantSuspended == value) return
        assistantSuspended = value
        if (value) { cancelAssistantTurn(); assistantVoice.onPause() }
        else if (assistantAvailable() && !emergencyBrightness) assistantVoice.onResume()
    }

    private fun transcribeAssistant(audio: ByteArray) {
        if (destroyed || !assistantAvailable() || !eddyEnabled || !assistantEnabled || assistantMuted || assistantSuspended || emergencyBrightness || !trustedPage) return
        val upload = synchronized(liveVoiceLock) { liveVoiceUpload.also { liveVoiceUpload = null } }
        val turn = ++assistantTurn
        val page = generation
        fun current(): Boolean = !destroyed && assistantAvailable() && eddyEnabled && assistantEnabled && !assistantMuted && !assistantSuspended && !emergencyBrightness && trustedPage && page == generation && turn == assistantTurn
        assistantWorker.execute {
            var connection: HttpURLConnection? = null
            try {
                if (!current()) return@execute
                val live = try { upload?.finish() } finally { upload?.cancel() }
                if (!current()) return@execute
                if (live != null) {
                    handler.post { if (current()) publishVoiceTranscript(live) }
                    return@execute
                }
                connection = URL("http://127.0.0.1:3000/api/assistant/transcribe").openConnection(Proxy.NO_PROXY) as HttpURLConnection
                assistantRequest = connection
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.instanceFollowRedirects = false
                connection.connectTimeout = 5_000
                connection.readTimeout = 45_000
                connection.setRequestProperty("Content-Type", "audio/wav")
                if (upload != null) connection.setRequestProperty("X-Eddy-Skip-Live", "1")
                connection.setRequestProperty("X-Eddy-Session", voiceSession)
                connection.setFixedLengthStreamingMode(audio.size)
                if (!current()) return@execute
                connection.outputStream.use { it.write(audio) }
                val successful = connection.responseCode == 200
                val stream = if (successful) connection.inputStream else connection.errorStream
                val body = stream?.use { source ->
                    val output = ByteArrayOutputStream()
                    val buffer = ByteArray(4096)
                    while (true) {
                        val count = source.read(buffer)
                        if (count < 0) break
                        if (output.size() + count > 65536) throw java.io.IOException("Assistant response too large")
                        output.write(buffer, 0, count)
                    }
                    output.toString("UTF-8")
                }.orEmpty()
                val reply = try { JSONObject(body) } catch (_: JSONException) { JSONObject() }
                handler.post {
                    if (!current()) return@post
                    val text = reply.optString("text").take(4000).trim()
                    if (successful && text.isNotEmpty()) {
                        publishVoiceTranscript(reply)
                    } else publishAssistant(JSONObject().put("type", "error").put("state", "transcription")
                        .put("message", reply.optString("error", "Não consegui perceber o pedido. Tenta novamente.").take(300)))
                }
            } catch (_: Exception) {
                handler.post {
                    if (current()) publishAssistant(JSONObject()
                        .put("type", "error").put("state", "transcription").put("message", "Não consegui perceber o pedido. Confirma a ligação e tenta novamente."))
                }
            } finally {
                if (assistantRequest === connection) assistantRequest = null
                connection?.disconnect()
            }
        }
    }

    private fun publishVoiceTranscript(reply: JSONObject) {
        val text = reply.optString("text").take(4000).trim()
        evaluate("window.dispatchEvent(new CustomEvent('eddy:voice-transcript',{detail:{text:${JSONObject.quote(text)},audioTurn:${JSONObject.quote(reply.optString("audioTurn"))}}}))")
    }

    private fun stopSpeech() { assistantVoice.cancel() }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView() {
        if (destroyed) return
        handler.removeCallbacks(retryPanel)
        handler.removeCallbacks(tickRecovery)
        handler.removeCallbacks(stalledRenderer)
        webView?.let { disposeWebView(it) }
        recoveryClock = null
        recoveryContent = null
        container.setOnClickListener(null)
        container.isClickable = false
        container.removeAllViews()
        container.translationX = 0f
        generation++
        val currentGeneration = generation
        val view = WebView(this)
        webView = view
        view.setBackgroundColor(Color.BLACK)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = false
        }
        view.isHorizontalScrollBarEnabled = false
        view.isVerticalScrollBarEnabled = false
        view.addJavascriptInterface(AndroidBridge(currentGeneration), "AndroidSync")
        view.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                if (request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                    if (videoCall && trustedPage && isTrustedOrigin(request.origin) &&
                        ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED &&
                        ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE, PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                    } else request.deny()
                    return
                }

                if (!isTrustedOrigin(request.origin) || !trustedPage || !request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) {
                    request.deny()
                } else if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                } else {
                    pendingCamera?.deny()
                    pendingCamera = request
                    cameraPermission.launch(Manifest.permission.CAMERA)
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                if (pendingCamera === request) pendingCamera = null
            }
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = !isPanelNavigation(request.url)

            @Deprecated("Used by older WebView providers")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean = !isPanelNavigation(Uri.parse(url))

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                if (!request.isForMainFrame && request.method == "GET" &&
                    (isOrbitalStream(request.url) || isEddyAntena1Stream(request.url.toString()))) return null
                if (!isTrustedOrigin(request.url)) return emptyResponse(403, "Forbidden")
                if (request.url.path?.startsWith("/api/") == true) return null
                return bundledAsset(request.url)
            }

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                if (currentGeneration == generation) {
                    cancelAssistantTurn()
                    suspendAssistant(false)
                    stopSpeech()
                    trustedPage = isPanelNavigation(Uri.parse(url))
                    setEmergencyBrightnessOverride(false)
                }
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (currentGeneration != generation || !isPanelNavigation(Uri.parse(url))) return
                trustedPage = true
                publishPowerOutage()
                publishAssistantSettings()
                view.evaluateJavascript("window.dispatchEvent(new Event('eddy:panel-ready'));", null)
                handler.removeCallbacks(stableRenderer)
                handler.postDelayed(stableRenderer, 120_000)
                Log.i(TAG, "Panel loaded, generation $currentGeneration")
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame && currentGeneration == generation) {
                    Log.w(TAG, "Main frame failed with code ${error.errorCode}")
                    handler.post { if (view === webView) recoverView(view, false) }
                }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                Log.w(TAG, "Renderer exited, crashed=${detail.didCrash()}, generation=$currentGeneration")
                preferences.edit().putLong("lastRendererExitAt", System.currentTimeMillis())
                    .putInt("rendererExitCount", preferences.getInt("rendererExitCount", 0) + 1).apply()
                recoverView(view, true)
                return true
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) configureRendererWatchdog(view)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        container.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        view.loadUrl(PANEL_URL)
        if (!resumed) view.onPause()
    }

    private fun recoverView(failedView: WebView, rendererGone: Boolean) {
        val current = failedView === webView
        disposeWebView(failedView, rendererGone)
        if (!current || destroyed) return
        handler.removeCallbacks(stableRenderer)
        handler.removeCallbacks(stalledRenderer)
        rendererFailures++
        showRecovery()
        val delay = minOf(30_000L, 1_000L shl minOf(rendererFailures - 1, 5))
        handler.removeCallbacks(retryPanel)
        handler.postDelayed(retryPanel, delay)
    }

    private fun stopPioneerOnWorker() {
        pioneerRequest.incrementAndGet()
        if (!pioneerWorker.isShutdown) pioneerWorker.execute { pioneerRadio.stop() }
    }

    private fun disposeWebView(view: WebView, rendererGone: Boolean = false) {
        if (rendererGone) stopPioneerOnWorker()
        if (view === webView) {
            trustedPage = false
            webView = null
            stopSpeech()
            setEmergencyBrightnessOverride(false)
        }
        if (!rendererGone) view.removeJavascriptInterface("AndroidSync")
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    @TargetApi(Build.VERSION_CODES.Q)
    private fun configureRendererWatchdog(view: WebView) {
        view.webViewRenderProcessClient = object : WebViewRenderProcessClient() {
            override fun onRenderProcessUnresponsive(view: WebView, renderer: WebViewRenderProcess?) {
                if (view === webView && !handler.hasCallbacks(stalledRenderer)) {
                    handler.postDelayed(stalledRenderer, 20_000)
                }
            }

            override fun onRenderProcessResponsive(view: WebView, renderer: WebViewRenderProcess?) {
                if (view === webView) handler.removeCallbacks(stalledRenderer)
            }
        }
    }

    @TargetApi(Build.VERSION_CODES.Q)
    private fun terminateRenderer() {
        Log.w(TAG, "Recovering an unresponsive renderer")
        webView?.webViewRenderProcess?.terminate()
    }

    private fun showRecovery() {
        container.removeAllViews()
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(40, 40, 40, 40)
        }
        val clock = TextView(this).apply {
            textSize = 64f
            setTextColor(Color.rgb(170, 175, 180))
            gravity = Gravity.CENTER
        }
        val warning = TextView(this).apply {
            textSize = 22f
            setTextColor(Color.rgb(180, 132, 65))
            gravity = Gravity.CENTER
            text = cachedWarning()
            setPadding(0, 24, 0, 24)
        }
        val message = TextView(this).apply {
            text = "A recuperar o painel…"
            textSize = 16f
            setTextColor(Color.rgb(125, 132, 140))
            gravity = Gravity.CENTER
            setPadding(0, 24, 0, 24)
        }
        layout.addView(clock)
        layout.addView(warning)
        layout.addView(message)
        container.setOnClickListener {
            rendererFailures = 0
            createWebView()
        }
        container.addView(layout, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        recoveryClock = clock
        recoveryContent = layout
        applyBrightness()
        tickRecovery.run()
    }



    private fun evaluate(script: String) {
        if (trustedPage && !destroyed) webView?.evaluateJavascript(script, null)
    }

    private fun applyBrightness() {
        recoveryContent?.visibility = if (dimmed) View.INVISIBLE else View.VISIBLE
        if (resumed) window.attributes = window.attributes.apply {
            screenBrightness = when {
                emergencyBrightness -> WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_FULL
                dimmed -> 0.06f
                else -> WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
            }
        }
    }

    private fun setEmergencyBrightnessOverride(value: Boolean) {
        if (emergencyBrightness == value) return
        emergencyBrightness = value
        Log.i("EddyPower", "emergencyBrightness=$value")
        if (::assistantVoice.isInitialized) {
            if (value) { cancelAssistantTurn(); assistantVoice.onPause() }
            else if (resumed && !assistantSuspended) assistantVoice.onResume()
        }
        applyBrightness()
    }

    private fun isTrustedOrigin(uri: Uri): Boolean = uri.scheme == "http" && uri.host == "127.0.0.1" && uri.port == 3000 && uri.userInfo == null
    private fun isPanelNavigation(uri: Uri): Boolean = isTrustedOrigin(uri) && (uri.path == "/" || uri.path == "/index.html")
    private fun isOrbitalStream(uri: Uri): Boolean = isEddyOrbitalStream(uri.toString())

    private fun bundledAsset(uri: Uri): WebResourceResponse {
        val path = uri.path ?: return emptyResponse(404, "Not Found")
        if (path.split('/').any { it == ".." || it == "." } || path.contains('\\')) return emptyResponse(403, "Forbidden")
        val asset = when {
            path == "/" || path == "/index.html" -> "web/index.html"
            path.startsWith("/assets/") -> "web$path"
            else -> return emptyResponse(404, "Not Found")
        }
        return try {
            val mimeType = when (path.substringAfterLast('.').lowercase(Locale.ROOT)) {
                "css" -> "text/css"
                "js" -> "application/javascript"
                "json" -> "application/json"
                "svg" -> "image/svg+xml"
                "png" -> "image/png"
                "jpg", "jpeg" -> "image/jpeg"
                "webp" -> "image/webp"
                "woff2" -> "font/woff2"
                "woff" -> "font/woff"
                "ttf" -> "font/ttf"
                "otf" -> "font/otf"
                else -> "text/html"
            }
            val encoding = if (mimeType.startsWith("text/") || mimeType.contains("javascript") || mimeType.contains("json") || mimeType.contains("svg")) "UTF-8" else null
            WebResourceResponse(mimeType, encoding, assets.open(asset)).apply {
                responseHeaders = mapOf(
                    "Cache-Control" to "no-store",
                    "X-Content-Type-Options" to "nosniff",
                    "Content-Security-Policy" to "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https://streaming-live.rtp.pt/liveradio/antena180a/; media-src 'self' blob: https://ec2.yesstreaming.net:3025/stream https://streaming-live.rtp.pt/liveradio/antena180a/; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'"
                )
            }
        } catch (_: FileNotFoundException) {
            emptyResponse(404, "Not Found")
        }
    }

    private fun emptyResponse(code: Int, reason: String) = WebResourceResponse(
        "text/plain", "UTF-8", code, reason, mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(ByteArray(0))
    )

    private fun snapshotAlerts(json: String): JSONArray {
        return try {
            val parsed = JSONObject(json)
            val state = parsed.optJSONObject("state") ?: parsed
            state.optJSONArray("alerts") ?: state.optJSONObject("robot")?.optJSONArray("alerts") ?: JSONArray()
        } catch (_: JSONException) { JSONArray() }
    }

    private fun cachedWarning(): String {
        val alerts = snapshotAlerts(snapshot)
        val titles = mutableListOf<String>()
        for (index in 0 until alerts.length()) {
            val title = alerts.optJSONObject(index)?.optString("title", "") ?: ""
            if (title.isNotBlank()) titles.add(title.take(160))
        }
        return if (titles.isEmpty()) "" else titles.distinct().joinToString("\n") + "\nÚltimo estado confirmado"
    }

    private inner class AndroidBridge(private val pageGeneration: Long) {
        private fun active(): Boolean = !destroyed && trustedPage && pageGeneration == generation

        @JavascriptInterface
        fun playPioneerRadio(station: String, volume: Double, request: Int) {
            if (!active() || !volume.isFinite()) return
            val operation = pioneerRequest.incrementAndGet()
            pioneerWorker.execute {
                val success = active() && operation == pioneerRequest.get() &&
                    pioneerRadio.play(station, volume) { operation != pioneerRequest.get() }
                handler.post {
                    if (active()) webView?.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('eddy:pioneer-radio',{detail:{request:$request,success:$success}}));", null
                    )
                }
            }
        }

        @JavascriptInterface
        fun stopPioneerRadio(request: Int) {
            if (!active()) return
            val operation = pioneerRequest.incrementAndGet()
            pioneerWorker.execute {
                if (operation != pioneerRequest.get()) return@execute
                val success = pioneerRadio.stop()
                handler.post {
                    if (active()) webView?.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('eddy:pioneer-stop',{detail:{request:$request,success:$success}}));", null
                    )
                }
            }
        }

        @JavascriptInterface
        fun getPioneerRadioVolume(request: Int) {
            if (!active()) return
            pioneerWorker.execute {
                if (!active()) return@execute
                val volume = pioneerRadio.readVolume()
                handler.post {
                    if (active()) webView?.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('eddy:pioneer-volume',{detail:{request:$request,volume:$volume}}));", null
                    )
                }
            }
        }

        @JavascriptInterface
        fun setPioneerRadioVolume(volume: Double) {
            if (active() && volume.isFinite()) pioneerWorker.execute { pioneerRadio.volume(volume) }
        }

        @JavascriptInterface
        fun occupancyStatus(): String = if (active()) JSONObject()
            .put("enabled", occupancyEnabled).put("status", occupancyState).put("count", occupancyCount ?: JSONObject.NULL).toString() else "{}"

        @JavascriptInterface
        fun setOccupancy(enabled: Boolean) {
            if (!active()) return
            handler.post {
                if (!active() || !resumed || occupancyEnabled == enabled) return@post
                occupancyEnabled = enabled
                preferences.edit().putBoolean("occupancyManualEnabled", enabled).apply()
                if (!enabled) occupancy.stop()
                else if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) startOccupancy()
                else occupancyPermission.launch(Manifest.permission.CAMERA)
            }
        }

        @JavascriptInterface
        fun configureOccupancy(left: Int, right: Int, threshold: Int) {
            if (active() && left in 5..80 && right in 20..95 && right - left >= 10 && threshold in 2..30) {
                preferences.edit().putInt("occupancyCalibrationLeftPercent", left).putInt("occupancyCalibrationRightPercent", right)
                    .putInt("occupancyCalibrationThreshold", threshold).apply()
                occupancy.configure(left, right, threshold)
            }
        }

        @JavascriptInterface
        fun occupancyTouch() { if (active() && occupancyEnabled) occupancy.touch() }

        @JavascriptInterface
        fun occupancyDebug(enabled: Boolean) { if (active()) occupancy.debugging = enabled }

        @JavascriptInterface
        fun occupancyDiagnostics(): String = if (active() && occupancy.debugging) occupancy.diagnostics else "{}"

        @JavascriptInterface
        fun occupancyCaptureBackground() {
            if (active() && occupancyEnabled && occupancy.debugging) occupancy.captureEmptyBackground()
        }

        @JavascriptInterface
        fun occupancyPreview(): String = if (active() && occupancy.debugging) occupancy.preview else ""

        @JavascriptInterface
        fun resetOccupancy() {
            if (active()) handler.post { if (occupancyState == "active") occupancy.resetEmpty() }
        }

        @JavascriptInterface
        fun analysePhotoFaces(id: String) {
            if (!active()) return
            photoFaces.request(id) { photoId, faces ->
                handler.post {
                    if (active()) webView?.evaluateJavascript("window.dispatchEvent(new CustomEvent('eddy:photo-faces',{detail:{id:${JSONObject.quote(photoId)},faces:$faces}}));", null)
                }
            }
        }

        @JavascriptInterface
        fun prunePhotoFaces(ids: String) {
            if (!active() || ids.length > 400000) return
            try {
                val list = JSONArray(ids)
                val valid = (0 until list.length()).mapNotNull { list.optString(it).takeIf { id -> id.matches(Regex("[a-f0-9]{32}")) } }.toSet()
                photoFaces.prune(valid)
            } catch (_: JSONException) { }
        }

        @JavascriptInterface
        fun getAssistantSettings(): String = if (active()) JSONObject()
            .put("eddyEnabled", eddyEnabled)
            .put("enabled", assistantEnabled).put("microphoneEnabled", assistantEnabled && !assistantMuted).put("muted", assistantMuted)
            .put("microphoneGranted", ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED).toString() else "{}"

        @JavascriptInterface
        fun assistantSetEnabled(value: Boolean) { if (active()) handler.post { if (active()) setAssistantEnabled(value) } }

        @JavascriptInterface
        fun assistantSetMicrophoneEnabled(value: Boolean) { if (active()) handler.post { if (active()) setMicrophoneEnabled(value) } }

        @JavascriptInterface
        fun setEddyEnabled(value: Boolean) {
            if (active()) handler.post {
                if (!active() || eddyEnabled == value) return@post
                eddyEnabled = value
                preferences.edit().putBoolean("eddyEnabled", value).apply()
                if (!value) cancelAssistantTurn()
                assistantVoice.setEnabled(value && assistantEnabled && !assistantMuted &&
                    ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
                publishAssistantSettings()
            }
        }

        @JavascriptInterface
        fun assistantSession(id: String) { if (active()) voiceSession = id.take(36) }
        @JavascriptInterface
        fun assistantStartListening() { if (active()) handler.post { if (active() && eddyEnabled && !assistantSuspended && !emergencyBrightness && !assistantMuted) assistantVoice.beginListening() } }

        @JavascriptInterface
        fun assistantSpeakLive(text: String, speechId: String) {
            if (active()) handler.post {
                if (active() && eddyEnabled && !assistantMuted && !assistantSuspended && !emergencyBrightness) {
                    assistantVoice.speak(text, speechId = speechId.take(36))
                }
            }
        }

        @JavascriptInterface
        fun assistantSpeak(text: String) { if (active()) handler.post { if (active() && eddyEnabled && !assistantMuted && !assistantSuspended && !emergencyBrightness) assistantVoice.speak(text) } }

        @JavascriptInterface
        fun videoCallActive(enabled: Boolean) {
            if (active()) handler.post {
                if (!active()) return@post
                videoCall = enabled
                assistantVoice.suspendCapture(enabled)
                if (enabled) occupancy.stop()
                else if (occupancyEnabled && resumed) startOccupancy()
            }
        }

        @JavascriptInterface
        fun announceVideoCall(id: String, name: String) {
            if (active()) handler.post {
                if (!active() || !videoCall) return@post
                val done = {
                    evaluate("window.dispatchEvent(new CustomEvent('eddy:call-announced',{detail:" + JSONObject.quote(id) + "}))")
                }
                if (resumed && eddyEnabled && !assistantMuted && !emergencyBrightness) {
                    assistantVoice.speak("Estou a receber uma chamada de " + name.take(40) + "… Vou atender.", announcement = true, speed = 0.9f, onComplete = done)
                } else done()
            }
        }

        @JavascriptInterface
        fun assistantSmartThingsAnnouncement(text: String) {
            if (active()) handler.post {
                if (active() && assistantAvailable() && eddyEnabled && !assistantMuted && !emergencyBrightness) {
                    assistantVoice.speak(text.take(250), announcement = true)
                }
            }
        }

        @JavascriptInterface
        fun assistantAnnounce(text: String) {
            if (!active()) return
            handler.post {
                if (active() && assistantAvailable() && eddyEnabled && !assistantMuted && !assistantSuspended && !emergencyBrightness && !dimmed) {
                    assistantVoice.speak(text.take(250), announcement = true)
                }
            }
        }

        @JavascriptInterface
        fun assistantWaterReminder(text: String) {
            if (active()) handler.post {
                if (active() && resumed && eddyEnabled && !assistantSuspended && !emergencyBrightness && !dimmed) {
                    assistantVoice.speak(text.take(250), announcement = true)
                }
            }
        }

        @JavascriptInterface
        fun prioritizeEddyOnTv() {
            if (active()) handler.post {
                if (active() && eddyEnabled) EddyTvAccessibility.showAssistant()
            }
        }

        @JavascriptInterface
        fun returnFromEddyToTv() {
            if (active()) handler.post { if (active()) EddyTvAccessibility.hideAssistant() }
        }

        @JavascriptInterface
        fun tvViewerActive(): Boolean = active() && EddyTvAccessibility.isViewing()

        @JavascriptInterface
        fun showTvAnnouncement(text: String, label: String) {
            if (active()) handler.post {
                if (active() && eddyEnabled && !emergencyBrightness) {
                    EddyTvAccessibility.announceOnTv(text.take(250), label.take(25))
                }
            }
        }

        @JavascriptInterface
        fun speakTvAnnouncement(text: String) {
            if (active()) handler.post {
                if (active() && eddyEnabled && !assistantMuted && assistantVoice.tvAnnouncement && !emergencyBrightness) {
                    assistantVoice.speak(text.take(250), announcement = true)
                }
            }
        }

        @JavascriptInterface
        fun finishTvAnnouncement() { if (active()) handler.post { EddyTvAccessibility.endTvAnnouncement() } }

        @JavascriptInterface
        fun openTvViewer() = launchTvViewer(null)

        @JavascriptInterface
        fun prepareDemoTvViewer(id: String) {
            if (id.matches(Regex("[0-9a-f-]{36}"))) launchTvViewer(id)
        }

        private fun launchTvViewer(demoId: String?) {
            if (!active()) return
            handler.post {
                if (!active() || emergencyBrightness) return@post
                if (demoId != null && EddyTvAccessibility.reuseForDemo(demoId)) return@post
                if (!resumed) return@post
                val smartThingsPackage = "com.samsung.android.oneconnect"
                val deviceId = runCatching { assets.open("local/smartthings-tv-id").bufferedReader().use { it.readText().trim() } }.getOrNull()
                val direct = deviceId?.takeIf { it.matches(Regex("[0-9a-fA-F-]{36}")) }?.let {
                    Intent(Intent.ACTION_VIEW, Uri.parse("scapp://launch?action=plugin_launcher&deviceid=" + it))
                        .setPackage(smartThingsPackage)
                }?.takeIf { it.resolveActivity(packageManager) != null }
                val intent = direct ?: packageManager.getLaunchIntentForPackage(smartThingsPackage)
                if (intent == null) {
                    webView?.evaluateJavascript("window.dispatchEvent(new Event('eddy:tv-unavailable'));", null)
                    return@post
                }
                val audio = getSystemService(android.media.AudioManager::class.java)
                val stream = android.media.AudioManager.STREAM_MUSIC
                try {
                    preferences.edit().putInt("tvPreviousMediaVolume", audio.getStreamVolume(stream)).commit()
                    audio.setStreamVolume(stream, 0, 0)
                    cancelAssistantTurn()
                    stopPioneerOnWorker()
                    EddyKiosk.allowTvViewer(this@MainActivity)
                    check(EddyTvAccessibility.request(this@MainActivity, demoId))
                    startActivity(intent)
                } catch (error: RuntimeException) {
                    EddyTvAccessibility.stop()
                    EddyKiosk.enter(this@MainActivity)
                    restoreTvMediaVolume()
                    webView?.evaluateJavascript("window.dispatchEvent(new Event('eddy:tv-unavailable'));", null)
                }
            }
        }

        @JavascriptInterface
        fun showTemporaryTvControls() {
            if (active()) handler.post { if (active()) EddyTvAccessibility.showTemporaryControls() }
        }

        @JavascriptInterface
        fun hideTemporaryTvControls() {
            if (active()) handler.post { if (active()) EddyTvAccessibility.hideTemporaryControls() }
        }

        @JavascriptInterface
        fun setScheduledMediaVolume(percent: Int) {
            if (!active() || percent !in listOf(50, 80, 100)) return
            handler.post {
                if (active() && resumed && !preferences.contains("tvPreviousMediaVolume")) {
                    val audio = getSystemService(android.content.Context.AUDIO_SERVICE) as android.media.AudioManager
                    val target = (audio.getStreamMaxVolume(android.media.AudioManager.STREAM_MUSIC) * percent / 100.0).let { kotlin.math.round(it).toInt() }
                    if (audio.getStreamVolume(android.media.AudioManager.STREAM_MUSIC) != target) audio.setStreamVolume(android.media.AudioManager.STREAM_MUSIC, target, 0)
                }
            }
        }

        @JavascriptInterface
        fun assistantStop() { if (active()) handler.post { if (active()) cancelAssistantTurn() } }

        @JavascriptInterface
        fun assistantSetSuspended(value: Boolean) { if (active()) handler.post { if (active()) suspendAssistant(value) } }

        @JavascriptInterface
        fun assistantSetMuted(value: Boolean) { if (active()) handler.post {
            if (active()) {
                assistantMuted = value
                preferences.edit().putBoolean("assistantMuted", value).apply()
                if (value) cancelAssistantTurn()
                assistantVoice.setEnabled(eddyEnabled && assistantEnabled && !value)
                if (assistantSuspended || emergencyBrightness) assistantVoice.onPause()
                publishAssistantSettings()
            }
        } }

        @JavascriptInterface
        fun showPowerOutageStage() { if (active()) handler.post { if (active()) clearPowerBlackout() } }

        @JavascriptInterface
        fun playPowerOutageWarning() {
            if (active()) handler.post {
                if (!active() || !outage.active) return@post
                val finished = {
                    restoreOutageAlarmVolume()
                    evaluate("window.dispatchEvent(new Event('eddy:power-warning-ended'))")
                }
                if (eddyEnabled) {
                    val audio = getSystemService(android.media.AudioManager::class.java)
                    val stream = android.media.AudioManager.STREAM_ALARM
                    outageAlarmVolume = audio.getStreamVolume(stream)
                    runCatching { audio.setStreamVolume(stream, audio.getStreamMaxVolume(stream), 0) }
                    assistantVoice.playPowerOutageWarning(finished)
                } else finished()
            }
        }

        @JavascriptInterface
        fun stopPowerOutageWarning() { if (active()) handler.post { if (active()) { stopSpeech(); restoreOutageAlarmVolume() } } }

        @JavascriptInterface
        fun setDimmed(value: Boolean) {
            if (active()) handler.post {
                if (active()) {
                    dimmed = value
                    applyBrightness()
                }
            }
        }

        @JavascriptInterface
        fun setEmergencyBrightness(value: Boolean) {
            if (active()) handler.post { if (active()) setEmergencyBrightnessOverride(value) }
        }

        @JavascriptInterface
        fun rememberSnapshot(json: String) {
            if (!active() || json.length > 128 * 1024) return
            val normalized = try { JSONObject(json).toString() } catch (_: JSONException) { return }
            snapshot = normalized
            handler.post {
                if (!active()) return@post
                if (snapshotAlerts(normalized).toString() != persistedAlerts) {
                    handler.removeCallbacks(persistSnapshot)
                    persistSnapshot.run()
                } else if (!flushScheduled) {
                    flushScheduled = true
                    handler.postDelayed(persistSnapshot, 15_000)
                }
            }
        }

        @JavascriptInterface
        fun getSnapshot(): String = if (active()) snapshot else "{}"

        @JavascriptInterface
        fun restartConnection() {
            if (active()) handler.post { if (active()) createWebView() }
        }
    }

    companion object {
        private const val TAG = "EddyPanel"
        private const val PANEL_URL = "http://127.0.0.1:3000/"
        private const val SNAPSHOT_KEY = "confirmedDisplaySnapshot"
    }
}
