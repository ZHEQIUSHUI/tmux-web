package com.zheqiushui.tmuxweb

import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import org.json.JSONObject

/**
 * Where the latest release can be had, besides our own server: GitHub, the release in GHCR (CI puts
 * it there too), also through Nanjing University's mirror, and GitHub's download proxies in mainland
 * China. The proxies are anyone's and could change what goes through them: version.json, with the
 * SHA-256 every file is checked against, never comes from one, and without a SHA-256 no file does.
 */
internal object Release {
  private const val GITHUB = "https://github.com/ZHEQIUSHUI/banyan/releases/latest/download/"
  private const val IMAGE = "zheqiushui/tmux-web-app"
  val PROXIES = listOf("cdn.gh-proxy.org", "gh-proxy.com", "ghm.078465.xyz", "gh.idayer.com", "gh.monlor.com")

  /** A place the release can be had: its version.json, and how to ask it for a file (url, headers). */
  class Mirror(val id: String, val label: String, val version: () -> JSONObject?, val file: (name: String, sha: String) -> Pair<String, Map<String, String>>?)

  private fun ghcr(id: String, label: String, host: String) = Mirror(
    id,
    label,
    version = {
      admitted("https://$host/v2/$IMAGE/manifests/latest", mapOf("Accept" to "application/vnd.oci.image.manifest.v1+json"))
        ?.let { (url, headers) -> fetchJson(url, headers) }
        ?.optJSONObject("annotations")?.optString("tw.version")?.takeIf { it.isNotEmpty() }?.let { JSONObject(it) }
    },
    // each file is a blob named by its SHA-256
    file = { _, sha -> if (sha.isEmpty()) null else admitted("https://$host/v2/$IMAGE/blobs/sha256:$sha") },
  )

  /** in the order they're tried for a file when none was picked (or the picked one fails) */
  val MIRRORS = listOf(ghcr("nju", "南京大学镜像（ghcr.nju.edu.cn）", "ghcr.nju.edu.cn")) +
    PROXIES.map { host -> Mirror(host, host, version = { null }, file = { name, sha -> if (sha.isEmpty()) null else "https://$host/$GITHUB$name" to emptyMap() }) } +
    Mirror("github", "GitHub 直连", version = { fetchJson(GITHUB + "version.json") }, file = { name, _ -> GITHUB + name to emptyMap() }) +
    ghcr("ghcr", "ghcr.io", "ghcr.io")

  fun channel(saved: String?, ids: List<String>): String = saved?.takeIf { it in ids } ?: "auto"

  private fun ghcrToken(): String? = fetchJson("https://ghcr.io/token?service=ghcr.io&scope=repository:$IMAGE:pull")?.optString("token")?.ifEmpty { null }

  /**
   * The request as the registry lets it in: the mirror serves anyone, ghcr.io wants a token (only
   * fetched when one is asked for: it may be out of reach where the mirror isn't).
   */
  private fun admitted(url: String, headers: Map<String, String> = emptyMap()): Pair<String, Map<String, String>>? {
    val code = try {
      val c = URL(url).openConnection() as HttpURLConnection
      c.requestMethod = "HEAD"
      c.connectTimeout = 6_000
      c.readTimeout = 6_000
      headers.forEach { (k, v) -> c.setRequestProperty(k, v) }
      c.responseCode.also { c.disconnect() }
    } catch (_: Exception) {
      0
    }
    if (code != 401 && code != 403) return url to headers
    return ghcrToken()?.let { url to headers + ("Authorization" to "Bearer $it") }
  }

  /** version.json from GitHub and GHCR at once: the first answer, and which one gave it */
  fun raceVersion(): Pair<JSONObject, Int>? {
    val results = java.util.concurrent.LinkedBlockingQueue<Pair<Int, JSONObject?>>()
    MIRRORS.forEachIndexed { i, m -> Thread { results.put(i to runCatching { m.version() }.getOrNull()) }.apply { isDaemon = true }.start() }
    repeat(MIRRORS.size) {
      val (i, info) = results.poll(25, java.util.concurrent.TimeUnit.SECONDS) ?: return null
      if (info != null && info.optString("version").isNotEmpty()) return info to i
    }
    return null
  }

  /**
   * The file from the first of them that has it, as version.json describes it. `gone`: no longer
   * wanted; `next`: on to the next one; `begin`: one is about to be tried; `progress`: see `fetchFile`.
   */
  fun get(
    order: List<Mirror>,
    name: String,
    sha: String,
    to: File,
    gone: () -> Boolean,
    next: () -> Boolean,
    begin: (Mirror) -> Unit,
    progress: (Mirror, Long, Long, Long) -> Unit,
  ): Boolean =
    order.any { m ->
      if (gone()) return@any false
      val (url, headers) = m.file(name, sha) ?: return@any false
      begin(m)
      fetchFile(url, to, headers, { gone() || next() }) { done, total, speed -> progress(m, done, total, speed) } &&
        (sha.isEmpty() || sha256(to).equals(sha, ignoreCase = true))
    }

  /** how much of the file each one gives in a few seconds (all at once; one with half a megabyte ends it) */
  fun measure(all: List<Mirror>, name: String, sha: String, gone: () -> Boolean): LongArray {
    val enough = 512 * 1024L
    val got = java.util.concurrent.atomic.AtomicLongArray(all.size)
    val stop = java.util.concurrent.atomic.AtomicBoolean(false)
    val threads = all.mapIndexed { i, m ->
      Thread {
        runCatching {
          val (url, headers) = m.file(name, sha) ?: return@Thread
          val c = URL(url).openConnection() as HttpURLConnection
          c.connectTimeout = 6_000
          c.readTimeout = 6_000
          headers.forEach { (k, v) -> c.setRequestProperty(k, v) }
          if (c.responseCode != 200) return@Thread
          c.inputStream.use { s ->
            val buf = ByteArray(16384)
            while (!stop.get() && !gone()) {
              val n = s.read(buf)
              if (n < 0) break
              if (got.addAndGet(i, n.toLong()) >= enough) stop.set(true)
            }
          }
          c.disconnect()
        }
      }.apply { isDaemon = true; start() }
    }
    val until = System.currentTimeMillis() + 6_000
    while (!stop.get() && !gone() && System.currentTimeMillis() < until && threads.any { it.isAlive }) Thread.sleep(100)
    stop.set(true)
    return LongArray(all.size) { got.get(it) }
  }

  fun fetchJson(url: String, headers: Map<String, String> = emptyMap()): JSONObject? = try {
    val c = URL(url).openConnection() as HttpURLConnection
    c.connectTimeout = 10_000
    c.readTimeout = 15_000
    headers.forEach { (k, v) -> c.setRequestProperty(k, v) }
    if (c.responseCode == 200) JSONObject(c.inputStream.bufferedReader().readText()) else null
  } catch (_: Exception) {
    null
  }

  /** `progress`(bytes so far, total or -1, bytes a second), a few times a second */
  private fun fetchFile(url: String, to: File, headers: Map<String, String>, stop: () -> Boolean, progress: (Long, Long, Long) -> Unit): Boolean = try {
    val c = URL(url).openConnection() as HttpURLConnection
    c.connectTimeout = 10_000
    c.readTimeout = 60_000
    headers.forEach { (k, v) -> c.setRequestProperty(k, v) }
    // 取消 / 换一个渠道 while it waits for a byte: hang up
    var finished = false
    Thread {
      while (!finished) {
        if (stop()) {
          runCatching { c.disconnect() }
          break
        }
        Thread.sleep(200)
      }
    }.apply { isDaemon = true; start() }
    try {
      if (c.responseCode != 200) false
      else {
        val total = c.contentLengthLong
        var done = 0L
        var lastAt = System.nanoTime()
        var lastDone = 0L
        var speed = 0L
        progress(0, total, 0)
        c.inputStream.use { i ->
          to.outputStream().use { o ->
            val buf = ByteArray(65536)
            while (true) {
              if (stop()) throw java.io.IOException("cancelled")
              val n = i.read(buf)
              if (n < 0) break
              o.write(buf, 0, n)
              done += n
              val now = System.nanoTime()
              if (now - lastAt > 200_000_000L) {
                val s = (done - lastDone) * 1_000_000_000L / (now - lastAt)
                speed = if (speed == 0L) s else (speed * 2 + s) / 3
                lastAt = now
                lastDone = done
                progress(done, total, speed)
              }
            }
          }
        }
        progress(done, total, speed)
        !stop() && (total < 0 || done == total)
      }
    } finally {
      finished = true
    }
  } catch (_: Exception) {
    false
  }

  private fun sha256(f: File): String {
    val md = MessageDigest.getInstance("SHA-256")
    f.inputStream().use { i ->
      val buf = ByteArray(65536)
      while (true) {
        val n = i.read(buf)
        if (n < 0) break
        md.update(buf, 0, n)
      }
    }
    return md.digest().joinToString("") { "%02x".format(it) }
  }
}
