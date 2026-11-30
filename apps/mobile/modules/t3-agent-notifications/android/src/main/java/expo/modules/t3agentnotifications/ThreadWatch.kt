package expo.modules.t3agentnotifications

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import java.lang.ref.WeakReference

/**
 * Keeps the app's own server connections, and the JS that watches them for finished threads,
 * running while the app is in the background. There is no push here (no FCM in this build), so
 * the process has to stay alive: a foreground service on its own silent channel, plus a headless
 * JS task so React Native keeps firing timers (reconnects, heartbeats, the finish hold) while no
 * activity is resumed.
 */
class ThreadWatchService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val notification = ThreadWatch.notification(this)
    try {
      if (Build.VERSION.SDK_INT >= 34) {
        startForeground(
          ThreadWatch.NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
        )
      } else {
        startForeground(ThreadWatch.NOTIFICATION_ID, notification)
      }
    } catch (error: RuntimeException) {
      // Android 12+ refuses background starts outside its exemptions; give up quietly.
      Log.w(ThreadWatch.TAG, "Background connection service could not start", error)
      ThreadWatch.serviceStopped()
      stopSelf(startId)
      return START_NOT_STICKY
    }
    ThreadWatch.serviceStarted()
    // The app may have come back, or lost its connections, while this start was pending.
    // Stopping only after startForeground avoids the platform's missed-start crash.
    if (!ThreadWatch.shouldKeepRunning(this)) {
      ThreadWatch.serviceStopped()
      stopSelf(startId)
    }
    // Without the JS runtime a restarted service would watch nothing.
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    ThreadWatch.serviceStopped()
    super.onDestroy()
  }
}

object ThreadWatch : DefaultLifecycleObserver {
  const val TAG = "T3ThreadWatch"
  const val CHANNEL = "background-connection"
  const val NOTIFICATION_ID = 73002
  const val TASK_KEY = "T3ThreadWatchKeepAlive"
  private const val STORE = "t3-thread-watch"
  private const val BATTERY_ASKED = "batteryExemptionRequested"

  private val main = Handler(Looper.getMainLooper())
  private var appContext: Context? = null
  private var reactContext = WeakReference<ReactContext>(null)
  private var observing = false

  @Volatile var wanted = false
    private set
  @Volatile var runningCount = 0
    private set
  @Volatile var connectedCount = 0
    private set
  @Volatile var serviceRunning = false
    private set
  @Volatile private var foreground = true
  private var taskId: Int? = null

  /** Called when the native module is created; observes the whole process's visibility. */
  fun attach(context: Context, react: ReactContext?) {
    appContext = context.applicationContext
    if (react != null) reactContext = WeakReference(react)
    // Visibility comes only from onStart/onStop: sampling it during launch, before the first
    // activity starts, would read as background and start the service for a moment.
    main.post {
      if (!observing) {
        observing = true
        ProcessLifecycleOwner.get().lifecycle.addObserver(this)
      }
    }
  }

  /** JS reports whether anything is connected and how many threads are working. */
  fun update(context: Context, wanted: Boolean, running: Int, connected: Int) {
    appContext = context.applicationContext
    val changed = this.wanted != wanted || runningCount != running || connectedCount != connected
    this.wanted = wanted
    runningCount = running.coerceAtLeast(0)
    connectedCount = connected.coerceAtLeast(0)
    if (!changed) return
    main.post { reconcile(context.applicationContext) }
  }

  override fun onStart(owner: LifecycleOwner) {
    foreground = true
    appContext?.let { reconcile(it) }
  }

  override fun onStop(owner: LifecycleOwner) {
    foreground = false
    // Start right away: Android lets an app that just left the foreground start a foreground
    // service for a few seconds, and always when it is exempt from battery optimizations.
    appContext?.let { reconcile(it) }
  }

  /** The decision, kept pure for tests. */
  fun shouldRun(wanted: Boolean, foreground: Boolean, notificationsEnabled: Boolean): Boolean =
    wanted && !foreground && notificationsEnabled

  internal fun shouldKeepRunning(context: Context): Boolean = shouldRun(
    wanted,
    foreground,
    NotificationManagerCompat.from(context).areNotificationsEnabled()
  )

  private fun reconcile(context: Context) {
    if (shouldKeepRunning(context)) {
      if (serviceRunning) {
        refreshNotification(context)
      } else {
        start(context)
      }
    } else {
      stop(context)
    }
  }

  private fun start(context: Context) {
    channel(context)
    try {
      ContextCompat.startForegroundService(context, Intent(context, ThreadWatchService::class.java))
    } catch (error: RuntimeException) {
      Log.w(TAG, "Background connection service start refused", error)
      return
    }
    startTask()
  }

  private fun stop(context: Context) {
    finishTask()
    // A start still pending checks shouldKeepRunning once it is foreground, then stops itself.
    if (serviceRunning) {
      context.stopService(Intent(context, ThreadWatchService::class.java))
    }
  }

  internal fun serviceStarted() {
    serviceRunning = true
  }

  internal fun serviceStopped() {
    serviceRunning = false
    main.post { finishTask() }
  }

  private fun startTask() {
    if (taskId != null) return
    val react = reactContext.get() ?: return
    try {
      taskId = HeadlessJsTaskContext.getInstance(react).startTask(
        HeadlessJsTaskConfig(TASK_KEY, Arguments.createMap(), 0, true)
      )
    } catch (error: RuntimeException) {
      Log.w(TAG, "Keep-alive JS task could not start", error)
    }
  }

  private fun finishTask() {
    val id = taskId ?: return
    taskId = null
    reactContext.get()?.let { HeadlessJsTaskContext.getInstance(it).finishTask(id) }
  }

  fun title(running: Int): String =
    if (running <= 0) "Watching threads" else "Watching threads · $running running"

  fun text(connected: Int): String =
    when (connected) {
      0 -> "Reconnecting…"
      1 -> "Connected to 1 environment"
      else -> "Connected to $connected environments"
    }

  internal fun notification(context: Context): Notification {
    channel(context)
    val icon = context.resources.getIdentifier("notification_icon", "drawable", context.packageName)
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
    val open = launch?.let {
      PendingIntent.getActivity(
        context,
        NOTIFICATION_ID,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    }
    return NotificationCompat.Builder(context, CHANNEL)
      .setSmallIcon(if (icon != 0) icon else android.R.drawable.ic_dialog_info)
      .setContentTitle(title(runningCount))
      .setContentText(text(connectedCount))
      .setContentIntent(open)
      .setOngoing(true)
      .setSilent(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .build()
  }

  @SuppressLint("MissingPermission")
  private fun refreshNotification(context: Context) {
    if (NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, notification(context))
    }
  }

  fun channel(context: Context) {
    if (Build.VERSION.SDK_INT < 26) return
    val channel = NotificationChannel(
      CHANNEL,
      "Background connection",
      NotificationManager.IMPORTANCE_LOW
    ).apply {
      description = "Keeps T3 Code connected so it can tell you when a thread finishes. " +
        "You can hide this channel; notifications for threads use their own channel."
      setShowBadge(false)
      setSound(null, null)
      enableVibration(false)
    }
    context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
  }

  /**
   * Asks once, through the system dialog, to exempt the app from battery optimizations so the
   * connection survives Doze. Returns whether the dialog was shown.
   */
  @SuppressLint("BatteryLife")
  fun requestBatteryExemptionOnce(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < 23) return false
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    if (prefs.getBoolean(BATTERY_ASKED, false)) return false
    val power = context.getSystemService(PowerManager::class.java)
    if (power.isIgnoringBatteryOptimizations(context.packageName)) return false
    prefs.edit().putBoolean(BATTERY_ASKED, true).apply()
    return try {
      context.startActivity(
        Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
          .setData(Uri.parse("package:${context.packageName}"))
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      )
      true
    } catch (_: ActivityNotFoundException) {
      false
    }
  }

  fun isIgnoringBatteryOptimizations(context: Context): Boolean =
    Build.VERSION.SDK_INT < 23 ||
      context.getSystemService(PowerManager::class.java)
        .isIgnoringBatteryOptimizations(context.packageName)
}
