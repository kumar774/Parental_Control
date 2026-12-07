package com.parentalcontrol.child.receiver

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.parentalcontrol.child.service.ChildMonitoringService
import com.parentalcontrol.child.storage.DeviceStorage

/**
 * BroadcastReceiver triggered on system boot or package replacement to restore ongoing
 * child monitoring service and enqueue periodic background sync.
 */
class BootCompletedReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action
        Log.i(TAG, "BootCompletedReceiver triggered with action: $action")

        if (action in SUPPORTED_BOOT_ACTIONS) {
            val storage = DeviceStorage.getInstance(context)
            if (storage.isPairingFinalized()) {
                Log.i(TAG, "Device pairing is finalized; restoring persistent monitoring service.")
                ChildMonitoringService.startSafely(context)
            } else if (storage.getPendingPairAck() != null) {
                Log.i(TAG, "Device has pending ACK on boot. Scheduling background ACK retry.")
                com.parentalcontrol.child.network.PairAckRetryManager.scheduleBackgroundRetry(context)
            } else {
                Log.d(TAG, "Device is not paired; ignoring boot event.")
            }
        }
    }

    companion object {
        private const val TAG = "BootCompletedReceiver"
        internal val SUPPORTED_BOOT_ACTIONS = setOf(
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_LOCKED_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED,
            Intent.ACTION_REBOOT,
            "android.intent.action.QUICKBOOT_POWERON"
        )
    }
}
