package expo.modules.t3agentnotifications

import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.provider.Settings
import com.facebook.react.bridge.ReactContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3AgentNotificationsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3AgentNotifications")

    OnCreate {
      appContext.reactContext?.let {
        ThreadWatch.attach(it, it as? ReactContext)
      }
    }

    Function("postLocalAlert") { scheme: String, data: Map<String, String> ->
      appContext.reactContext?.let { AgentNotifications.postLocalAlert(it, scheme, data) } ?: false
    }

    Function("setThreadWatchState") { wanted: Boolean, running: Int, connected: Int ->
      appContext.reactContext?.let {
        ThreadWatch.attach(it, it as? ReactContext)
        ThreadWatch.update(it, wanted, running, connected)
      }
    }

    Function("getThreadWatchStatus") {
      val context = appContext.reactContext
      mapOf(
        "serviceRunning" to ThreadWatch.serviceRunning,
        "wanted" to ThreadWatch.wanted,
        "ignoringBatteryOptimizations" to
          (context?.let { ThreadWatch.isIgnoringBatteryOptimizations(it) } ?: false),
      )
    }

    Function("requestBatteryExemptionOnce") {
      appContext.reactContext?.let { ThreadWatch.requestBatteryExemptionOnce(it) } ?: false
    }

    Function("configure") {
        deviceId: String,
        userId: String,
        scheme: String,
        ongoingEnabled: Boolean
      ->
      appContext.reactContext?.let {
        AgentNotifications.configure(it, deviceId, userId, scheme, ongoingEnabled)
      }
    }

    Function("clear") {
      appContext.reactContext?.let { AgentNotifications.clear(it) }
    }

    Function("showShowcaseActivity") { scheme: String, data: Map<String, String> ->
      appContext.reactContext?.let { AgentNotifications.showcase(it, scheme, data) }
    }

    Function("setThreadOnScreen") { path: String? ->
      AgentNotifications.setThreadOnScreen(path)
    }

    Function("openLiveUpdateSettings") {
      val context = appContext.reactContext
      if (context == null || Build.VERSION.SDK_INT < 36) {
        false
      } else {
        try {
          context.startActivity(
            Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS)
              .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
              .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          )
          true
        } catch (_: ActivityNotFoundException) {
          false
        }
      }
    }
  }
}
