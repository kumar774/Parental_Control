package com.parentalcontrol.core.network.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.UUID

/**
 * Manages a per-installation random identifier and an Android Keystore-backed
 * ECDSA P-256 keypair used to sign single-use server auth challenges.
 *
 * Falls back cleanly to an ephemeral in-memory ECDSA keypair under JVM unit tests.
 */
object InstallationCredentialManager {
    private const val PREFS_NAME = "parent_install_security_prefs"
    private const val KEY_INSTALL_ID = "installation_id"
    private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val KEY_ALIAS = "parent_install_ec_p256_v1"

    @Volatile
    private var cachedInstallId: String? = null

    @Volatile
    private var jvmFallbackKeyPair: KeyPair? = null

    fun getInstallationId(context: Context?): String {
        cachedInstallId?.let { return it }
        if (context != null) {
            val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val existing = prefs.getString(KEY_INSTALL_ID, null)
            if (!existing.isNullOrBlank()) {
                cachedInstallId = existing
                return existing
            }
            val created = UUID.randomUUID().toString()
            prefs.edit().putString(KEY_INSTALL_ID, created).apply()
            cachedInstallId = created
            return created
        }
        val created = UUID.randomUUID().toString()
        cachedInstallId = created
        return created
    }

    fun getPublicKeyPem(context: Context?): String? {
        return try {
            val encoded = getOrCreatePublicKeyBytes(context) ?: return null
            val b64 = Base64.encodeToString(encoded, Base64.NO_WRAP)
            val chunked = b64.chunked(64).joinToString("\n")
            "-----BEGIN PUBLIC KEY-----\n$chunked\n-----END PUBLIC KEY-----"
        } catch (_: Exception) {
            null
        }
    }

    fun signChallenge(context: Context?, operation: String, challenge: String): String? {
        return try {
            val installId = getInstallationId(context)
            val canonical = "$operation|$installId|$challenge"
            val privateKey = getOrCreatePrivateKey(context) ?: return null
            val sig = Signature.getInstance("SHA256withECDSA")
            sig.initSign(privateKey)
            sig.update(canonical.toByteArray(Charsets.UTF_8))
            Base64.encodeToString(sig.sign(), Base64.NO_WRAP)
        } catch (_: Exception) {
            null
        }
    }

    private fun getOrCreatePublicKeyBytes(context: Context?): ByteArray? {
        return try {
            if (context != null) {
                val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
                if (!ks.containsAlias(KEY_ALIAS)) {
                    generateAndroidKeyStorePair()
                }
                ks.getCertificate(KEY_ALIAS)?.publicKey?.encoded
            } else {
                getOrCreateJvmFallbackPair().public.encoded
            }
        } catch (_: Exception) {
            getOrCreateJvmFallbackPair().public.encoded
        }
    }

    private fun getOrCreatePrivateKey(context: Context?): PrivateKey? {
        return try {
            if (context != null) {
                val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
                if (!ks.containsAlias(KEY_ALIAS)) {
                    generateAndroidKeyStorePair()
                }
                ks.getKey(KEY_ALIAS, null) as? PrivateKey
            } else {
                getOrCreateJvmFallbackPair().private
            }
        } catch (_: Exception) {
            getOrCreateJvmFallbackPair().private
        }
    }

    private fun generateAndroidKeyStorePair() {
        val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE_PROVIDER)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY
        )
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .build()
        kpg.initialize(spec)
        kpg.generateKeyPair()
    }

    private fun getOrCreateJvmFallbackPair(): KeyPair {
        jvmFallbackKeyPair?.let { return it }
        val kpg = KeyPairGenerator.getInstance("EC")
        kpg.initialize(ECGenParameterSpec("secp256r1"))
        val pair = kpg.generateKeyPair()
        jvmFallbackKeyPair = pair
        return pair
    }
}
