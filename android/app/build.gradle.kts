import java.util.Properties
plugins {
    alias(libs.plugins.android.application)
}

val tabletLocal = Properties().apply {
    val file = rootProject.file("tablet-local.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}
val pioneerHost = tabletLocal.getProperty("pioneerAddress", "").trim()
require(pioneerHost.isEmpty() || pioneerHost.split('.').let { parts ->
    parts.size == 4 && parts.all { it.matches(Regex("[0-9]{1,3}")) && it.toInt() in 0..255 }
}) { "pioneerAddress deve ser um IPv4." }

android {
    namespace = "com.example.tabletprojeto2"
    compileSdk {
        version = release(36) {
            minorApiLevel = 1
        }
    }

    defaultConfig {
        applicationId = "com.example.tabletprojeto2"
        minSdk = 24
        targetSdk = 36
        versionCode = 111
        versionName = "2.23.76"
        buildConfigField("String", "PIONEER_ADDRESS", "\"$pioneerHost\"")

    }

    androidResources { noCompress += "tflite" }

    buildTypes {
        debug {
            isDebuggable = false
        }
        release {
            optimization {
                enable = false
            }
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    buildFeatures {
        buildConfig = true
    }
}

abstract class BundlePanelAssets @javax.inject.Inject constructor(
    private val fileOperations: FileSystemOperations
) : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val panelHtml: RegularFileProperty

    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val webAssets: DirectoryProperty

    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @TaskAction
    fun bundle() {
        fileOperations.sync {
            from(panelHtml) { into("web") }
            from(webAssets) { into("web/assets") }
            into(outputDirectory)
        }
    }
}

abstract class GenerateLocalNetworkConfig : DefaultTask() {
    @get:Input abstract val receiver: Property<String>
    @get:OutputDirectory abstract val destination: DirectoryProperty

    @TaskAction
    fun generate() {
        val domain = receiver.get().takeIf { it.isNotEmpty() }?.let {
            """<domain includeSubdomains="false">$it</domain>"""
        }.orEmpty()
        val file = destination.file("xml/network_security_config.xml").get().asFile
        file.parentFile.mkdirs()
        file.writeText("""
            <network-security-config>
                <base-config cleartextTrafficPermitted="false" />
                <domain-config cleartextTrafficPermitted="true">
                    <domain includeSubdomains="false">127.0.0.1</domain>
                    $domain
                </domain-config>
            </network-security-config>
        """.trimIndent())
    }
}

androidComponents.onVariants { variant ->
    val localNetwork = tasks.register<GenerateLocalNetworkConfig>("generate${variant.name.replaceFirstChar { it.uppercaseChar() }}LocalNetworkConfig") {
        receiver.set(pioneerHost)
        destination.set(layout.buildDirectory.dir("generated/local-network/${variant.name}"))
    }
    variant.sources.res?.addGeneratedSourceDirectory(localNetwork, GenerateLocalNetworkConfig::destination)
    val panelRoot = rootProject.layout.projectDirectory.dir("..")
    val bundlePanelAssets = tasks.register<BundlePanelAssets>(
        "bundle${variant.name.replaceFirstChar { it.uppercaseChar() }}PanelAssets"
    ) {
        panelHtml.set(panelRoot.file("index.html"))
        webAssets.set(panelRoot.dir("assets"))
    }
    variant.sources.assets?.addGeneratedSourceDirectory(bundlePanelAssets, BundlePanelAssets::outputDirectory)
}

dependencies {
    implementation("com.google.ai.edge.litert:litert:1.4.2")
    implementation("com.google.mediapipe:tasks-vision:0.10.32")
    implementation("com.alphacephei:vosk-android:0.3.75@aar")
    implementation("net.java.dev.jna:jna:5.18.1@aar")
    implementation("com.google.mlkit:face-detection:16.1.7")
    testImplementation("junit:junit:4.13.2")
    implementation(libs.androidx.activity)
    implementation(libs.androidx.core)
}
