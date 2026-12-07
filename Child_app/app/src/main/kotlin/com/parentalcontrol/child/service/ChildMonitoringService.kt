package com.parentalcontrol.child.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.parentalcontrol.child.R
import com.parentalcontrol.child.network.ChildRestClient
import com.parentalcontrol.child.network.HeartbeatOutcome
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.ui.MainActivity
import com.parentalcontrol.child.worker.HeartbeatWorker
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Persistent foreground monitoring service for Child Guard across Android 8 (API 26) to Android 17 (API 37).
 *
 * Uses `specialUse` foreground service type on API 34+ (avoiding the 6-hour `dataSync` timeout on
 * Android 15+), returns `START_STICKY`, maintains a cancellable periodic heartbeat loop, and pairs
 * with WorkManager (`HeartbeatWorker`) + system-bound services for 24x7 self-healing.
 */
class ChildMonitoringService : Service() {

    private val serviceJob = Job()
    private val serviceScope = CoroutineScope(Dispatchers.IO + serviceJob)
    private var activeSyncJob: Job? = null
    private val networkReconnectSignal = Channel<Unit>(Channel.CONFLATED)
    @Volatile
    private var sawNetworkLossOrFailure = false
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        registerNetworkReconnectCallback()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val storage = DeviceStorage.getInstance(applicationContext)
        if (!storage.isPairingFinalized()) {
            Log.w(TAG, "ChildMonitoringService started while device pairing is not finalized. Stopping service immediately.")
            MonitoringStateManager.updateState(MonitoringState.Offline("Device pairing not finalized"))
            stopSelf(startId)
            return START_NOT_STICKY
        }

        MonitoringStateManager.updateState(MonitoringState.Paired)
        startForegroundNotification()

        // Ensure WorkManager periodic sync is always enqueued as a background safety net
        HeartbeatWorker.schedulePeriodic(applicationContext)

        // Keep one persistent monitoring loop alive rather than restarting on every startId
        if (activeSyncJob?.isActive != true) {
            activeSyncJob = runMonitoringLoop(storage)
        }

        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "Foreground service timeout reached for startId=$startId fgsType=$fgsType; stopping service cleanly.")
        activeSyncJob?.cancel()
        stopSelf(startId)
    }

    private fun startForegroundNotification() {
        val notificationIntent = Intent(this, MainActivity::class.java)
        val pendingIntent = PendingIntent.getActivity(
            this,
            0,
            notificationIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        val notification: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Child Guard")
            .setContentText("Device protection is active")
            .setSmallIcon(R.drawable.ic_notification_shield)
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun runMonitoringLoop(storage: DeviceStorage): Job = serviceScope.launch {
        while (isActive) {
            if (!storage.isPairingFinalized()) {
                MonitoringStateManager.updateState(MonitoringState.Offline("Device pairing not finalized"))
                stopSelf()
                return@launch
            }
            val keepRunning = performHeartbeatOnce(storage)
            if (!keepRunning) {
                stopSelf()
                return@launch
            }
            withTimeoutOrNull(HEARTBEAT_INTERVAL_MS) {
                networkReconnectSignal.receive()
            }
        }
    }

    private suspend fun performHeartbeatOnce(storage: DeviceStorage): Boolean {
        val session = storage.getSession()
        val token = session.deviceToken
        if (token.isNullOrBlank()) {
            Log.w(TAG, "Missing device token in session. Marking repair and stopping service.")
            storage.markPairingRequiresRepair()
            MonitoringStateManager.updateState(MonitoringState.CredentialsRevoked("Missing device token"))
            return false
        }

        MonitoringStateManager.updateState(MonitoringState.Reconnecting)
        val (batteryPct, isCharging) = HeartbeatWorker.getBatteryStatus(applicationContext)
        val isAdminActive = HeartbeatWorker.isDeviceAdminActive(applicationContext)

        return when (val outcome = ChildRestClient.instance.sendHeartbeat(
            deviceToken = token,
            batteryPct = batteryPct,
            isCharging = isCharging,
            deviceAdminActive = isAdminActive
        )) {
            is HeartbeatOutcome.Success -> {
                sawNetworkLossOrFailure = false
                val now = System.currentTimeMillis()
                storage.saveLastSeen(now)
                MonitoringStateManager.updateState(MonitoringState.Online)
                MonitoringStateManager.updateState(MonitoringState.LastSeen(now))
                if (storage.pendingSetupCompleteSync) {
                    ChildRestClient.instance.completeBasicSetup(storage)
                }
                runCatching {
                    com.parentalcontrol.child.permissions.syncPermissionsWithBackend(applicationContext, storage)
                }
                true
            }
            is HeartbeatOutcome.TokenExpiredOrRevoked -> {
                Log.w(TAG, "Heartbeat rejected with ${outcome.statusCode}. Attempting token refresh...")
                val refreshToken = session.refreshToken
                if (!refreshToken.isNullOrBlank()) {
                    val refreshResult = ChildRestClient.instance.refreshDeviceToken(refreshToken, session.deviceId)
                    if (refreshResult.success && !refreshResult.deviceToken.isNullOrBlank()) {
                        Log.i(TAG, "Token successfully refreshed during background sync.")
                        storage.updateTokens(refreshResult.deviceToken, refreshResult.refreshToken)
                        val now = System.currentTimeMillis()
                        storage.saveLastSeen(now)
                        MonitoringStateManager.updateState(MonitoringState.Online)
                        MonitoringStateManager.updateState(MonitoringState.LastSeen(now))
                        if (storage.pendingSetupCompleteSync) {
                            ChildRestClient.instance.completeBasicSetup(storage)
                        }
                        runCatching {
                            com.parentalcontrol.child.permissions.syncPermissionsWithBackend(applicationContext, storage)
                        }
                        return true
                    }
                }
                Log.e(TAG, "Device credentials permanently revoked on server. Resetting to PAIRING_REQUIRES_REPAIR.")
                storage.markPairingRequiresRepair()
                MonitoringStateManager.updateState(MonitoringState.CredentialsRevoked(outcome.message))
                HeartbeatWorker.cancelPeriodic(applicationContext)
                false
            }
            is HeartbeatOutcome.TransientError -> {
                sawNetworkLossOrFailure = true
                Log.w(TAG, "Transient error during background heartbeat: ${outcome.message}")
                MonitoringStateManager.updateState(MonitoringState.Offline(outcome.message))
                true
            }
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Guardian Kids Protection Service",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Shows active background protection and device monitoring status"
                setShowBadge(false)
            }
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            manager?.createNotificationChannel(channel)
        }
    }

    private fun registerNetworkReconnectCallback() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (sawNetworkLossOrFailure) {
                    sawNetworkLossOrFailure = false
                    Log.i(TAG, "Network restored; triggering immediate heartbeat sync.")
                    networkReconnectSignal.trySend(Unit)
                }
            }

            override fun onLost(network: Network) {
                sawNetworkLossOrFailure = true
            }
        }
        runCatching {
            cm.registerDefaultNetworkCallback(callback)
            connectivityManager = cm
            networkCallback = callback
        }.onFailure { err ->
            Log.w(TAG, "Unable to register default network callback: ${err.message}")
        }
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        Log.i(TAG, "Task removed from recents; ensuring background monitoring remains scheduled.")
        startSafely(applicationContext)
    }

    override fun onDestroy() {
        super.onDestroy()
        networkCallback?.let { cb ->
            runCatching { connectivityManager?.unregisterNetworkCallback(cb) }
        }
        networkCallback = null
        connectivityManager = null
        networkReconnectSignal.close()
        serviceScope.cancel()
        Log.i(TAG, "ChildMonitoringService destroyed")
    }

    companion object {
        private const val TAG = "ChildMonitoringService"
        private const val CHANNEL_ID = "guardian_kids_monitoring_channel"
        private const val NOTIFICATION_ID = 4001
        private const val HEARTBEAT_INTERVAL_MS = 60_000L

        /**
         * Safely starts [ChildMonitoringService] when pairing is finalized and schedules
         * [HeartbeatWorker] as a background fallback. Never throws on Android 12+ background FGS limits.
         */
        fun startSafely(context: Context): Boolean {
            val appCtx = context.applicationContext
            val storage = DeviceStorage.getInstance(appCtx)
            if (!storage.isPairingFinalized()) return false
            HeartbeatWorker.schedulePeriodic(appCtx)
            return try {
                ContextCompat.startForegroundService(appCtx, Intent(appCtx, ChildMonitoringService::class.java))
                true
            } catch (e: IllegalStateException) {
                Log.w(TAG, "Foreground service start deferred to WorkManager: ${e.message}")
                false
            } catch (e: SecurityException) {
                Log.w(TAG, "Foreground service start blocked by security policy: ${e.message}")
                false
            }
        }
    }
}

/** Accessibility service binding that keeps Child Guard system-bound and revives monitoring. */
class ChildAccessibilityService : android.accessibilityservice.AccessibilityService() {
    override fun onServiceConnected() {
        super.onServiceConnected()
        ChildMonitoringService.startSafely(applicationContext)
    }

    override fun onAccessibilityEvent(event: android.view.accessibility.AccessibilityEvent?) = Unit
    override fun onInterrupt() = Unit
}

/** Notification listener binding that keeps Child Guard system-bound and revives monitoring. */
class ChildNotificationListenerService : android.service.notification.NotificationListenerService() {
    override fun onListenerConnected() {
        super.onListenerConnected()
        ChildMonitoringService.startSafely(applicationContext)
    }
}
