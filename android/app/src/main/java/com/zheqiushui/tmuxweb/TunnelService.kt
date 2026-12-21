package com.zheqiushui.tmuxweb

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
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.webkit.CookieManager
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** What the window and the service share (one process). Several servers can be open at once: by id. */
object Hub {
  private val main = Handler(Looper.getMainLooper())
  private val listeners = mutableSetOf<(String, TunnelState) -> Unit>()
  /** each open server's connection (an Idle one isn't kept) */
  private val states = ConcurrentHashMap<String, TunnelState>()
  /** the window is in front (alerts are shown by the page then) */
  @Volatile var foreground = false
  /** the server whose page is on screen now (null: none, the list or another screen is) */
  @Volatile var shownId: String? = null
  /** the open servers' names, for the notification and the questions */
  val titles = ConcurrentHashMap<String, String>()

  fun state(id: String): TunnelState = states[id] ?: TunnelState.Idle
  /** the servers open now (connecting, connected, failed), with their states */
  fun all(): Map<String, TunnelState> = HashMap(states)

  fun publish(id: String, s: TunnelState) {
    if (s is TunnelState.Idle) states.remove(id) else states[id] = s
    main.post { listeners.toList().forEach { it(id, s) } }
  }
  fun listen(l: (String, TunnelState) -> Unit) { listeners += l; states.forEach { (id, s) -> l(id, s) } }
  fun unlisten(l: (String, TunnelState) -> Unit) { listeners -= l }

  // ---- questions from ssh (codes, passwords) answered in the window ----

  /** [server]: which server asks (several may be connecting) */
  class Question(val server: String, val prompt: String, val secret: Boolean) {
    val answer = AtomicReference<String?>(null)
    val done = CountDownLatch(1)
  }
  @Volatile var question: Question? = null
  /** the window shows questions; set while it exists */
  var onQuestion: ((Question) -> Unit)? = null
  /** one question at a time: a second server asking waits for the first one's answer */
  private val asking = Any()

  fun ask(context: Context, server: String, prompt: String, secret: Boolean): String? = synchronized(asking) {
    val q = Question(server, prompt, secret)
    question = q
    main.post { onQuestion?.invoke(q) ?: Notices.askNotification(context, server, prompt) }
    val ok = q.done.await(5, TimeUnit.MINUTES)
    question = null
    if (ok) q.answer.get() else null
  }
  fun answer(q: Question, text: String?) {
    q.answer.set(text)
    q.done.countDown()
  }
}

/**
 * Keeps the forwards up while the app is in the background (a foreground service, with its quiet
 * notification), and turns tmux-web's alerts (waiting for you / done) into notifications. One
 * [Tunnel] per open server, each with its own alerts.
 */
class TunnelService : Service() {
  /** by server id; touched on the main thread only (intents, the network callback posts there) */
  private val tunnels = mutableMapOf<String, Tunnel>()
  private val alerts = ConcurrentHashMap<String, Thread>()
  private val main = Handler(Looper.getMainLooper())
  /** the network in use: another one (Wi-Fi ↔ mobile data) means the old connections are likely dead */
  @Volatile private var network: Network? = null
  private val networks = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(n: Network) {
      val before = network
      network = n
      if (before != null && before != n) main.post { tunnels.values.forEach { it.check() } }
    }
    override fun onCapabilitiesChanged(n: Network, caps: NetworkCapabilities) {
      // back online after none: reconnect now instead of after the wait
      if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) main.post { tunnels.values.forEach { it.nudge() } }
    }
  }

  override fun onCreate() {
    super.onCreate()
    Notices.channels(this)
    val store = ProfileStore(this)
    Logins.migrate(this, store.profiles, store.currentId)
    getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networks)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // what it is now: a check while connected leaves it connected (it says so itself if not)
    val notification = Notices.service(this, statusText().ifEmpty { "正在连接…" })
    if (Build.VERSION.SDK_INT >= 34) startForeground(Notices.SERVICE_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
    else startForeground(Notices.SERVICE_ID, notification)
    val id = intent?.getStringExtra(EXTRA_ID)
    when (intent?.action) {
      ACTION_STOP -> {
        tunnels.keys.toList().forEach(::close)
        stopSelf()
      }
      ACTION_CLOSE -> {
        id?.let(::close)
        if (tunnels.isEmpty()) stopSelf()
      }
      // "make sure it's up": nothing to do while it is connecting or connected
      ACTION_ENSURE -> for (i in ids(id)) {
        val s = tunnels[i]?.state ?: TunnelState.Idle
        if (s is TunnelState.Idle || s is TunnelState.Failed) open(i)
      }
      // "it may be gone": ask the server now
      ACTION_CHECK -> for (i in ids(id)) {
        val t = tunnels[i]
        if (t == null || t.state is TunnelState.Idle) open(i) else t.check()
      }
      // new settings, or 重试: start over
      ACTION_OPEN -> id?.let(::open)
      // started again by the system after it was killed: the servers open then
      else -> remembered().forEach(::open)
    }
    if (tunnels.isEmpty()) stopSelf()
    return START_STICKY
  }

  /** one server, or every open one */
  private fun ids(id: String?) = if (id != null) listOf(id) else tunnels.keys.toList()

  /** (Re)connects one server; the others stay as they are (except another EasyTier one). */
  private fun open(id: String) {
    val store = ProfileStore(this)
    val p = store.profiles.firstOrNull { it.id == id }?.let(store::resolved)
    if (p == null || !p.isComplete) {
      tunnels.remove(id)?.stop()
      remember()
      return Hub.publish(id, TunnelState.Failed("还没有设置服务器。"))
    }
    // EasyTier runs as one native instance for the whole app: only one EasyTier server at a time
    if (p.isEasyTier) {
      for (other in tunnels.keys.toList()) if (other != id && store.profiles.firstOrNull { it.id == other }?.isEasyTier == true) close(other)
    }
    Hub.titles[id] = p.title
    val t = tunnels.getOrPut(id) {
      Tunnel(this, { prompt, secret -> Hub.ask(this, Hub.titles[id] ?: "", prompt, secret) }) { s ->
        Hub.publish(id, s)
        main.post { updateNotification() }
        if (s is TunnelState.Ready) followAlerts(id, s.base)
      }
    }
    t.start(p)
    remember()
  }

  private fun close(id: String) {
    alerts.remove(id)?.interrupt()
    // its stop says Idle; one that never got a tunnel (no settings) has to be told so here
    tunnels.remove(id)?.stop() ?: Hub.publish(id, TunnelState.Idle)
    Hub.titles.remove(id)
    remember()
    updateNotification()
  }

  /** the open servers, for coming back after the system killed the app */
  private fun remember() {
    getSharedPreferences("tunnels", Context.MODE_PRIVATE).edit().putStringSet("open", tunnels.keys.toSet()).apply()
  }
  private fun remembered() = getSharedPreferences("tunnels", Context.MODE_PRIVATE).getStringSet("open", null).orEmpty().toList()

  override fun onDestroy() {
    try { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networks) } catch (_: Exception) {}
    tunnels.values.forEach { it.stop() }
    tunnels.clear()
    alerts.values.forEach { it.interrupt() }
    alerts.clear()
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private fun updateNotification() {
    if (tunnels.isEmpty()) return
    getSystemService(NotificationManager::class.java).notify(Notices.SERVICE_ID, Notices.service(this, statusText().ifEmpty { "未连接" }))
  }

  /** every open server in one line: 已连接 2 台：A、B；C 正在连接 */
  private fun statusText(): String {
    val all = tunnels.mapNotNull { (id, t) -> (Hub.titles[id] ?: "") to t.state }
    if (all.size == 1) {
      val (name, s) = all[0]
      return when (s) {
        is TunnelState.Ready -> "已连接 $name"
        is TunnelState.Connecting -> "正在连接 $name…"
        is TunnelState.Reconnecting -> "$name：${s.message}"
        is TunnelState.Failed -> "$name 连不上：${s.message}"
        TunnelState.Idle -> "未连接"
      }
    }
    val ready = all.filter { it.second is TunnelState.Ready }.map { it.first }
    val parts = mutableListOf<String>()
    if (ready.isNotEmpty()) parts += if (ready.size == 1) "已连接 ${ready[0]}" else "已连接 ${ready.size} 台：${ready.joinToString("、")}"
    all.filter { it.second is TunnelState.Connecting }.map { it.first }.takeIf { it.isNotEmpty() }?.let { parts += "${it.joinToString("、")} 正在连接" }
    all.filter { it.second is TunnelState.Reconnecting }.map { it.first }.takeIf { it.isNotEmpty() }?.let { parts += "${it.joinToString("、")} 正在重连" }
    all.filter { it.second is TunnelState.Failed }.map { it.first }.takeIf { it.isNotEmpty() }?.let { parts += "${it.joinToString("、")} 连不上" }
    return parts.joinToString("；")
  }

  /**
   * One server's alert stream (SSE), through its forward, with its page's login (the jar keeps each
   * server's apart: [Logins]): a notification for each while you aren't looking at that page.
   */
  private fun followAlerts(id: String, base: String) {
    alerts.remove(id)?.interrupt()
    alerts[id] = Thread({
      while (!Thread.currentThread().isInterrupted && Hub.state(id) is TunnelState.Ready) {
        try {
          val cookie = CookieManager.getInstance().getCookie(base)
          if (cookie == null || !cookie.contains("tw_sid")) {
            Thread.sleep(10_000) // not logged in yet
            continue
          }
          val c = URL("$base/_tw/api/notifications/stream").openConnection() as HttpURLConnection
          c.setRequestProperty("Cookie", cookie)
          c.setRequestProperty("Accept", "text/event-stream")
          c.readTimeout = 60_000 // the server pings every 20 s
          c.inputStream.bufferedReader().use { r ->
            var event = ""
            while (true) {
              val line = r.readLine() ?: break
              when {
                line.startsWith("event:") -> event = line.substring(6).trim()
                line.startsWith("data:") && event == "notice" ->
                  // that page in front shows it itself; any other server's comes as a notification
                  if (!Hub.foreground || Hub.shownId != id) Notices.alert(this, JSONObject(line.substring(5).trim()), id, Hub.titles[id].takeIf { Hub.all().size > 1 })
                line.isEmpty() -> event = ""
              }
            }
          }
        } catch (_: InterruptedException) {
          return@Thread
        } catch (_: Exception) {
          try { Thread.sleep(5000) } catch (_: InterruptedException) { return@Thread }
        }
      }
    }, "alerts").apply { isDaemon = true; start() }
  }

  companion object {
    const val ACTION_STOP = "stop"
    const val ACTION_OPEN = "open"
    const val ACTION_CLOSE = "close"
    const val ACTION_ENSURE = "ensure"
    const val ACTION_CHECK = "check"
    const val EXTRA_ID = "id"
    /** (re)connect a server with its current settings; the other open ones stay */
    fun open(context: Context, id: String) = send(context, ACTION_OPEN, id)
    /** connect unless already connecting / connected */
    fun ensure(context: Context, id: String) = send(context, ACTION_ENSURE, id)
    /** make sure a connection (null: each one) still works (replaced if the server doesn't answer) */
    fun check(context: Context, id: String? = null) = send(context, ACTION_CHECK, id)
    private fun send(context: Context, action: String, id: String?) {
      val i = Intent(context, TunnelService::class.java).setAction(action)
      if (id != null) i.putExtra(EXTRA_ID, id)
      if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(i) else context.startService(i)
    }
    /** one server disconnected; the service ends with the last one */
    fun close(context: Context, id: String) {
      context.startService(Intent(context, TunnelService::class.java).setAction(ACTION_CLOSE).putExtra(EXTRA_ID, id))
    }
    fun stop(context: Context) {
      context.startService(Intent(context, TunnelService::class.java).setAction(ACTION_STOP))
    }
  }
}

object Notices {
  const val SERVICE_ID = 1
  private const val ASK_ID = 2
  private const val CH_SERVICE = "tunnel"
  private const val CH_ALERTS = "alerts"
  @Volatile private var nextId = 100

  fun channels(c: Context) {
    val nm = c.getSystemService(NotificationManager::class.java)
    nm.createNotificationChannel(NotificationChannel(CH_SERVICE, "连接状态", NotificationManager.IMPORTANCE_MIN))
    nm.createNotificationChannel(NotificationChannel(CH_ALERTS, "会话提醒", NotificationManager.IMPORTANCE_HIGH))
  }

  /** [serverId] + [sessionId]: that server's page, at that session */
  private fun open(c: Context, sessionId: Int? = null, req: Int = 0, serverId: String? = null): PendingIntent {
    val i = Intent(c, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
    if (sessionId != null) i.putExtra("sessionId", sessionId)
    if (serverId != null) i.putExtra("serverId", serverId)
    return PendingIntent.getActivity(c, req, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
  }

  fun service(c: Context, text: String): Notification =
    Notification.Builder(c, CH_SERVICE)
      .setSmallIcon(android.R.drawable.stat_sys_upload_done)
      .setContentTitle("tmux-web")
      .setContentText(text)
      .setOngoing(true)
      .setContentIntent(open(c))
      .build()

  /** [server]: the server's name, when several are open */
  @Synchronized fun alert(c: Context, n: JSONObject, serverId: String, server: String?) {
    val sid = n.optInt("sessionId", -1)
    val session = n.optString("session")
    val b = Notification.Builder(c, CH_ALERTS)
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle(n.optString("title", "tmux-web"))
      .setContentText(n.optString("text"))
      .setStyle(Notification.BigTextStyle().bigText(n.optString("text")))
      .setSubText(if (server.isNullOrEmpty()) session else if (session.isEmpty()) server else "$server · $session")
      .setAutoCancel(true)
      // one per server and session: the same session number on two servers mustn't share a tap
      .setContentIntent(open(c, sid.takeIf { it >= 0 }, "$serverId/$sid".hashCode(), serverId))
    c.getSystemService(NotificationManager::class.java).notify(nextId++, b.build())
  }

  /** ssh asks something while the app is in the background: tap to answer */
  fun askNotification(c: Context, server: String, prompt: String) {
    val b = Notification.Builder(c, CH_ALERTS)
      .setSmallIcon(android.R.drawable.ic_lock_idle_lock)
      .setContentTitle(if (server.isEmpty()) "SSH 需要输入" else "$server：SSH 需要输入")
      .setContentText(prompt)
      .setAutoCancel(true)
      .setContentIntent(open(c))
    c.getSystemService(NotificationManager::class.java).notify(ASK_ID, b.build())
  }
}
