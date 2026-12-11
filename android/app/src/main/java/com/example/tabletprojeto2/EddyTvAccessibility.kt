package com.example.tabletprojeto2

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Intent
import android.graphics.Color
import android.graphics.Path
import android.graphics.Rect
import android.graphics.PixelFormat
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.animation.PathInterpolator
import android.widget.TextView
import android.widget.Toast
import android.util.Log
import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONObject

/** Performs a single, explicitly requested TV-to-tablet action in SmartThings. */
class EddyTvAccessibility : AccessibilityService() {
    private val handler = Handler(Looper.getMainLooper())
    private var deadline = 0L
    private var lastAction = 0L
    private var lastDeviceTap = 0L
    private var waitingForPlayer = false
    private var waitingForPrivacy = false
    private var requestedPower = false
    private var demoId: String? = null
    private var demoPhase = ""
    private var demoSpeech: android.media.MediaPlayer? = null
    private var demoVoiceRequest = 0
    private var demoClip = ""
    private var demoClipStartedAt = 0L
    private var demoReusedPlayer = false
    private var demoDeadline = 0L
    private var demoReadyOnTime = false
    private val demoPoll = Runnable { pollDemo() }
    @Volatile private var viewing = false
    private var returning = false
    private var cover: TextView? = null
    private var demoView: View? = null
    private var demoPanel: MainActivity? = null
    private var demoPanelSpoken = false
    private var demoLinkSpoken = false
    private var controls: View? = null
    private var controlsButton: TextView? = null
    private var panel: MainActivity? = null
    private var assistantOverTv = false
    private var announcing = false
    private val pendingAnnouncements = ArrayDeque<Pair<String, String>>()
    private val announcementTimeout = Runnable { finishAnnouncement() }
    private val retry = Runnable { advance() }

    override fun onServiceConnected() { connected = this }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        val source = event?.packageName?.toString()
        if (deadline != 0L && source == SMART_THINGS &&
            event?.className?.toString()?.endsWith(".LegalInfoCheckerActivity") == true) {
            if (!waitingForPrivacy) {
                waitingForPrivacy = true
                deadline = SystemClock.elapsedRealtime() + 120000
                if (demoId == null) discardCover()
            }
            return
        }
        if (waitingForPlayer && source == SMART_VIEW &&
            event?.className?.toString()?.contains("WfdSinkPlayer") == true) {
            showPlayer()
        } else if (viewing && event?.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED &&
            (source == SMART_VIEW && event.className?.toString() == "$SMART_VIEW.CastingDialog" ||
                source == SMART_THINGS && event.className?.toString() == "com.samsung.android.plugin.tv.MainActivity")) {
            returnToEddy()
        }
    }

    override fun onInterrupt() { cancel() }
    override fun onDestroy() {
        cancel()
        if (connected === this) connected = null
        super.onDestroy()
    }

    private fun advance() {
        handler.removeCallbacks(retry)
        val now = SystemClock.elapsedRealtime()
        if (deadline == 0L) return
        if (now >= deadline) {
            if (demoId != null) {
                deadline = 0L
                showDemoView()
                if (demoPhase != "failure") speakDemo("falhou")
                handler.postDelayed({ if (demoId != null && !viewing) returnToEddy() }, 5000)
                return
            }
            runCatching { startActivity(Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)) }
            Log.w("EddyTv", "Transmissão excedeu o tempo de espera; à espera do leitor=$waitingForPlayer")
            cancel()
            Toast.makeText(this, "A TV não iniciou a transmissão.", Toast.LENGTH_SHORT).show()
            return
        }
        if (waitingForPlayer) {
            val root = visibleRoot(SMART_VIEW)
            if (root?.packageName?.toString() == SMART_VIEW &&
                descendants(root).any { it.viewIdResourceName in PLAYER_VIEWS }) {
                showPlayer()
                return
            }
            handler.postDelayed(retry, 400)
            return
        }
        val root = visibleRoot(SMART_THINGS)
        if (waitingForPrivacy && root?.className?.toString()?.endsWith(".LegalInfoCheckerActivity") == true) {
            handler.postDelayed(retry, 400)
            return
        }
        if (now - lastAction >= 650 && root?.packageName?.toString() == SMART_THINGS) {
            val nodes = descendants(root)
            fun findLabel(text: String): AccessibilityNodeInfo? = nodes.firstOrNull { it.label() == text }
                ?: root.findAccessibilityNodeInfosByText(text).firstOrNull { it.isVisibleToUser && it.label() == text }
            val offline = nodes.any { it.label() in OFFLINE_PROMPTS }
            if (offline) {
                val close = nodes.firstOrNull { it.label() in CLOSE_BUTTONS }
                if (close != null && (close.clickAncestor() || close.tapOnScreen())) lastAction = now
                handler.postDelayed(retry, 400)
                return
            }
            val wake = nodes.firstOrNull { it.label() in POWER_BUTTONS }
            if (wake != null) {
                if (!requestedPower && wake.clickAncestor()) {
                    requestedPower = true
                    lastAction = now
                }
                handler.postDelayed(retry, 400)
                return
            }
            val reverse = nodes.firstOrNull { it.label() in RECEIVER_ACTIONS }
            if (reverse != null && (reverse.clickAncestor() || reverse.tapOnScreen())) {
                Log.i("EddyTv", "Pedido TV para tablet enviado ao SmartThings")
                waitingForPlayer = true
                if (demoId != null && !demoLinkSpoken) {
                    demoLinkSpoken = true
                    val currentDemo = demoId
                    handler.postDelayed({
                        if (demoId == currentDemo && demoPhase == "prepare" && !viewing) speakDemo("quase")
                    }, 2650)
                }
                handler.postDelayed(retry, 400)
                return
            }
            val tvPanel = findLabel(TV_NAME) != null &&
                nodes.any { it.contentDescription?.toString() in REMOTE_CONTROLS }
            if (tvPanel && demoId != null && !demoPanelSpoken) {
                demoPanelSpoken = true
                speakDemo("painel")
            }
            val next = when {
                tvPanel -> nodes.firstOrNull { it.label() in MORE_BUTTONS }
                else -> findLabel(TV_NAME)?.takeIf { now - lastDeviceTap >= 6000 }
                    ?: nodes.firstOrNull { now - lastDeviceTap >= 6000 && it.contentDescription?.toString() == "Sala" && nodes.any { child -> child.label() == "Todos os dispositivos" } }
                    ?: nodes.firstOrNull { now - lastDeviceTap >= 6000 && (it.label() in DEVICE_TABS || it.label().startsWith("Dispositivos, Separador ")) }
            }
            if (next != null) {
                lastAction = now
                val clicked = if (next.label() == TV_NAME && !tvPanel) next.openDeviceCard()
                    else next.clickAncestor() || next.tapOnScreen()
                if (clicked) {
                    if (next.label() == TV_NAME && !tvPanel) lastDeviceTap = now
                    Log.i("EddyTv", "SmartThings acionado: ${next.label()}")
                }
            }
        }
        handler.postDelayed(retry, 400)
    }

    private fun visibleRoot(packageName: String): AccessibilityNodeInfo? =
        rootInActiveWindow?.takeIf { it.packageName?.toString() == packageName }
            ?: windows.asSequence()
                .filter { it.type == android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION }
                .mapNotNull { it.root }
                .firstOrNull { it.packageName?.toString() == packageName && it.isVisibleToUser }

    private fun descendants(root: AccessibilityNodeInfo): List<AccessibilityNodeInfo> {
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        val visible = mutableListOf<AccessibilityNodeInfo>()
        queue.add(root)
        while (queue.isNotEmpty() && visible.size < 300) {
            val node = queue.removeFirst()
            if (!node.isVisibleToUser) continue
            visible.add(node)
            for (index in 0 until node.childCount) node.getChild(index)?.let(queue::add)
        }
        return visible
    }

    private fun AccessibilityNodeInfo.label(): String = (text ?: contentDescription)?.toString()?.trim().orEmpty()

    private fun AccessibilityNodeInfo.openDeviceCard(): Boolean {
        var node: AccessibilityNodeInfo? = this
        while (node != null) {
            if (node.viewIdResourceName == "$SMART_THINGS:id/device_card") {
                return node.tapOnScreen() || node.clickAncestor()
            }
            node = node.parent
        }
        return clickAncestor() || tapOnScreen()
    }

    private fun AccessibilityNodeInfo.tapOnScreen(): Boolean {
        val bounds = Rect()
        getBoundsInScreen(bounds)
        if (bounds.isEmpty) return false
        val path = Path().apply { moveTo(bounds.exactCenterX(), bounds.exactCenterY()) }
        val gesture = GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, 60)).build()
        return dispatchGesture(gesture, null, null)
    }

    private fun AccessibilityNodeInfo.clickAncestor(): Boolean {
        var target: AccessibilityNodeInfo? = this
        repeat(5) {
            val node = target ?: return false
            if (node.isEnabled && node.isClickable && node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true
            target = node.parent
        }
        return false
    }

    private fun cancel() {
        handler.removeCallbacks(demoPoll)
        stopDemoSpeech()
        demoPhase = ""
        demoReadyOnTime = false
        demoReusedPlayer = false
        demoId = null
        pendingAnnouncements.clear()
        removeControls()
        removeControlsButton()
        removeDemoView()
        demoPanelSpoken = false
        demoLinkSpoken = false
        panel = null
        deadline = 0
        waitingForPlayer = false
        waitingForPrivacy = false
        requestedPower = false
        viewing = false
        returning = false
        handler.removeCallbacks(retry)
        discardCover()
    }

    private fun discardCover() {
        val view = cover ?: return
        cover = null
        view.animate().cancel()
        getSystemService(WindowManager::class.java).removeView(view)
    }

    private fun showPlayer() {
        Log.i("EddyTv", "Leitor TV para tablet aberto")
        deadline = 0
        waitingForPlayer = false
        viewing = true
        panel?.keepAssistantAvailableOnTv()
        handler.removeCallbacks(retry)
        if (demoId != null) demoReadyOnTime = SystemClock.elapsedRealtime() <= demoDeadline
        if (demoId == null) {
            reveal()
            showControlsButton()
        }
    }

    private fun showDemoView() {
        if (demoView != null) {
            demoView?.visibility = View.VISIBLE
            return
        }
        val activity = panel ?: return
        val view = activity.detachTvControls() ?: return
        val params = overlayParams(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN).apply { alpha = 0.99f }
        try {
            getSystemService(WindowManager::class.java).addView(view, params)
            demoView = view
            demoPanel = activity
            activity.showDemoStage()
        } catch (_: RuntimeException) {
            activity.restoreTvControls(view)
        }
    }

    private fun removeDemoView() {
        val view = demoView ?: return
        val activity = demoPanel
        demoView = null
        demoPanel = null
        getSystemService(WindowManager::class.java).removeViewImmediate(view)
        activity?.restoreTvControls(view)
    }

    private fun demoOverlay(showEddy: Boolean) {
        if (showEddy) showDemoView() else demoView?.visibility = View.INVISIBLE
        cover?.setBackgroundColor(if (showEddy) Color.WHITE else Color.BLACK)
    }


    private fun stopDemoSpeech() {
        demoVoiceRequest++
        demoClip = ""
        demoClipStartedAt = 0L
        demoSpeech?.release()
        demoSpeech = null
    }

    private fun speakDemo(clip: String) {
        stopDemoSpeech()
        val request = demoVoiceRequest
        Thread {
            val file = java.io.File.createTempFile("eddy-demo-", ".wav", cacheDir)
            val copied = runCatching {
                val connection = URL("http://127.0.0.1:3000/api/assistant/room-demo-audio/" + clip)
                    .openConnection(java.net.Proxy.NO_PROXY) as HttpURLConnection
                try {
                    connection.connectTimeout = 2400
                    connection.readTimeout = 3500
                    connection.inputStream.use { input -> file.outputStream().use { input.copyTo(it) } }
                } finally {
                    connection.disconnect()
                }
            }.isSuccess
            handler.post {
                try {
                    if (!copied || demoVoiceRequest != request) return@post
                    val player = android.media.MediaPlayer()
                    demoSpeech = player
                    runCatching {
                        player.setAudioAttributes(android.media.AudioAttributes.Builder()
                            .setUsage(android.media.AudioAttributes.USAGE_ALARM).build())
                        java.io.FileInputStream(file).use { player.setDataSource(it.fd) }
                        player.setOnPreparedListener {
                            if (demoSpeech === it) {
                                it.start()
                                demoClip = clip
                                demoClipStartedAt = System.currentTimeMillis()
                                panel?.showDemoSpeech(clip, it.duration)
                                Log.i("EddyTv", "Demonstração: voz local " + clip)
                            }
                        }
                        player.setOnErrorListener { _, _, _ -> true }
                        player.prepareAsync()
                    }.onFailure { stopDemoSpeech() }
                } finally {
                    file.delete()
                }
            }
        }.start()
    }


    private fun demoMediaVolume(full: Boolean) {
        val audio = getSystemService(android.media.AudioManager::class.java)
        val stream = android.media.AudioManager.STREAM_MUSIC
        audio.setStreamVolume(stream, if (full) audio.getStreamMaxVolume(stream) else 0, 0)
    }


    private fun pollDemo() {
        val id = demoId ?: return
        val ready = viewing && demoReadyOnTime
        val clip = demoClip
        val startedAt = demoClipStartedAt
        Thread {
            val state = runCatching {
                val connection = URL("http://127.0.0.1:3000/api/assistant/room-demo-tv")
                    .openConnection(java.net.Proxy.NO_PROXY) as HttpURLConnection
                try {
                    connection.connectTimeout = 1000
                    connection.readTimeout = 1000
                    connection.requestMethod = "POST"
                    connection.doOutput = true
                    connection.setRequestProperty("Content-Type", "application/json")
                    connection.outputStream.use {
                        it.write(JSONObject().put("id", id).put("ready", ready).put("clip", clip).put("startedAt", startedAt).toString().toByteArray())
                    }
                    JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
                } finally {
                    connection.disconnect()
                }
            }.getOrNull()
            handler.post {
                if (demoId != id) return@post
                val phase = state?.optString("phase")
                val changed = phase != null && phase != demoPhase
                if (changed) Log.i("EddyTv", "Demonstração: fase " + phase)
                if (phase != null) demoPhase = phase
                when (phase) {
                    "prepare" -> showDemoView()
                    "ready-line" -> if (changed) {
                        showDemoView()
                        speakDemo("comecar")
                    }
                    "opening" -> if (changed) {
                        demoOverlay(true)
                        speakDemo("opening")
                    }
                    "explosion-local" -> if (changed) speakDemo("explosion")
                    "speakers-local" -> if (changed) speakDemo("speakers")
                    "blackout-armed" -> if (changed) {
                        val target = state.optLong("blackoutAt")
                        handler.postDelayed({
                            if (demoId == id && demoPhase in setOf("blackout-armed", "blackout")) {
                                if (cover == null) showCover("")
                                demoOverlay(false)
                            }
                        }, (target - System.currentTimeMillis()).coerceAtLeast(0))
                    }
                    "blackout" -> if (changed) {
                        if (cover == null) showCover("")
                        demoOverlay(false)
                    }
                    "whisper" -> if (changed) {
                        demoOverlay(true)
                        speakDemo("tv")
                    }
                    "tablet-tv" -> if (changed && viewing) {
                        removeDemoView()
                        discardCover()
                        demoMediaVolume(true)
                    }
                    "satellite-line" -> if (changed) {
                        demoMediaVolume(false)
                        speakDemo("satellite")
                    }
                    "satellite" -> if (changed) demoMediaVolume(false)
                    "speakers" -> if (changed) {
                        demoMediaVolume(false)
                        showDemoView()
                    }
                    "failure" -> if (changed) {
                        if (cover == null) showCover("")
                        demoOverlay(true)
                        speakDemo("falhou")
                    }
                    "skip", "end" -> {
                        demoMediaVolume(false)
                        if (demoReusedPlayer && viewing) {
                            demoId = null
                            demoReusedPlayer = false
                            stopDemoSpeech()
                            removeDemoView()
                            discardCover()
                            showControlsButton()
                        } else returnToEddy()
                    }
                }
                if (demoId == id) handler.postDelayed(demoPoll, 350)
            }
        }.start()
    }

    private fun overlayParams(width: Int, height: Int, flags: Int) =
        WindowManager.LayoutParams(width, height, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            flags or WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
            PixelFormat.TRANSLUCENT)

    private fun showControlsButton() {
        if (!viewing || controlsButton != null || controls != null) return
        val button = TextView(this).apply {
            text = "Controlos"
            textSize = 16f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            setBackgroundColor(0xE6222826.toInt())
            setOnClickListener { showControls() }
        }
        val density = resources.displayMetrics.density
        val params = overlayParams((112 * density).toInt(), (46 * density).toInt(), 0).apply {
            screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_FULL
            gravity = Gravity.TOP or Gravity.END
            x = (18 * density).toInt()
            y = (18 * density).toInt()
        }
        getSystemService(WindowManager::class.java).addView(button, params)
        controlsButton = button
    }

    private fun removeControlsButton() {
        controlsButton?.let { getSystemService(WindowManager::class.java).removeViewImmediate(it) }
        controlsButton = null
    }

    private fun showControls() {
        if (!viewing || controls != null) return
        val activity = panel ?: return
        val view = activity.detachTvControls() ?: return
        val match = WindowManager.LayoutParams.MATCH_PARENT
        try {
            getSystemService(WindowManager::class.java).addView(view,
                overlayParams(match, match, WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN))
        } catch (_: RuntimeException) {
            activity.restoreTvControls(view)
            return
        }
        controls = view
        removeControlsButton()
        view.alpha = 0f
        view.animate().alpha(1f).setDuration(260).start()
        activity.showTvControls()
    }

    private fun showAssistantOverTv() {
        if (!viewing || demoId != null || announcing || assistantOverTv) return
        showControls()
        val view = controls ?: return
        view.animate().cancel()
        view.alpha = 1f
        assistantOverTv = true
    }

    private fun hideAssistantOverTv() {
        if (!assistantOverTv) return
        removeControls()
        showControlsButton()
    }

    private fun announce(text: String, label: String) {
        if (!viewing) return
        if (announcing) {
            if (pendingAnnouncements.size < 3) pendingAnnouncements.addLast(text to label)
            return
        }
        val activity = panel ?: return
        removeControls()
        val view = activity.detachTvControls() ?: return
        val landscape = resources.configuration.orientation == android.content.res.Configuration.ORIENTATION_LANDSCAPE
        val metrics = resources.displayMetrics
        val margin = (18 * metrics.density).toInt()
        val params = overlayParams(
            (metrics.widthPixels * if (landscape) .53f else .89f).toInt(),
            (metrics.heightPixels * if (landscape) .7f else .48f).toInt(),
            WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
        ).apply {
            gravity = Gravity.BOTTOM or Gravity.START
            x = margin
            y = margin
            screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_FULL
        }
        try {
            getSystemService(WindowManager::class.java).addView(view, params)
        } catch (_: RuntimeException) {
            activity.restoreTvControls(view)
            showControlsButton()
            return
        }
        controls = view
        announcing = true
        removeControlsButton()
        view.alpha = 0f
        view.translationY = margin.toFloat()
        view.animate().alpha(1f).translationY(0f).setDuration(350).start()
        activity.showTvAnnouncement(text, label)
        handler.postDelayed(announcementTimeout, 46000)
    }

    private fun finishAnnouncement() {
        if (!announcing) return
        val view = controls ?: return
        handler.removeCallbacks(announcementTimeout)
        view.animate().alpha(0f).translationY(20f).setDuration(280).withEndAction {
            if (controls === view) {
                removeControls()
                val next = pendingAnnouncements.removeFirstOrNull()
                if (next != null) announce(next.first, next.second) else showControlsButton()
            }
        }.start()
    }

    private fun removeControls() {
        val view = controls ?: return
        controls = null
        assistantOverTv = false
        if (announcing) {
            announcing = false
            handler.removeCallbacks(announcementTimeout)
            panel?.stopTvAnnouncement()
        }
        view.animate().cancel()
        view.alpha = 1f
        view.translationY = 0f
        getSystemService(WindowManager::class.java).removeViewImmediate(view)
        panel?.restoreTvControls(view)
    }

    private fun hideControls() {
        if (announcing) return
        val view = controls ?: return
        view.animate().alpha(0f).setDuration(280).withEndAction {
            removeControls()
            showControlsButton()
        }.start()
    }

    private fun reveal() {
        val view = cover ?: return
        view.animate().alpha(0f).scaleY(0.82f).setDuration(440)
            .setInterpolator(PathInterpolator(0.22f, 0.8f, 0.3f, 1f))
            .withEndAction { if (cover === view) discardCover() }.start()
    }

    private fun returnToEddy() {
        removeDemoView()
        viewing = false
        handler.removeCallbacks(demoPoll)
        stopDemoSpeech()
        demoPhase = ""
        demoReadyOnTime = false
        demoReusedPlayer = false
        demoId = null
        pendingAnnouncements.clear()
        removeControls()
        removeControlsButton()
        returning = true
        discardCover()
        showCover("")
        val view = cover
        handler.postDelayed({
            if (returning && cover === view) cancel()
        }, 2500)
        // Let Smart View release Wi-Fi Direct before the kiosk removes its task.
        handler.postDelayed({
            if (returning && cover === view) {
                runCatching { startActivity(Intent(this, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)) }
            }
        }, 1500)
    }

    private fun showCover(message: String = "A ligar à TV…") {
        val view = TextView(this).apply {
            setBackgroundColor(Color.BLACK)
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
            text = message
            textSize = 25f
        }
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN, PixelFormat.TRANSLUCENT
        ).apply {
            // Keep the Samsung player drawable behind the countdown overlay.
            alpha = 0.99f
        }
        getSystemService(WindowManager::class.java).addView(view, params)
        cover = view
    }

    companion object {
        private const val SMART_THINGS = "com.samsung.android.oneconnect"
        private const val SMART_VIEW = "com.samsung.android.smartmirroring"
        private val PLAYER_VIEWS = setOf("$SMART_VIEW:id/main_view", "$SMART_VIEW:id/sink_surface_view")
        private const val TV_NAME = "[TV] Samsung 8 Series (75)"
        private val RECEIVER_ACTIONS = setOf("Ver TV em Tablet", "Ver TV no tablet", "View TV on tablet", "View TV on Tablet")
        private val MORE_BUTTONS = setOf("Mais Opções", "Mais opções", "More options")
        private val POWER_BUTTONS = setOf("LIGAR TV", "Turn on TV", "TURN ON TV")
        private val REMOTE_CONTROLS = setOf("Controle remoto", "Controlo remoto", "Remote control")
        private val DEVICE_TABS = setOf("Dispositivos", "Devices")
        private val OFFLINE_PROMPTS = setOf("O seu dispositivo está offline?", "Is your device offline?")
        private val CLOSE_BUTTONS = setOf("Fechar", "Close")
        @Volatile private var connected: EddyTvAccessibility? = null

        fun reuseForDemo(id: String): Boolean {
            val service = connected ?: return false
            if (!service.viewing || service.returning) return false
            if (service.demoId == id) return true
            if (service.demoId != null) return false
            service.removeControls()
            service.removeControlsButton()
            service.demoId = id
            service.demoPhase = ""
            service.demoReusedPlayer = true
            service.demoReadyOnTime = true
            service.showDemoView()
            service.demoOverlay(true)
            service.handler.post(service.demoPoll)
            Log.i("EddyTv", "Demonstração: sessão de TV reaproveitada")
            return true
        }

        fun request(activity: MainActivity, demo: String? = null): Boolean {
            val service = connected ?: return false
            service.cancel()
            service.panel = activity
            service.demoId = demo
            service.showCover(if (demo == null) "A ligar à TV…" else "A preparar a demonstração…")
            if (demo != null) {
                service.demoDeadline = SystemClock.elapsedRealtime() + 100000
                service.cover?.setBackgroundColor(Color.WHITE)
                service.cover?.text = ""
                service.speakDemo("preparar")
                service.handler.post(service.demoPoll)
            }
            service.lastAction = 0
            service.lastDeviceTap = 0
            service.deadline = SystemClock.elapsedRealtime() + if (demo == null) 65000 else 140000
            service.handler.removeCallbacks(service.retry)
            service.handler.postDelayed(service.retry, 500)
            return true
        }

        fun stop() { connected?.cancel() }

        fun showAssistant() { connected?.showAssistantOverTv() }
        fun hideAssistant() { connected?.hideAssistantOverTv() }

        fun showTemporaryControls() { connected?.showControls() }

        fun hideTemporaryControls() { connected?.hideControls() }

        fun isViewing(): Boolean = connected?.viewing == true

        fun announceOnTv(text: String, label: String) { connected?.announce(text, label) }

        fun endTvAnnouncement() { connected?.finishAnnouncement() }

        fun eddyResumed() {
            val service = connected ?: return
            if (service.returning) {
                service.returning = false
                service.reveal()
            } else service.cancel()
        }
    }
}
