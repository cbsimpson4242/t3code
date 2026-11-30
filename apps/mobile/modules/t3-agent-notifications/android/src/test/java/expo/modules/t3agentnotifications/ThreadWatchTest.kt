package expo.modules.t3agentnotifications

import android.app.Activity
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.os.Looper
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.ProcessLifecycleOwner
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33, 36], manifest = Config.NONE)
class ThreadWatchTest {
  private lateinit var context: Application
  private lateinit var manager: NotificationManager
  private lateinit var lifecycle: LifecycleRegistry

  @Before
  fun setUp() {
    context = RuntimeEnvironment.getApplication()
    manager = context.getSystemService(NotificationManager::class.java)
    shadowOf(manager).setNotificationsEnabled(true)
    lifecycle = ProcessLifecycleOwner.get().lifecycle as LifecycleRegistry
    lifecycle.currentState = Lifecycle.State.RESUMED

    val launcher = ComponentName(context, Activity::class.java)
    shadowOf(context.packageManager).addActivityIfNotPresent(launcher)
    shadowOf(context.packageManager).addIntentFilterForActivity(
      launcher,
      IntentFilter(Intent.ACTION_MAIN).apply { addCategory(Intent.CATEGORY_LAUNCHER) }
    )
    AgentNotifications.clear(context)
    AgentNotifications.setThreadOnScreen(null)
    ThreadWatch.update(context, false, 0, 0)
    ThreadWatch.attach(context, null)
    idle()
    while (shadowOf(context).nextStartedService != null) Unit
  }

  private fun idle() = shadowOf(Looper.getMainLooper()).idle()

  private fun alert(id: String) = mapOf(
    "alert_id" to id,
    "alert_title" to "Fix the login page",
    "alert_body" to "Website · Finished",
    "alert_path" to "/threads/environment/thread",
    "alert_group" to "thread-watch:environment/thread",
  )

  @Test
  fun runsOnlyInTheBackgroundWhileWantedAndNotificationsAreAllowed() {
    assertTrue(ThreadWatch.shouldRun(wanted = true, foreground = false, notificationsEnabled = true))
    assertFalse(ThreadWatch.shouldRun(wanted = true, foreground = true, notificationsEnabled = true))
    assertFalse(ThreadWatch.shouldRun(wanted = false, foreground = false, notificationsEnabled = true))
    assertFalse(ThreadWatch.shouldRun(wanted = true, foreground = false, notificationsEnabled = false))
  }

  @Test
  fun describesRunningThreadsAndConnections() {
    assertEquals("Watching threads", ThreadWatch.title(0))
    assertEquals("Watching threads · 2 running", ThreadWatch.title(2))
    assertEquals("Reconnecting…", ThreadWatch.text(0))
    assertEquals("Connected to 1 environment", ThreadWatch.text(1))
    assertEquals("Connected to 3 environments", ThreadWatch.text(3))
  }

  @Test
  fun backgroundingStartsTheServiceOnlyWhenSomethingIsConnected() {
    lifecycle.currentState = Lifecycle.State.CREATED
    idle()
    assertNull(shadowOf(context).nextStartedService)

    lifecycle.currentState = Lifecycle.State.RESUMED
    ThreadWatch.update(context, true, 1, 1)
    idle()
    assertNull(shadowOf(context).nextStartedService)

    lifecycle.currentState = Lifecycle.State.CREATED
    idle()
    val started = shadowOf(context).nextStartedService
    assertEquals(ThreadWatchService::class.java.name, started.component?.className)
  }

  @Test
  fun backgroundingDoesNotStartWithoutNotificationPermission() {
    shadowOf(manager).setNotificationsEnabled(false)
    ThreadWatch.update(context, true, 0, 1)
    lifecycle.currentState = Lifecycle.State.CREATED
    idle()
    assertNull(shadowOf(context).nextStartedService)
  }

  @Test
  fun serviceIsForegroundOnTheSilentChannelAndStopsWhenNoLongerWanted() {
    ThreadWatch.update(context, true, 2, 1)
    lifecycle.currentState = Lifecycle.State.CREATED
    idle()
    val controller = Robolectric.buildService(ThreadWatchService::class.java).create()
    controller.startCommand(0, 1)
    val service = shadowOf(controller.get())
    val notification = service.lastForegroundNotification
    assertEquals(ThreadWatch.CHANNEL, notification.channelId)
    assertEquals(
      "Watching threads · 2 running",
      notification.extras.getCharSequence(Notification.EXTRA_TITLE).toString()
    )
    assertEquals(
      NotificationManager.IMPORTANCE_LOW,
      manager.getNotificationChannel(ThreadWatch.CHANNEL).importance
    )
    assertTrue(ThreadWatch.serviceRunning)
    assertFalse(service.isStoppedBySelf)

    // Back in the foreground: the service is stopped.
    lifecycle.currentState = Lifecycle.State.RESUMED
    idle()
    val stopped = shadowOf(context).nextStoppedService
    assertEquals(ThreadWatchService::class.java.name, stopped.component?.className)
    controller.destroy()
    assertFalse(ThreadWatch.serviceRunning)
  }

  @Test
  fun aStartThatArrivesAfterReturningToTheForegroundStopsItself() {
    ThreadWatch.update(context, true, 0, 1)
    lifecycle.currentState = Lifecycle.State.CREATED
    idle()
    lifecycle.currentState = Lifecycle.State.RESUMED
    idle()
    val controller = Robolectric.buildService(ThreadWatchService::class.java).create()
    controller.startCommand(0, 1)
    assertTrue(shadowOf(controller.get()).isStoppedBySelf)
    assertFalse(ThreadWatch.serviceRunning)
  }

  @Test
  fun localAlertsPostOnceOnTheAlertChannelAndOpenTheThread() {
    lifecycle.currentState = Lifecycle.State.CREATED
    assertTrue(AgentNotifications.postLocalAlert(context, "t3code-voice", alert("thread-watch:a")))
    assertFalse(AgentNotifications.postLocalAlert(context, "t3code-voice", alert("thread-watch:a")))
    val posted = manager.activeNotifications.single { it.tag == "t3-agent-alert" }
    assertEquals("agent-alerts", posted.notification.channelId)
    assertEquals(
      "Website · Finished",
      posted.notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    )
    val tap = shadowOf(posted.notification.contentIntent).savedIntent
    assertEquals("t3code-voice://threads/environment/thread", tap.dataString)
  }

  @Test
  fun localAlertsForTheThreadOnScreenAreSuppressed() {
    AgentNotifications.setThreadOnScreen("/threads/environment/thread")
    assertFalse(AgentNotifications.postLocalAlert(context, "t3code-voice", alert("thread-watch:b")))
    assertTrue(manager.activeNotifications.none { it.tag == "t3-agent-alert" })

    AgentNotifications.setThreadOnScreen("/threads/environment/other")
    assertTrue(AgentNotifications.postLocalAlert(context, "t3code-voice", alert("thread-watch:c")))
  }

  @Test
  fun suppressionMatchesThreadIdsWhetherOrNotTheyAreEncoded() {
    AgentNotifications.setThreadOnScreen("/threads/environment/mcp:thread")
    val encoded = alert("thread-watch:e") + ("alert_path" to "/threads/environment/mcp%3Athread")
    assertFalse(AgentNotifications.postLocalAlert(context, "t3code-voice", encoded))
    assertTrue(AgentNotifications.sameThreadPath("/threads/a%20b/c", "/threads/a b/c"))
    assertFalse(AgentNotifications.sameThreadPath("/threads/a/b", "/threads/a/c"))
  }

  @Test
  fun localAlertsNeedNotificationPermission() {
    shadowOf(manager).setNotificationsEnabled(false)
    lifecycle.currentState = Lifecycle.State.CREATED
    assertFalse(AgentNotifications.postLocalAlert(context, "t3code-voice", alert("thread-watch:d")))
    shadowOf(manager).setNotificationsEnabled(true)
    // Not consumed: once allowed, the same alert can still post.
    assertTrue(AgentNotifications.postLocalAlert(context, "t3code-voice", alert("thread-watch:d")))
  }
}
