package com.zheqiushui.tmuxweb

import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLConnection
import java.net.URLStreamHandler
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ReleaseTest {
  private val good = ByteArray(200_000) { it.toByte() }
  private val sha = MessageDigest.getInstance("SHA-256").digest(good).joinToString("") { "%02x".format(it) }
  private val real = """{"version":"2.0","android":{"sha256":"$sha"}}"""
  private val file = File.createTempFile("release", ".apk").apply { deleteOnExit() }

  @Before fun reset() {
    asked.clear()
    answer = { null }
  }

  private fun manifest() = JSONObject().put("annotations", JSONObject().put("tw.version", real)).toString().toByteArray()
  private fun get(vararg ids: String, sum: String = sha) =
    Release.get(ids.map { id -> Release.MIRRORS.first { it.id == id } }, "a.apk", sum, file, { false }, { false }, {}) { _, _, _, _ -> }

  @Test fun aProxysVersionIsNeverAskedFor() {
    answer = { r -> if (r.url.host in Release.PROXIES) """{"version":"9999.0"}""".toByteArray() else if (r.url.host == "github.com") real.toByteArray() else null }
    assertEquals("2.0", Release.raceVersion()!!.first.getString("version"))
    // nothing but the proxies answers: no version, rather than theirs
    answer = { r -> if (r.url.host in Release.PROXIES) """{"version":"9999.0"}""".toByteArray() else null }
    assertNull(Release.raceVersion())
    assertTrue(asked.none { it.url.host in Release.PROXIES })
  }

  @Test fun aWrongFileIsPassedOver() {
    answer = { r -> if (r.url.host == "gh-proxy.com") ByteArray(good.size) else if (r.url.host == "gh.idayer.com") good else null }
    assertTrue(get("gh-proxy.com", "cdn.gh-proxy.org", "gh.idayer.com"))
    assertTrue(file.readBytes().contentEquals(good))
    assertFalse(get("gh-proxy.com"))
  }

  @Test fun noChecksumNoProxy() {
    answer = { good }
    assertFalse(get(*Release.PROXIES.toTypedArray(), "nju", "ghcr", sum = ""))
    assertTrue(asked.isEmpty())
    assertTrue(get("github", sum = ""))
  }

  @Test fun theMirrorWorksWithoutGhcr() {
    answer = { r -> if (r.url.host == "ghcr.nju.edu.cn") (if ("manifests" in r.url.path) manifest() else good) else null }
    assertEquals("2.0", Release.raceVersion()!!.first.getString("version"))
    assertTrue(get("nju"))
    assertTrue(asked.none { it.url.host == "ghcr.nju.edu.cn" && it.auth != null })
  }

  @Test fun aTokenIsFetchedWhenAskedFor() {
    answer = { r ->
      when {
        r.url.path == "/token" -> """{"token":"t1"}""".toByteArray()
        r.url.host == "ghcr.io" -> if (r.auth == "Bearer t1") (if ("manifests" in r.url.path) manifest() else good) else throw Denied()
        else -> null
      }
    }
    assertEquals("2.0", Release.raceVersion()!!.first.getString("version"))
    assertTrue(get("ghcr"))
  }

  @Test fun aChannelThatIsGoneBecomesAuto() {
    val ids = listOf("auto") + Release.MIRRORS.map { it.id }
    for (old in listOf("ghfast", "ghproxy", "llkk", "ghproxynet", "server", null)) assertEquals("auto", Release.channel(old, ids))
    for (id in ids) assertEquals(id, Release.channel(id, ids))
  }

  class Denied : IOException()
  class Asked(val url: URL, val auth: String?)

  /** answers every request in the servers' place; null: can't be reached */
  private class Fake(u: URL) : HttpURLConnection(u) {
    private val headers = HashMap<String, String>()
    private var body = ByteArray(0)
    private var done = false
    override fun setRequestProperty(k: String, v: String) = headers.set(k, v)
    override fun connect() {}
    override fun disconnect() {}
    override fun usingProxy() = false
    override fun getResponseCode(): Int {
      if (done) return responseCode
      done = true
      val r = Asked(url, headers["Authorization"])
      asked += r
      responseCode = try {
        body = answer(r) ?: throw IOException("unreachable")
        200
      } catch (_: Denied) {
        401
      }
      return responseCode
    }
    override fun getContentLengthLong() = body.size.toLong()
    override fun getInputStream() = ByteArrayInputStream(body)
  }

  companion object {
    private val asked = CopyOnWriteArrayList<Asked>()
    @Volatile private var answer: (Asked) -> ByteArray? = { null }

    init {
      URL.setURLStreamHandlerFactory { p ->
        if (p != "https") null
        else object : URLStreamHandler() {
          override fun openConnection(u: URL): URLConnection = Fake(u)
        }
      }
    }
  }
}
