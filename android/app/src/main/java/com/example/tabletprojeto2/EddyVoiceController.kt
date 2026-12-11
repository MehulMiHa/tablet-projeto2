package com.example.tabletprojeto2

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.media.MediaPlayer
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import android.util.Log
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import org.vosk.LibVosk
import org.vosk.LogLevel
import org.vosk.Model
import org.vosk.Recognizer
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.DigestInputStream
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong
import java.util.zip.ZipInputStream
import kotlin.math.max
import kotlin.math.sqrt

/** Local wake detection. Audio leaves this class only after a deliberate wake.
 *  Disabled by default: constructing it never opens the microphone or speaks. */
internal class EddyVoiceController(
    context: Context,
    private val onEvent: (JSONObject) -> Unit,
    private val onAudio: (ByteArray) -> Unit,
    private val onLiveFrame: (ByteArray) -> Unit,
    private val onLiveReset: () -> Unit
) : AutoCloseable {
    private val app = context.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val audioWorker = Executors.newSingleThreadExecutor()
    private val stopWorker = Executors.newSingleThreadExecutor()
    private val epoch = AtomicLong(0)
    private val commands = AtomicLong(0)
    @Volatile private var enabled = false
    @Volatile private var resumed = false
    @Volatile private var closed = false
    @Volatile private var capture: AudioRecord? = null
    @Volatile private var mode = Mode.WAKE
    @Volatile private var modeRevision = 0L
    @Volatile private var ignoreUntil = 0L
    @Volatile private var speakingSince = 0L
    @Volatile private var captureSuspended = false
    private var speechCompletion: (() -> Unit)? = null
    @Volatile private var backgroundAnnouncement = false
    @Volatile private var spokenWakePhrases = emptySet<String>()
    private var model: Model? = null // Accessed only by audioWorker.
    private val speechWorker = Executors.newSingleThreadExecutor()
    private var player: MediaPlayer? = null
    private var mouthUpdate: Runnable? = null
    private enum class Mode { WAKE, LISTENING, THINKING, SPEAKING }

    fun setEnabled(value: Boolean) {
        if (closed || enabled == value) return
        val command = commands.incrementAndGet()
        enabled = value
        if (value && resumed) startCapture() else if (!value) {
            stopCapture()
            stopSpeech(command)
            mode = Mode.WAKE
            modeRevision++
            audioWorker.execute { model?.close(); model = null }
            emit("state", "disabled")
        }
    }

    fun onResume() {
        if (closed || resumed) return
        resumed = true
        if (enabled) startCapture()
    }

    fun onPause() {
        if (closed) return
        val command = commands.incrementAndGet()
        resumed = false
        stopCapture()
        stopSpeech(command)
        mode = Mode.WAKE
        modeRevision++
    }

    fun suspendCapture(suspended: Boolean) {
        if (closed || captureSuspended == suspended) return
        captureSuspended = suspended
        if (suspended) stopCapture()
        else if (active()) startCapture()
    }

    /** Follow-up turns are explicit: the UI decides whether to keep conversing. */
    fun beginListening() {
        if (!active()) return
        val command = commands.incrementAndGet()
        stopSpeech(command)
        mode = Mode.LISTENING
        modeRevision++
        emit("state", "listening")
    }

    fun speakPassage(text: String) {
        if (mode == Mode.WAKE || (mode == Mode.SPEAKING && backgroundAnnouncement)) {
            speak(text, announcement = true)
        }
    }

    /** Conversation speech has a separate media channel from emergency alarms. */
    fun speak(text: String, announcement: Boolean = false, speechId: String? = null, emergency: Boolean = false, speed: Float = 1.30f, onComplete: (() -> Unit)? = null) {
        val copy = assistantSpokenText(text).take(MAX_SPOKEN_CHARACTERS)
        if ((!canSpeak() && !emergency) || copy.isEmpty()) return
        val command = commands.incrementAndGet()
        main.post {
            if ((!canSpeak() && !emergency) || commands.get() != command) return@post
            mode = Mode.SPEAKING
            modeRevision++
            speechCompletion = onComplete
            backgroundAnnouncement = announcement
            speakingSince = 0L
            spokenWakePhrases = if (Regex("\\b(?:eddy|eddie)\\b", RegexOption.IGNORE_CASE).containsMatchIn(copy)) EddyWakePolicy.grammar.toSet() else emptySet()
            releasePlayer()
            playNeuralSpeech(copy, command, speechId, emergency, speed)
        }
    }

    fun playPowerOutageWarning(onComplete: () -> Unit) {
        if (closed) return
        val command = commands.incrementAndGet()
        main.post {
            if (closed || commands.get() != command) return@post
            mode = Mode.SPEAKING
            modeRevision++
            speechCompletion = onComplete
            backgroundAnnouncement = true
            speakingSince = 0L
            releasePlayer()
            val clip = runCatching { app.assets.open("voice/energy-warning.wav").use { it.readBytes() } }.getOrNull()
            if (clip == null) finishSpeech(true)
            else {
                Log.i("EddyVoiceDiag", "voiceSource=local-outage")
                playSpeechAudio(clip, command, emergency = true, speed = 1.0f)
            }
        }
    }

    fun cancel() {
        if (closed) return
        val command = commands.incrementAndGet()
        stopSpeech(command)
        mode = Mode.WAKE
        modeRevision++
        ignoreUntil = SystemClock.elapsedRealtime() + ECHO_COOLDOWN_MS
        emit("state", if (enabled) "idle" else "disabled")
    }

    private fun active() = enabled && resumed && !closed && !captureSuspended
    // A microphone switch controls capture, not the ability to read a typed reply.
    var tvAnnouncement = false
    private fun canSpeak() = (resumed || tvAnnouncement) && !closed

    private fun startCapture() {
        if (!active()) return
        if (ContextCompat.checkSelfPermission(app, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            emit("error", "permission", "É necessária autorização do microfone para chamar o Eddy.")
            return
        }
        val token = epoch.incrementAndGet()
        mode = Mode.WAKE
        modeRevision++
        emit("state", "preparing")
        audioWorker.execute { runCapture(token) }
    }

    private fun current(token: Long) = active() && epoch.get() == token

    private fun stopCapture() {
        epoch.incrementAndGet()
        val old = capture
        // AudioRecord.stop can cross Binder; never wait for it on the UI thread.
        if (old != null && !stopWorker.isShutdown) stopWorker.execute {
            try { old.stop() } catch (_: RuntimeException) { /* The reader may already have released it. */ }
        }
    }

    @Suppress("MissingPermission")
    private fun runCapture(token: Long) {
        var microphone: AudioRecord? = null
        var recognizer: Recognizer? = null
        var echoCanceler: AcousticEchoCanceler? = null
        try {
            if (!current(token)) return
            LibVosk.setLogLevel(LogLevel.WARNINGS)
            val loaded = model ?: Model(prepareModel().absolutePath).also { model = it }
            if (!current(token)) return
            recognizer = Recognizer(loaded, SAMPLE_RATE.toFloat(), JSONArray(EddyWakePolicy.grammar).toString())
            recognizer.setWords(true)
            recognizer.setPartialWords(true)
            val minimum = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            if (minimum <= 0) throw IOException("Audio format unavailable")
            microphone = AudioRecord.Builder()
                // This is the capture path verified acoustically on the S5e.
                // Keep communication-path preprocessing out of command capture.
                .setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
                .setAudioFormat(AudioFormat.Builder().setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_IN_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setBufferSizeInBytes(max(minimum, FRAME_SAMPLES * 2 * 8)).build()
            if (!current(token)) return
            if (microphone.state != AudioRecord.STATE_INITIALIZED) throw IOException("Microphone unavailable")
            echoCanceler = runCatching { if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(microphone.audioSessionId) else null }.getOrNull()
            runCatching { echoCanceler?.enabled = true }
            val canCancelEcho = runCatching { echoCanceler?.enabled == true }.getOrDefault(false)
            runCatching { echoCanceler?.enabled = false }
            emit("barge_in_support", if (canCancelEcho) "voice" else "wake_word", token = token)
            capture = microphone
            microphone.startRecording()
            if (mode == Mode.WAKE) emit("state", "idle", token = token)
            val frame = ShortArray(FRAME_SAMPLES)
            val wakeFrame = ShortArray(FRAME_SAMPLES)
            val turn = VoiceTurnBuffer(SAMPLE_RATE)
            turn.reset(SystemClock.elapsedRealtime())
            val diagnostics = ListeningDiagnostics()
            diagnostics.reset(SystemClock.elapsedRealtime())
            val wakeGate = WakePhraseGate()
            var bargePosted = false
            var revision = modeRevision
            var lastLevelAt = 0L
            var partialWake = ""
            var partialWakeAt = 0L
            var noise = 45.0
            var localMode = mode
            if (localMode == Mode.SPEAKING) {
                runCatching { echoCanceler?.enabled = true }
            }
            Log.i("EddyVoiceDiag", "capture source=VOICE_RECOGNITION rate=$SAMPLE_RATE aecAvailable=$canCancelEcho noiseSuppressor=false")
            while (current(token)) {
                val count = microphone.read(frame, 0, frame.size, AudioRecord.READ_BLOCKING)
                if (!current(token)) break
                if (count < 0) throw IOException("Microphone interrupted")
                if (count == 0) continue
                val now = SystemClock.elapsedRealtime()
                if (revision != modeRevision) {
                    revision = modeRevision
                    localMode = mode
                    recognizer.reset()
                    wakeGate.reset()
                    partialWake = ""
                    if (localMode != Mode.THINKING) onLiveReset()
                    turn.reset(now)
                    diagnostics.reset(now)
                    bargePosted = false
                    // Keep the proven recognition PCM untouched when hearing
                    // commands. Echo control is useful only during playback.
                    runCatching { echoCanceler?.enabled = localMode == Mode.SPEAKING }
                }
                val frameRevision = revision
                val frameCommand = commands.get()
                val rms = VoiceTurnBuffer.rms(frame, count)
                if (localMode == Mode.WAKE && now >= ignoreUntil) {
                    wakeGate.observe(rms, now, minimum = 12.0)
                    // No audio, waveform or transcript from the idle room is emitted.
                    noise = if (rms < noise * 2.5) noise * .985 + rms * .015 else noise
                    val gain = (260.0 / max(30.0, noise)).coerceIn(1.0, 8.0)
                    for (i in 0 until count) {
                        wakeFrame[i] = (frame[i] * gain).coerceIn(-32768.0, 32767.0).toInt().toShort()
                    }
                    val complete = recognizer.acceptWaveForm(wakeFrame, count)
                    val result = JSONObject(if (complete) recognizer.result else recognizer.partialResult)
                    val phrase = result.optString(if (complete) "text" else "partial").trim().lowercase(Locale.ROOT)
                    // A stable compound partial lets the next word start before Vosk's endpoint.
                    val candidate = !complete && phrase != "[unk]" && phrase in EddyWakePolicy.grammar
                    if (!candidate || phrase != partialWake) {
                        partialWake = if (candidate) phrase else ""
                        partialWakeAt = now
                    }
                    val stableWake = candidate && now - partialWakeAt >= 100
                    if ((stableWake || acceptedWake(result, phrase, complete, distant = true)) &&
                        wakeGate.recentSpeech(now) && mode == Mode.WAKE && now >= ignoreUntil) {
                        main.post {
                            if (!current(token) || commands.get() != frameCommand || modeRevision != frameRevision || mode != Mode.WAKE) return@post
                            mode = Mode.LISTENING
                            modeRevision++
                            emit("wake", "listening", token = token)
                            emit("state", "listening", token = token)
                        }
                    }
                } else if (localMode == Mode.LISTENING) {
                    // TTS can finish before the room's last reflected sound has
                    // reached the microphone. Do not feed that tail to the VAD.
                    val threshold = max(70.0, noise * 2.1)
                    val alreadyVoiced = turn.hasSpeech
                    val outcome = turn.accept(frame, count, now, threshold, ignoreUntil, onLiveFrame)
                    if (!alreadyVoiced && turn.hasSpeech) emit("speech_detected", "listening", token = token, revision = frameRevision, command = frameCommand)
                    if (now < ignoreUntil) continue
                    diagnostics.observe(rms, threshold)
                    diagnostics.report(now, outcome)?.let { Log.i("EddyVoiceDiag", it) }
                    if (now - lastLevelAt >= 70) {
                        lastLevelAt = now
                        emit("level", "listening", token = token, level = (rms / 6500.0).coerceIn(0.0, 1.0), revision = frameRevision, command = frameCommand)
                    }
                    when (outcome) {
                        VoiceTurnBuffer.Outcome.WAIT -> Unit
                        VoiceTurnBuffer.Outcome.NO_SPEECH -> {
                            main.post {
                                if (!current(token) || commands.get() != frameCommand || modeRevision != frameRevision || mode != Mode.LISTENING) return@post
                                mode = Mode.WAKE; modeRevision++
                                ignoreUntil = SystemClock.elapsedRealtime() + ECHO_COOLDOWN_MS
                                emit("state", "idle", "Não ouvi um pedido. Chama-me novamente quando quiseres.", token)
                            }
                        }
                        VoiceTurnBuffer.Outcome.COMPLETE -> {
                            val wav = turn.wav()
                            main.post {
                                if (!current(token) || commands.get() != frameCommand || modeRevision != frameRevision || mode != Mode.LISTENING) return@post
                                mode = Mode.THINKING; modeRevision++
                                emit("state", "thinking", token = token)
                                onAudio(wav)
                            }
                        }
                    }
                } else if (localMode == Mode.SPEAKING && !backgroundAnnouncement && !bargePosted) {
                    val started = speakingSince
                    if (started == 0L) continue // No output has started yet.
                    wakeGate.observe(rms, now)
                    val complete = recognizer.acceptWaveForm(frame, count)
                    val result = JSONObject(if (complete) recognizer.result else recognizer.partialResult)
                    val phrase = result.optString(if (complete) "text" else "partial").trim().lowercase(Locale.ROOT)
                    // The S5e can report AEC enabled while feeding its speaker
                    // back into the microphone. Require a deliberate wake phrase.
                    val namedInterruption = now - started >= 400 && spokenWakePhrases.isEmpty() &&
                        acceptedWake(result, phrase, complete) && wakeGate.recentSpeech(now)
                    if (namedInterruption) {
                        bargePosted = true
                        main.post {
                            if (!current(token) || commands.get() != frameCommand || modeRevision != frameRevision || mode != Mode.SPEAKING) return@post
                            beginListening()
                            emit("speaking_interrupted", "listening", token = token)
                        }
                    }
                }
                // Thinking never uploads or transcribes ambient audio.
            }
        } catch (_: SecurityException) {
            if (current(token)) emit("error", "permission", "O acesso ao microfone não está disponível.", token)
        } catch (_: Exception) {
            if (current(token)) emit("error", "unavailable", "Não consegui iniciar a escuta local. Tenta novamente.", token)
        } catch (_: LinkageError) {
            if (current(token)) emit("error", "unavailable", "O reconhecimento local não é compatível com esta instalação.", token)
        } finally {
            if (capture === microphone) capture = null
            try { microphone?.stop() } catch (_: RuntimeException) { }
            echoCanceler?.release()
            microphone?.release()
            recognizer?.close()
        }
    }

    private fun prepareModel(): File {
        val base = File(app.noBackupFilesDir, "eddy-wake")
        val destination = File(base, MODEL_DIRECTORY)
        val marker = File(destination, ".eddy-complete")
        if (marker.isFile && marker.readText() == MODEL_SHA256) return destination
        base.mkdirs()
        val stage = File(base, "$MODEL_DIRECTORY.next")
        check(stage.canonicalFile.parentFile == base.canonicalFile)
        stage.deleteRecursively()
        stage.mkdirs()
        try {
            val digest = MessageDigest.getInstance("SHA-256")
            DigestInputStream(app.assets.open(MODEL_ASSET), digest).use { source ->
                val buffer = ByteArray(16 * 1024)
                while (source.read(buffer) >= 0) { /* Hash the bundled model without retaining its complete ZIP. */ }
            }
            if (digest.digest().joinToString("") { "%02x".format(it) } != MODEL_SHA256) throw IOException("Local model integrity check failed")
            app.assets.open(MODEL_ASSET).use { source ->
                var total = 0L
                ZipInputStream(source).use { input ->
                    while (true) {
                        val entry = input.nextEntry ?: break
                        val relative = entry.name.removePrefix("$MODEL_DIRECTORY/")
                        if (relative == entry.name || relative.isEmpty()) { input.closeEntry(); continue }
                        val file = File(stage, relative)
                        if (!file.canonicalPath.startsWith(stage.canonicalPath + File.separator)) throw IOException("Invalid model path")
                        if (entry.isDirectory) file.mkdirs()
                        else {
                            file.parentFile?.mkdirs()
                            file.outputStream().use { output ->
                                val bytes = ByteArray(16 * 1024)
                                while (true) {
                                    val count = input.read(bytes)
                                    if (count < 0) break
                                    total += count
                                    if (total > 100L * 1024 * 1024) throw IOException("Local model too large")
                                    output.write(bytes, 0, count)
                                }
                            }
                        }
                        input.closeEntry()
                    }
                }
            }
            if (!File(stage, "am/final.mdl").isFile || !File(stage, "graph/Gr.fst").isFile) throw IOException("Local model incomplete")
            File(stage, ".eddy-complete").writeText(MODEL_SHA256)
            destination.deleteRecursively()
            if (!stage.renameTo(destination)) throw IOException("Could not prepare local model")
            return destination
        } catch (error: Exception) { stage.deleteRecursively(); throw error }
    }

    private fun playNeuralSpeech(message: String, command: Long, speechId: String?, emergency: Boolean, speed: Float) {
        val requestedAt = SystemClock.elapsedRealtime()
        speechWorker.execute {
            if (commands.get() != command) return@execute
            val result = runCatching {
                val connection = URL("http://127.0.0.1:3000/api/assistant/speech")
                    .openConnection(Proxy.NO_PROXY) as HttpURLConnection
                try {
                    connection.connectTimeout = 1500
                    connection.readTimeout = 11000
                    connection.requestMethod = "POST"
                    connection.doOutput = true
                    connection.setRequestProperty("Content-Type", "application/json")
                    connection.outputStream.use {
                        it.write(JSONObject().put("text", message).put("speechId", speechId).toString().toByteArray(Charsets.UTF_8))
                    }
                    connection.inputStream.use { it.readBytes() }
                } finally {
                    connection.disconnect()
                }
            }
            main.post {
                if ((!canSpeak() && !emergency) || commands.get() != command || mode != Mode.SPEAKING) return@post
                Log.i("EddyVoiceDiag", "voiceSource=${if (result.isSuccess) "gemini" else "unavailable"} waitMs=${SystemClock.elapsedRealtime() - requestedAt}")
                result.getOrNull()?.let { playSpeechAudio(it, command, emergency, speed) }
                    ?: finishSpeech(true)
            }
        }
    }

    private fun playSpeechAudio(audio: ByteArray, command: Long, emergency: Boolean, speed: Float) {
        try {
            val envelope = SpeechEnvelope.fromWav(audio)
            val media = MediaPlayer().also { player = it }
            media.setAudioAttributes(AudioAttributes.Builder().setUsage(
                if (tvAnnouncement || emergency) AudioAttributes.USAGE_ALARM else AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            media.setOnPreparedListener {
                if (player === it && commands.get() == command) {
                    it.start()
                    runCatching { it.playbackParams = it.playbackParams.setSpeed(speed).setPitch(1.0f) }
                    speakingSince = SystemClock.elapsedRealtime()
                    Log.i("EddyVoiceDiag", "playbackStarted durationMs=${it.duration}")
                    emit("state", "speaking")
                    mouthUpdate = object : Runnable {
                        override fun run() {
                            if (player !== media || commands.get() != command) return
                            val openness = envelope.levelAt(media.currentPosition)
                            onEvent(JSONObject().put("type", "speech_level").put("state", "speaking").put("level", openness))
                            main.postDelayed(this, 30)
                        }
                    }.also { main.post(it) }
                }
            }
            media.setOnCompletionListener { if (player === it && commands.get() == command) finishSpeech() }
            media.setOnErrorListener { failed, _, _ ->
                if (player === failed && commands.get() == command) finishSpeech(true)
                true
            }
            val file = File.createTempFile("eddy-voice-", ".wav", app.cacheDir)
            try {
                file.writeBytes(audio)
                file.inputStream().use { media.setDataSource(it.fd) }
            } finally { file.delete() }
            media.prepareAsync()
        } catch (_: Exception) { finishSpeech(true) }
    }

    private fun releasePlayer() {
        mouthUpdate?.let { main.removeCallbacks(it) }
        mouthUpdate = null
        val current = player
        player = null
        current?.release()
    }

    private fun finishSpeech(error: Boolean = false) {
        releasePlayer()
        speakingSince = 0L
        val completion = speechCompletion
        speechCompletion = null
        val announcement = backgroundAnnouncement
        backgroundAnnouncement = false
        mode = if (enabled && !announcement) Mode.THINKING else Mode.WAKE
        modeRevision++
        ignoreUntil = SystemClock.elapsedRealtime() + ECHO_COOLDOWN_MS
        emit(if (error) "error" else if (announcement) "announcement_end" else "speaking_end", if (error) "speech" else if (mode == Mode.WAKE) "idle" else "thinking")
        completion?.invoke()
    }

    private fun stopSpeech(command: Long) {
        val stop = Runnable {
            if (commands.get() == command) {
                speechCompletion = null
                releasePlayer()
                speakingSince = 0L
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) stop.run() else main.post(stop)
    }

    private fun acceptedWake(result: JSONObject, phrase: String, complete: Boolean, distant: Boolean = false): Boolean {
        if (!complete) return false
        val words = result.optJSONArray("result") ?: return false
        if (words.length() != 2) return false
        val evidence = (0 until words.length()).map { index ->
            val word = words.optJSONObject(index) ?: return false
            WakeWordEvidence(word.optString("word"), word.optDouble("conf", -1.0), word.optDouble("start", -1.0), word.optDouble("end", -1.0))
        }
        return EddyWakePolicy.accepts(phrase, evidence, complete, distant)
    }

    private fun emit(type: String, state: String, message: String? = null, token: Long? = null, level: Double? = null, revision: Long? = null, command: Long = commands.get()) {
        main.post {
            if (closed || commands.get() != command || revision != null && modeRevision != revision || token != null && !current(token)) return@post
            onEvent(JSONObject().put("type", type).put("state", state).apply { if (message != null) put("message", message); if (level != null) put("level", level) })
        }
    }

    override fun close() {
        if (closed) return
        commands.incrementAndGet()
        closed = true; enabled = false; resumed = false
        stopCapture()
        main.post { releasePlayer() }
        speechWorker.shutdownNow()
        audioWorker.execute { model?.close(); model = null }
        audioWorker.shutdown()
        stopWorker.shutdown()
    }

    companion object {
        private const val SAMPLE_RATE = 16_000
        private const val FRAME_SAMPLES = 320
        private const val ECHO_COOLDOWN_MS = 600L
        private const val MAX_SPOKEN_CHARACTERS = 2_500
        private const val MODEL_DIRECTORY = "vosk-model-small-en-us-0.15"
        private const val MODEL_ASSET = "voice/$MODEL_DIRECTORY.zip"
        private const val MODEL_SHA256 = "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498"
    }
}

internal data class WakeWordEvidence(val word: String, val confidence: Double, val start: Double, val end: Double)

/** Completed compound calls only: neither a name fragment nor an unfinished
 *  forced grammar guess is enough to start recording a conversation. */
internal object EddyWakePolicy {
    // Use one spelling per acoustic name: aliases such as eddy/eddie split the
    // decoder's confidence despite having the same pronunciation in the model.
    val grammar = listOf("eddy teddy", "hey eddy", "ola eddy", "[unk]")
    fun accepts(phrase: String, words: List<WakeWordEvidence>, completed: Boolean, distant: Boolean = false): Boolean {
        if (!completed || phrase !in grammar || phrase == "[unk]" || words.size != 2) return false
        if (words.joinToString(" ") { it.word } != phrase) return false
        val minimumWord = if (distant) .64 else .75
        val minimumAverage = if (distant) .73 else .80
        if (words.any { !it.confidence.isFinite() || it.confidence !in minimumWord..1.0 || !it.start.isFinite() || !it.end.isFinite() || it.start < 0 || it.end - it.start !in 0.04..2.25 }) return false
        if (words.sumOf { it.confidence } / words.size < minimumAverage) return false
        val gap = words[1].start - words[0].end
        return gap in -0.02..0.55 && words[1].end - words[0].start in 0.2..3.25
    }
}

/** At most six aggregate progress records and one result per listening turn.
 *  Does not retain PCM, words, room activity or idle-room measurements. */
internal class ListeningDiagnostics {
    private var startedAt = 0L
    private var lastReportAt = 0L
    private var progressReports = 0
    private var finished = false
    private var maxRms = 0.0
    private var lastThreshold = 0.0
    private var frames = 0
    private var voicedFrames = 0
    fun reset(now: Long) {
        startedAt = now; lastReportAt = now; progressReports = 0; finished = false
        maxRms = 0.0; lastThreshold = 0.0; frames = 0; voicedFrames = 0
    }
    fun observe(rms: Double, threshold: Double) {
        if (finished) return
        frames++; maxRms = max(maxRms, rms); lastThreshold = threshold
        if (rms >= threshold) voicedFrames++
    }
    fun report(now: Long, outcome: VoiceTurnBuffer.Outcome): String? {
        if (finished) return null
        if (outcome == VoiceTurnBuffer.Outcome.WAIT) {
            if (progressReports >= 6 || now - lastReportAt < 2_000) return null
            progressReports++
        } else finished = true
        lastReportAt = now
        return "listen elapsedMs=${now - startedAt} frames=$frames maxRms=${maxRms.toInt()} threshold=${lastThreshold.toInt()} voicedFrames=$voicedFrames outcome=$outcome"
    }
}

/** Decoders can publish the word after its last voiced PCM frame. */
internal class WakePhraseGate {
    private var lastAudibleAt: Long? = null
    fun observe(rms: Double, now: Long, minimum: Double = 35.0) { if (rms > minimum) lastAudibleAt = now }
    fun recentSpeech(now: Long): Boolean = lastAudibleAt?.let { now >= it && now - it <= 1500 } ?: false
    fun reset() { lastAudibleAt = null }
}

/** Bounded PCM endpointing, independent of Android for silent fixture checks. */
internal class VoiceTurnBuffer(private val sampleRate: Int) {
    enum class Outcome { WAIT, NO_SPEECH, COMPLETE }
    private val audio = ByteArrayOutputStream()
    private val preRoll = java.util.ArrayDeque<ByteArray>()
    private var startedAt = 0L
    private var capturedAt = 0L
    private var voiceAt = 0L
    private var voicedSamples = 0
    private var capturing = false
    private var streaming = false
    val hasSpeech: Boolean get() = capturing && voicedSamples >= sampleRate / 10
    fun reset(now: Long) { audio.reset(); preRoll.clear(); startedAt = now; capturedAt = 0; voiceAt = now; voicedSamples = 0; capturing = false; streaming = false }
    fun accept(samples: ShortArray, count: Int, now: Long, threshold: Double, notBefore: Long = 0L, onLiveFrame: ((ByteArray) -> Unit)? = null): Outcome {
        if (now < notBefore) { reset(notBefore); return Outcome.WAIT }
        if (startedAt == 0L) reset(now)
        val bytes = ByteBuffer.allocate(count * 2).order(ByteOrder.LITTLE_ENDIAN).apply { for (index in 0 until count) putShort(samples[index]) }.array()
        val voiced = rms(samples, count) >= threshold
        if (!capturing) {
            preRoll.add(bytes)
            while (preRoll.size > 15) preRoll.removeFirst()
            if (voiced) { capturing = true; capturedAt = now; preRoll.forEach { audio.write(it) }; preRoll.clear() }
            else if (now - startedAt >= 12_000) return Outcome.NO_SPEECH
        } else if (audio.size() + bytes.size <= sampleRate * 2 * 15) audio.write(bytes)
        if (voiced) { voiceAt = now; voicedSamples += count }
        if (streaming) onLiveFrame?.invoke(bytes)
        else if (voicedSamples >= sampleRate / 5 && onLiveFrame != null) {
            streaming = true
            onLiveFrame(audio.toByteArray())
        }
        val sufficient = voicedSamples >= sampleRate / 5
        if (capturing && sufficient && now - voiceAt >= 650) return Outcome.COMPLETE
        if (capturing && !sufficient && now - voiceAt >= 650) {
            // A short click must not consume the person's whole speaking budget.
            audio.reset(); preRoll.clear(); capturedAt = 0; voicedSamples = 0; capturing = false
            if (now - startedAt >= 12_000) return Outcome.NO_SPEECH
        }
        if ((capturing && now - capturedAt >= 15_000) || audio.size() >= sampleRate * 2 * 15) return if (sufficient) Outcome.COMPLETE else Outcome.NO_SPEECH
        return Outcome.WAIT
    }
    fun wav(): ByteArray {
        val pcm = audio.toByteArray()
        return ByteBuffer.allocate(44 + pcm.size).order(ByteOrder.LITTLE_ENDIAN)
            .put("RIFF".toByteArray()).putInt(36 + pcm.size).put("WAVEfmt ".toByteArray()).putInt(16)
            .putShort(1).putShort(1).putInt(sampleRate).putInt(sampleRate * 2).putShort(2).putShort(16)
            .put("data".toByteArray()).putInt(pcm.size).put(pcm).array()
    }
    companion object {
        fun rms(samples: ShortArray, count: Int): Double {
            if (count <= 0) return 0.0
            var energy = 0.0
            for (index in 0 until count) { val value = samples[index].toDouble(); energy += value * value }
            return sqrt(energy / count)
        }
    }
}
