package com.eddy.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal data class HomeAccess(val address: String, val user: String, val password: String) {
    companion object {
        private const val alias = "eddy-home-access"

        private fun key(): SecretKey {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            return store.getKey(alias, null) as? SecretKey ?: KeyGenerator
                .getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                    init(KeyGenParameterSpec.Builder(alias,
                        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
                    generateKey()
                }
        }

        fun read(context: Context): HomeAccess? = runCatching {
            val saved = context.getSharedPreferences(alias, Context.MODE_PRIVATE).getString("connection", null)
                ?: return null
            val bytes = Base64.decode(saved, Base64.NO_WRAP)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
            val data = JSONObject(cipher.doFinal(bytes.copyOfRange(12, bytes.size)).toString(Charsets.UTF_8))
            HomeAccess(data.getString("address"), data.getString("user"), data.getString("password"))
        }.getOrNull()

        fun save(context: Context, access: HomeAccess): Boolean = runCatching {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key())
            val data = JSONObject().put("address", access.address).put("user", access.user).put("password", access.password)
            val encoded = Base64.encodeToString(cipher.iv + cipher.doFinal(data.toString().toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
            context.getSharedPreferences(alias, Context.MODE_PRIVATE).edit().putString("connection", encoded).commit()
        }.getOrDefault(false)
    }
}
