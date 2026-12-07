package com.parentalcontrol.child.service

import android.content.Intent
import com.parentalcontrol.child.receiver.BootCompletedReceiver
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.storage.PairingStatus
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.ConcurrentHashMap

class ChildMonitoringPersistenceTest {

    private class InMemorySharedPreferences : android.content.SharedPreferences {
        private val data = ConcurrentHashMap<String, Any?>()

        override fun getAll(): MutableMap<String, *> = HashMap(data)
        override fun getString(key: String?, defValue: String?): String? = data[key] as? String ?: defValue
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? {
            @Suppress("UNCHECKED_CAST")
            return (data[key] as? Set<String>)?.toMutableSet() ?: defValues
        }
        override fun getInt(key: String?, defValue: Int): Int = data[key] as? Int ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = data[key] as? Long ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = data[key] as? Float ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = data[key] as? Boolean ?: defValue
        override fun contains(key: String?): Boolean = data.containsKey(key)
        override fun edit(): android.content.SharedPreferences.Editor = Editor(data)
        override fun registerOnSharedPreferenceChangeListener(listener: android.content.SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(listener: android.content.SharedPreferences.OnSharedPreferenceChangeListener?) {}

        private class Editor(private val map: ConcurrentHashMap<String, Any?>) : android.content.SharedPreferences.Editor {
            private val updates = HashMap<String, Any?>()
            private var clearAll = false

            override fun putString(key: String?, value: String?) = apply { if (key != null) updates[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = apply {
                if (key != null) updates[key] = values?.toSet()
            }
            override fun putInt(key: String?, value: Int) = apply { if (key != null) updates[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) updates[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) updates[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) updates[key] = value }
            override fun remove(key: String?) = apply { if (key != null) updates[key] = null }
            override fun clear() = apply { clearAll = true }
            override fun commit(): Boolean {
                apply()
                return true
            }
            override fun apply() {
                if (clearAll) map.clear()
                updates.forEach { (k, v) -> if (v == null) map.remove(k) else map[k] = v }
            }
        }
    }

    @Test
    fun bootCompletedReceiverSupportsAllRequiredBootAndUpgradeActions() {
        val expected = listOf(
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_LOCKED_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED,
            Intent.ACTION_REBOOT,
            "android.intent.action.QUICKBOOT_POWERON"
        )
        expected.forEach { action ->
            assertTrue("Expected boot action $action to be supported", action in BootCompletedReceiver.SUPPORTED_BOOT_ACTIONS)
        }
        assertFalse(Intent.ACTION_VIEW in BootCompletedReceiver.SUPPORTED_BOOT_ACTIONS)
        assertFalse("" in BootCompletedReceiver.SUPPORTED_BOOT_ACTIONS)
    }

    @Test
    fun monitoringFinalizationGateRejectsUnpairedAndRevokedStates() {
        val storage = DeviceStorage.createForTesting(InMemorySharedPreferences())
        assertFalse(storage.isPairingFinalized())

        storage.savePairingSession(
            deviceId = "11111111-1111-4111-8111-111111111111",
            deviceToken = "dev-token",
            parentId = "22222222-2222-4222-8222-222222222222",
            childName = "Child",
            refreshToken = "refresh-token"
        )
        assertTrue(storage.isPairingFinalized())

        storage.markPairingRequiresRepair()
        assertFalse(storage.isPairingFinalized())
        assertTrue(storage.getSession().status == PairingStatus.PAIRING_REQUIRES_REPAIR)
    }

    @Test
    fun monitoringFinalizationInvariantHoldsAcrossRandomSessionTokens() {
        val statuses = listOf("", "token-a", "   ", "valid-token-123")
        statuses.forEach { tok ->
            val storage = DeviceStorage.createForTesting(InMemorySharedPreferences())
            if (tok.isNotBlank()) {
                storage.savePairingSession(
                    deviceId = "11111111-1111-4111-8111-111111111111",
                    deviceToken = tok,
                    parentId = "22222222-2222-4222-8222-222222222222",
                    childName = "Child",
                    refreshToken = "refresh"
                )
                assertTrue(storage.isPairingFinalized())
                storage.clearPairingSession()
                assertFalse(storage.isPairingFinalized())
            } else {
                assertFalse(storage.isPairingFinalized())
            }
        }
    }
}
