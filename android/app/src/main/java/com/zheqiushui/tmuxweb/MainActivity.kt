package com.zheqiushui.tmuxweb

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.res.Configuration
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/** Where the window is. The page stays loaded behind the others while its server is connected. */
sealed interface Screen {
  object Home : Screen
  object Page : Screen
  /** the private keys, kept once for any number of servers */
  object Keys : Screen
  /** send selected servers/keys over the LAN, or import them from another device */
  object Share : Screen
  /** a server's settings: `id` an existing one, `copyOf` a copy, else a new one (in `mode`) */
  data class Editor(val id: String? = null, val copyOf: String? = null, val mode: String? = null) : Screen
}

/** the server's page in the web view */
sealed interface PageLoad {
  object None : PageLoad
  object Loading : PageLoad
  object Loaded : PageLoad
  data class Failed(val message: String) : PageLoad
}

/** What the screens show; changed only on the main thread. */
class AppModel {
  var screen by mutableStateOf<Screen>(Screen.Home)
  /** the screen an editor goes back to */
  var beforeEditor: Screen = Screen.Home
  var profiles by mutableStateOf(emptyList<Profile>())
  var keys by mutableStateOf(emptyList<SshKey>())
  /** the server whose page the page screen shows (one of [openIds], or null) */
  var activeId by mutableStateOf<String?>(null)
  /** the servers open now (each with its own connection and page), in the order opened */
  val openIds = mutableStateListOf<String>()
  val tunnels = mutableStateMapOf<String, TunnelState>()
  /** the furthest step reached on the way up: where it stopped, if it fails */
  val steps = mutableStateMapOf<String, Int>()
  val pages = mutableStateMapOf<String, PageLoad>()
  val started = mutableStateMapOf<String, Long>()
  /** each open server's web view, kept while it's open: switching never reloads a page */
  val webs = mutableStateMapOf<String, WebView>()
  var question by mutableStateOf<Hub.Question?>(null)
  val probes = mutableStateMapOf<String, Probe.Result>()
  var probing by mutableIntStateOf(0)
  var resumed by mutableStateOf(false)
  /** a share link opened from outside the app, for the share screen to fill in */
  var incomingShare by mutableStateOf<ShareLink?>(null)
  val active: Profile? get() = profiles.firstOrNull { it.id == activeId }

  fun isOpen(id: String) = id in openIds
  fun tunnelOf(id: String): TunnelState = tunnels[id] ?: TunnelState.Idle
  fun pageOf(id: String): PageLoad = pages[id] ?: PageLoad.None
  // the shown server's
  val tunnel: TunnelState get() = activeId?.let(::tunnelOf) ?: TunnelState.Idle
  val page: PageLoad get() = activeId?.let(::pageOf) ?: PageLoad.None
  val step: Int get() = activeId?.let { steps[it] } ?: 0
  val startedAt: Long get() = activeId?.let { started[it] } ?: 0L
  val web: WebView? get() = activeId?.let { webs[it] }
}

/** What the screens can ask for. */
interface Actions {
  /** its page: an open one is just shown, a failed one tried again */
  fun connect(p: Profile)
  fun edit(e: Screen.Editor)
  fun closeEditor()
  fun save(p: Profile, connect: Boolean, original: Profile?)
  fun remove(p: Profile)
  fun forgetHostKey(p: Profile)
  /** the key list */
  fun keys()
  fun saveKey(k: SshKey)
  fun removeKey(k: SshKey)
  /** the LAN configuration sharing screen */
  fun share()
  /** merge a received bundle, then show the new servers */
  fun importShared(payload: SharedPayload): ShareImportSummary
  /** back to the servers; the connections stay */
  fun home()
  /** the shown server disconnected (the others stay), back to the list */
  fun disconnect()
  /** one server disconnected, wherever it's shown from */
  fun close(p: Profile)
  fun retry()
  fun reload()
  fun checkUpdates()
  fun probeAll()
  fun answer(q: Hub.Question, text: String?)
  fun openUrl(url: String)
}

/**
 * The window: the servers first; then a server's page (through the forward, or directly) under
 * a compact bar, with a connecting screen over it until the page is there. Several servers can be
 * open at once, each with its own web view; the bar switches between them.
 */
class MainActivity : ComponentActivity(), Actions {
  val model = AppModel()
  private lateinit var store: ProfileStore

  /** one open server's page */
  private class Tab(val id: String, val web: WebView) {
    /** a new server's page: its history starts there (back never goes to the one before) */
    var freshPage = false
    var loadedBase: String? = null
    /** a load went out while the connection may have been dead: do it again once it's back */
    var reloadWhenBack = false
    /** an alert tapped before the page was there: its session once it loads */
    var pendingSession: Int? = null
  }
  private val tabs = mutableMapOf<String, Tab>()
  /** disconnected here: what the service still says about them (until its Idle) is old news */
  private val closed = mutableSetOf<String>()
  private var fileCallback: ValueCallback<Array<Uri>>? = null
  private val onState: (String, TunnelState) -> Unit = { id, s -> show(id, s) }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    store = ProfileStore(this)
    // before any page or forward: every server's login at its own address
    Logins.migrate(this, store.profiles, store.currentId)
    // debug builds: chrome://inspect works (automated tests read the page through it)
    if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
    CookieManager.getInstance().setAcceptCookie(true)
    if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
    }
    // debug builds only, for automated tests: a login cookie for the page, a profile as base64 JSON
    if (BuildConfig.DEBUG) intent.getStringExtra("testCookie")?.let { CookieManager.getInstance().setCookie(intent.getStringExtra("testCookieUrl"), it) }
    if (BuildConfig.DEBUG) intent.getStringExtra("testProfile")?.let {
      store.upsert(Profile.fromJson(org.json.JSONObject(String(android.util.Base64.decode(it, android.util.Base64.DEFAULT)))))
    }
    reloadProfiles()
    openShareLink(intent)
    // always the servers first; the ones still connected (the app came back) show as such on their cards
    for (id in Hub.all().keys) if (model.profiles.any { it.id == id }) tab(id)
    model.activeId = store.currentId?.takeIf { it in model.openIds } ?: model.openIds.firstOrNull()
    Hub.listen(onState)
    Hub.onQuestion = { model.question = it }
    // an alert tapped: straight to its session
    val sid = intent.getIntExtra("sessionId", -1)
    if (sid >= 0) openSession(intent.getStringExtra("serverId"), sid)
    setContent { TmuxTheme { AppScreen(model, this) } }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    // light or dark changed while open: the system bars' icons too
    enableEdgeToEdge()
  }

  override fun onDestroy() {
    Hub.unlisten(onState)
    Hub.onQuestion = null
    super.onDestroy()
  }

  override fun onResume() {
    super.onResume()
    Hub.foreground = true
    model.resumed = true
    model.question = Hub.question
    // a page is up but its forward went away (the system stopped the service): bring it back
    for (id in model.openIds) if (Hub.state(id) is TunnelState.Idle && id !in closed) TunnelService.ensure(this, id)
    // back after a while: the connections may have died meanwhile (sleep, another network)
    val live = model.openIds.filter { Hub.state(it).let { s -> s !is TunnelState.Idle && s !is TunnelState.Failed } }
    if (live.any { id -> profile(id)?.isDirect == false }) TunnelService.check(this)
  }

  override fun onPause() {
    Hub.foreground = false
    model.resumed = false
    // WebView writes cookies to disk only now and then: a login just made would be lost if the app
    // is closed from here (it came back logged out)
    CookieManager.getInstance().flush()
    super.onPause()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    val sid = intent.getIntExtra("sessionId", -1)
    if (sid >= 0) openSession(intent.getStringExtra("serverId"), sid)
    openShareLink(intent)
  }

  /**
   * tmuxweb://share?… (the camera app scanned a share code): to the receiving side, filled in.
   * tmuxweb://receive?… (a computer waiting for a config): to the sending side, with it as the target.
   */
  private fun openShareLink(intent: Intent) {
    val link = intent.data?.toString()?.let(ShareLink::parse) ?: return
    model.incomingShare = link
    model.screen = Screen.Share
  }

  /** An alert tapped: its server's page at its session (connected first if it isn't open). */
  private fun openSession(serverId: String?, sid: Int) {
    // an alert from before servers were told apart: the one shown
    val p = profile(serverId ?: model.activeId ?: return) ?: return
    val s = model.tunnelOf(p.id)
    if (model.isOpen(p.id) && s !is TunnelState.Idle && s !is TunnelState.Failed) {
      model.activeId = p.id
      model.screen = Screen.Page
      val t = tabs[p.id] ?: return
      if (t.loadedBase != null) t.web.evaluateJavascript("location.hash = '#/s/$sid'", null) else t.pendingSession = sid
    } else {
      connect(p)
      tabs[p.id]?.pendingSession = sid
    }
  }

  private fun reloadProfiles() {
    store = ProfileStore(this)
    model.profiles = store.profiles
    model.keys = store.keys
  }

  private fun profile(id: String) = model.profiles.firstOrNull { it.id == id }

  // ---- connection ----

  /** [id]'s page (a new web view the first time): it's one of the open servers from now on */
  private fun tab(id: String): Tab = tabs.getOrPut(id) {
    val t = Tab(id, buildWeb(id))
    model.webs[id] = t.web
    t
  }.also { if (id !in model.openIds) model.openIds += id }

  private fun show(id: String, s: TunnelState) {
    // a connection given up on (disconnected meanwhile)
    if (id in closed) {
      if (s is TunnelState.Idle) closed.remove(id)
      return
    }
    if (!model.isOpen(id)) {
      // the service brought one back on its own (after the system restarted it): it's open again
      if (s is TunnelState.Idle || profile(id) == null) return
      tab(id)
      if (model.activeId == null) model.activeId = id
    }
    model.tunnels[id] = s
    val t = tabs[id] ?: return
    when (s) {
      is TunnelState.Connecting -> model.steps[id] = s.step
      is TunnelState.Ready -> {
        model.steps[id] = if (profile(id)?.isDirect == true) 1 else 2
        val w = t.web
        // a new address, or the page failed while the connection was down: load it (again)
        if (t.loadedBase != s.base || w.url == null || w.url == "about:blank" || model.pageOf(id) is PageLoad.Failed) {
          t.loadedBase = s.base
          t.freshPage = true
          model.pages[id] = PageLoad.Loading
          w.loadUrl("${s.base}/" + (t.pendingSession?.let { "#/s/$it" } ?: ""))
          t.pendingSession = null
          Updater.checkSoon(this, s.base)
        } else if (t.reloadWhenBack) {
          t.reloadWhenBack = false
          w.reload()
        } else {
          // the same page, after a reconnect: its terminal and live updates reconnect now, not after their wait
          w.evaluateJavascript("dispatchEvent(new Event('online'))", null)
        }
      }
      is TunnelState.Failed -> {
        t.loadedBase = null
        model.pages[id] = PageLoad.None
      }
      else -> {}
    }
  }

  override fun connect(p: Profile) = connect(p, false)

  /**
   * [p]'s page: one already open is just shown again (`again`: connected anew, new settings); the
   * other open servers stay. `show`: switch to it (else it reconnects where it is).
   */
  private fun connect(p: Profile, again: Boolean, show: Boolean = true) {
    if (!p.isComplete) return edit(Screen.Editor(id = p.id))
    val s = model.tunnelOf(p.id)
    if (!again && model.isOpen(p.id) && (s is TunnelState.Ready || s is TunnelState.Connecting || s is TunnelState.Reconnecting)) {
      model.activeId = p.id
      model.screen = Screen.Page
      return
    }
    closed.remove(p.id)
    // one EasyTier server at a time (one native instance for the app): the other one closes
    if (p.isEasyTier) model.openIds.filter { it != p.id && profile(it)?.isEasyTier == true }.forEach(::close)
    store.select(p.id)
    reloadProfiles()
    val t = tab(p.id)
    resetPage(t)
    Hub.titles[p.id] = p.title
    model.steps[p.id] = 0
    model.started[p.id] = System.currentTimeMillis()
    model.tunnels[p.id] = TunnelState.Connecting(0)
    if (show || model.activeId == null) {
      model.activeId = p.id
      model.screen = Screen.Page
    }
    TunnelService.open(this, p.id)
  }

  override fun retry() {
    val p = model.active ?: return home()
    val t = tabs[p.id]
    // the forward is up, only the page failed: just the page again
    val s = model.tunnelOf(p.id)
    if (t != null && s is TunnelState.Ready && model.pageOf(p.id) is PageLoad.Failed) {
      model.pages[p.id] = PageLoad.Loading
      model.started[p.id] = System.currentTimeMillis()
      t.freshPage = true
      t.web.loadUrl("${s.base}/")
    } else connect(p, true)
  }

  override fun disconnect() {
    model.activeId?.let(::close)
    model.screen = Screen.Home
  }

  override fun close(p: Profile) = close(p.id)

  /** One server's connection and page go; the others stay. */
  private fun close(id: String) {
    closed += id
    TunnelService.close(this, id)
    model.openIds.remove(id)
    model.tunnels.remove(id)
    model.pages.remove(id)
    model.steps.remove(id)
    model.started.remove(id)
    model.webs.remove(id)
    tabs.remove(id)?.web?.let { w ->
      (w.parent as? ViewGroup)?.removeView(w)
      w.destroy()
    }
    if (model.activeId == id) {
      model.activeId = model.openIds.lastOrNull()
      if (model.screen == Screen.Page && model.activeId == null) model.screen = Screen.Home
    }
  }

  override fun home() {
    model.screen = Screen.Home
  }

  /** the old page goes, so it never shows under new settings */
  private fun resetPage(t: Tab) {
    t.loadedBase = null
    t.reloadWhenBack = false
    model.pages[t.id] = PageLoad.None
    t.web.loadUrl("about:blank")
  }

  override fun reload() {
    val id = model.activeId ?: return
    val t = tabs[id] ?: return
    if (profile(id)?.isDirect == false) {
      t.reloadWhenBack = true
      TunnelService.check(this, id)
    }
    t.web.clearCache(false)
    t.web.reload()
  }

  // ---- servers ----

  override fun edit(e: Screen.Editor) {
    if (model.screen !is Screen.Editor) model.beforeEditor = model.screen
    model.screen = e
  }

  override fun closeEditor() {
    model.screen = model.beforeEditor
  }

  override fun save(p: Profile, connect: Boolean, original: Profile?) {
    store.upsert(p)
    reloadProfiles()
    val changed = original != p
    val inUse = model.isOpen(p.id)
    when {
      connect -> connect(p, changed && inUse)
      // an open one, changed: only it connects again with the new settings, back where you were
      changed && inUse -> {
        val back = model.beforeEditor
        connect(p, true, show = false)
        model.screen = back
      }
      else -> closeEditor()
    }
  }

  override fun remove(p: Profile) {
    if (model.isOpen(p.id)) close(p.id)
    store.remove(p.id)
    Logins.forget(this, p)
    reloadProfiles()
    model.probes.remove(p.id)
    model.screen = Screen.Home
  }

  override fun keys() {
    model.screen = Screen.Keys
  }

  override fun saveKey(k: SshKey) {
    store.upsertKey(k)
    reloadProfiles()
  }

  override fun removeKey(k: SshKey) {
    store.removeKey(k.id)
    reloadProfiles()
  }

  override fun share() {
    model.screen = Screen.Share
  }

  override fun importShared(payload: SharedPayload): ShareImportSummary {
    val summary = store.importShared(payload)
    reloadProfiles()
    return summary
  }

  override fun forgetHostKey(p: Profile) {
    KnownHosts(this).forget(p.host, p.sshPort)
    Toast.makeText(this, "已忘记 ${p.host} 的主机密钥，下次连接时重新记录", Toast.LENGTH_SHORT).show()
  }

  /** every server's reachability, for the cards (the results come in one by one) */
  override fun probeAll() {
    val list = model.profiles
    if (list.isEmpty() || model.probing > 0) return
    model.probing = list.size
    for (p in list) {
      if (model.probes[p.id] == null) model.probes[p.id] = Probe.Result.Checking
      Probe.check(p) { r ->
        runOnUiThread {
          model.probes[p.id] = r
          model.probing = (model.probing - 1).coerceAtLeast(0)
        }
      }
    }
  }

  /** through our server while connected (the shown one first), else the mirrors */
  override fun checkUpdates() {
    val base = (listOfNotNull(model.activeId) + model.openIds).firstNotNullOfOrNull { id -> tabs[id]?.loadedBase?.takeIf { model.tunnelOf(id) is TunnelState.Ready } }
    Updater.checkSoon(this, base, asked = true)
  }

  override fun answer(q: Hub.Question, text: String?) {
    Hub.answer(q, text)
    model.question = null
  }

  override fun openUrl(url: String) {
    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
  }

  // ---- the web view ----

  /** [id]'s web view: what it does is about that server's page only */
  @SuppressLint("SetJavaScriptEnabled")
  private fun buildWeb(id: String): WebView {
    val w = WebView(this)
    w.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      databaseEnabled = true
      mediaPlaybackRequiresUserGesture = false
      textZoom = 100
      // the page's viewport width counts (WebView ignores it unless told): 页面布局 → 手机版 / 电脑版
      // lays the page out 480 / 1180 wide and scales it to the screen, as in Chrome
      useWideViewPort = true
      loadWithOverviewMode = true
    }
    val base = { tabs[id]?.loadedBase }
    w.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
        val u = req.url
        // other sites open in the browser (the forwards are all on 127/8)
        if (u.host?.startsWith("127.") != true && u.host != base()?.let { Uri.parse(it).host } && (u.scheme == "http" || u.scheme == "https")) {
          startActivity(Intent(Intent.ACTION_VIEW, u))
          return true
        }
        return false
      }
      override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        val b = base() ?: return
        if (url != null && url.startsWith(b) && model.pageOf(id) !is PageLoad.Loaded) model.pages[id] = PageLoad.Loading
      }
      override fun onReceivedError(view: WebView, req: WebResourceRequest, err: WebResourceError) {
        val t = tabs[id] ?: return
        val b = t.loadedBase ?: return
        // the forward is up but tmux-web doesn't answer behind it (or the address is wrong)
        if (req.isForMainFrame && req.url.toString().startsWith(b)) {
          model.pages[id] = PageLoad.Failed("${err.description}（${err.errorCode}）")
          // maybe it's the connection: check it (replaced if dead; the page loads again once it's back)
          if (profile(id)?.isDirect == false) {
            t.reloadWhenBack = true
            TunnelService.check(this@MainActivity, id)
          }
        }
      }
      override fun onPageFinished(view: WebView, url: String?) {
        val t = tabs[id]
        val b = t?.loadedBase
        if (t != null && b != null && url != null && url.startsWith(b)) {
          if (model.pageOf(id) !is PageLoad.Failed) {
            model.pages[id] = PageLoad.Loaded
            t.reloadWhenBack = false
          }
          if (t.freshPage) {
            t.freshPage = false
            view.clearHistory()
          }
        }
        CookieManager.getInstance().flush()
        view.evaluateJavascript(Downloads.NOTE_NAMES, null)
      }
    }
    w.webChromeClient = object : WebChromeClient() {
      override fun onShowFileChooser(v: WebView, cb: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
        fileCallback?.onReceiveValue(null)
        fileCallback = cb
        return try {
          @Suppress("DEPRECATION")
          startActivityForResult(chooser(params), FILES)
          true
        } catch (e: Exception) {
          fileCallback = null
          false
        }
      }
    }
    w.setDownloadListener { url, ua, disposition, mime, _ ->
      val go = { Downloads.start(w, url, ua, disposition, mime) }
      if (Downloads.needsPermission(this)) {
        afterStorage = go
        requestPermissions(arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE), STORAGE)
      } else go()
    }
    return w
  }

  private fun chooser(params: WebChromeClient.FileChooserParams): Intent {
    val i = params.createIntent().putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE)
    // Android knows no type for some of the endings asked for (.yaml, .conf): those files would be greyed out
    val unknown = params.acceptTypes.flatMap { it.split(",") }.map { it.trim() }
      .any { it.startsWith(".") && MimeTypeMap.getSingleton().getMimeTypeFromExtension(it.drop(1).lowercase()) == null }
    if (unknown) {
      i.type = "*/*"
      i.removeExtra(Intent.EXTRA_MIME_TYPES)
    }
    return i
  }

  /** the download waiting for the storage permission (Android 9 and older) */
  private var afterStorage: (() -> Unit)? = null

  override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode != STORAGE) return
    val go = afterStorage
    afterStorage = null
    if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) go?.invoke()
    else Toast.makeText(this, "没有存储权限，不能下载", Toast.LENGTH_SHORT).show()
  }

  @Deprecated("Deprecated in Java")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    @Suppress("DEPRECATION")
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode == FILES) {
      fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data) ?: data?.clipData?.let { c -> Array(c.itemCount) { c.getItemAt(it).uri } })
      fileCallback = null
    }
  }

  companion object {
    private const val FILES = 7
    private const val STORAGE = 8
  }
}
