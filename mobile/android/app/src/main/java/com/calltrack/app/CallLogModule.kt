package com.calltrack.app

import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Build
import android.provider.CallLog
import android.provider.Settings
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule

class CallLogModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    companion object {
        @Volatile private var instance: ReactApplicationContext? = null

        fun emitCallEnded(
            clientCallId: String,
            contactNumber: String, contactName: String,
            callType: String, duration: Int, timestamp: Long,
        ) {
            val ctx = instance ?: return
            try {
                val params = Arguments.createMap().apply {
                    putString("clientCallId",  clientCallId)
                    putString("contactNumber", contactNumber)
                    putString("contactName",   contactName)
                    putString("callType",      callType)
                    putInt("duration",         duration)
                    putDouble("timestamp",     timestamp.toDouble())
                }
                ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit("onCallEnded", params)
            } catch (_: Exception) {}
        }

        fun emitPendingCallAvailable() {
            val ctx = instance ?: return
            try {
                ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit("onPendingCallAvailable", null)
            } catch (_: Exception) {}
        }
    }

    init {
        instance = reactContext
    }

    override fun getName() = "CallLogModule"

    private fun prefs(): SharedPreferences =
        reactApplicationContext.getSharedPreferences("CallTrackPrefs", android.content.Context.MODE_PRIVATE)

    @ReactMethod
    fun getCallLogsSince(sinceTimestamp: Double, subscriptionId: Double, slotIndex: Double, promise: Promise) {
        try {
            val since  = sinceTimestamp.toLong()
            val subId  = subscriptionId.toInt()
            val slotId = slotIndex.toInt()

            val allowed = SimFilter.accountIdsFor(reactApplicationContext, subId, slotId)

            val cursor = reactApplicationContext.contentResolver.query(
                CallLog.Calls.CONTENT_URI,
                arrayOf(
                    CallLog.Calls.NUMBER,
                    CallLog.Calls.CACHED_NAME,
                    CallLog.Calls.TYPE,
                    CallLog.Calls.DATE,
                    CallLog.Calls.DURATION,
                    CallLog.Calls.PHONE_ACCOUNT_ID,
                ),
                "${CallLog.Calls.DATE} >= ?",
                arrayOf(since.toString()),
                "${CallLog.Calls.DATE} DESC"
            )

            val results = Arguments.createArray()
            cursor?.use {
                val numCol      = it.getColumnIndex(CallLog.Calls.NUMBER)
                val nameCol     = it.getColumnIndex(CallLog.Calls.CACHED_NAME)
                val typeCol     = it.getColumnIndex(CallLog.Calls.TYPE)
                val dateCol     = it.getColumnIndex(CallLog.Calls.DATE)
                val durationCol = it.getColumnIndex(CallLog.Calls.DURATION)
                val accountCol  = it.getColumnIndex(CallLog.Calls.PHONE_ACCOUNT_ID)

                while (it.moveToNext()) {
                    if (accountCol != -1 && !SimFilter.matches(allowed, it.getString(accountCol))) continue
                    val callTypeStr = when (it.getInt(typeCol)) {
                        CallLog.Calls.INCOMING_TYPE -> "incoming"
                        CallLog.Calls.OUTGOING_TYPE -> "outgoing"
                        CallLog.Calls.MISSED_TYPE   -> "missed"
                        CallLog.Calls.REJECTED_TYPE -> "rejected"
                        else                        -> "unknown"
                    }
                    val rowNumber    = it.getString(numCol) ?: ""
                    val rowTimestamp = it.getLong(dateCol)
                    val entry = Arguments.createMap().apply {
                        putString("clientCallId",  PendingCallStore.clientCallId(rowNumber, rowTimestamp))
                        putString("contactNumber", rowNumber)
                        putString("contactName",   it.getString(nameCol) ?: "")
                        putString("callType",      callTypeStr)
                        putDouble("timestamp",     rowTimestamp.toDouble())
                        putInt("duration",         it.getInt(durationCol))
                    }
                    results.pushMap(entry)
                }
            }
            promise.resolve(results)
        } catch (e: Exception) {
            promise.reject("GET_CALL_LOGS_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun setTrackedSim(subscriptionId: Int) {
        prefs().edit().putInt("tracked_sub_id", subscriptionId).apply()
    }

    @ReactMethod
    fun setTrackedSimSlot(slotIndex: Int) {
        prefs().edit().putInt("tracked_sim_slot", slotIndex).apply()
    }

    @ReactMethod
    fun getPendingCall(promise: Promise) {
        try {
            val call = PendingCallStore.peekOldest(reactApplicationContext)
            if (call == null) {
                promise.resolve(null)
                return
            }
            val result = Arguments.createMap().apply {
                putString("clientCallId",  call.clientCallId)
                putString("contactNumber", call.number)
                putString("contactName",   call.name)
                putString("callType",      call.type)
                putInt("duration",         call.duration)
                putDouble("timestamp",     call.timestamp.toDouble())
            }
            promise.resolve(result)
        } catch (e: Exception) {
            promise.reject("GET_PENDING_CALL_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun clearPendingCall(promise: Promise) {
        try {
            // Removes only the oldest queued entry (the one the caller just handled) —
            // any calls queued behind it stay pending for the next getPendingCall().
            PendingCallStore.removeOldest(reactApplicationContext)
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("CLEAR_PENDING_CALL_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun checkOverlayPermission(promise: Promise) {
        promise.resolve(Settings.canDrawOverlays(reactApplicationContext))
    }

    @ReactMethod
    fun isIgnoringBatteryOptimizations(promise: Promise) {
        try {
            val ctx = reactApplicationContext
            val pm = ctx.getSystemService(android.content.Context.POWER_SERVICE) as android.os.PowerManager
            promise.resolve(pm.isIgnoringBatteryOptimizations(ctx.packageName))
        } catch (e: Exception) {
            // Reporting "already exempt" on an unexpected failure would hide the setup row and
            // leave the user with no way to fix a service the OEM is freezing.
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun requestIgnoreBatteryOptimizations() {
        val ctx = reactApplicationContext
        runCatching {
            val intent = Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:${ctx.packageName}")
            ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
            ctx.startActivity(intent)
        }.onFailure {
            // Some OEM builds block the direct request dialog — fall back to the system list
            // so the user can still find the app and exempt it manually.
            runCatching {
                ctx.startActivity(
                    Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                        .apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
                )
            }
        }
    }

    @ReactMethod
    fun canUseFullScreenIntent(promise: Promise) {
        // Only gateable from API 34 — below that a full-screen intent is always honoured.
        if (Build.VERSION.SDK_INT < 34) { promise.resolve(true); return }
        try {
            val nm = reactApplicationContext.getSystemService(android.app.NotificationManager::class.java)
            promise.resolve(nm.canUseFullScreenIntent())
        } catch (e: Exception) {
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun openFullScreenIntentSettings() {
        if (Build.VERSION.SDK_INT < 34) return
        val ctx = reactApplicationContext
        runCatching {
            val intent = Intent(
                Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                Uri.parse("package:${ctx.packageName}")
            ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
            ctx.startActivity(intent)
        }
    }

    @ReactMethod
    fun openOverlaySettings() {
        val ctx = reactApplicationContext
        val miuiLaunched = runCatching {
            val intent = Intent("miui.intent.action.APP_PERM_EDITOR").apply {
                setClassName(
                    "com.miui.securitycenter",
                    "com.miui.permcenter.permissions.PermissionsEditorActivity"
                )
                putExtra("extra_pkgname", ctx.packageName)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            ctx.startActivity(intent)
        }.isSuccess

        if (!miuiLaunched) {
            runCatching {
                val intent = Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:${ctx.packageName}")
                ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
                ctx.startActivity(intent)
            }
        }
    }

    @ReactMethod
    fun startCallTrackService() {
        val ctx = reactApplicationContext
        val intent = Intent(ctx, CallTrackService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ctx.startForegroundService(intent)
        } else {
            ctx.startService(intent)
        }
    }

    @ReactMethod
    fun stopCallTrackService() {
        val ctx = reactApplicationContext
        ctx.stopService(Intent(ctx, CallTrackService::class.java))
    }

    @ReactMethod
    fun bringAppToForeground() {
        val ctx = reactApplicationContext
        runCatching {
            val intent = ctx.packageManager
                .getLaunchIntentForPackage(ctx.packageName)
                ?.apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP }
                ?: return

            if (Settings.canDrawOverlays(ctx)) {
                ctx.startActivity(intent)
            } else {
                // No overlay permission — startActivity() from here would be silently
                // blocked by the background-activity-launch restriction (Android 10+).
                CallTrackService.showPopupFallbackNotification(ctx, intent)
            }
        }
    }
}
