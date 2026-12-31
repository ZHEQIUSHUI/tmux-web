package com.zheqiushui.tmuxweb

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import android.webkit.WebView
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.OutputStream
import java.net.URLDecoder
import kotlin.concurrent.thread

/** The name a Content-Disposition gives, or null. `filename*` (any language) comes before `filename`; Android's own guess doesn't read it. */
fun dispositionName(disposition: String?): String? {
  if (disposition == null) return null
  val star = Regex("""filename\*\s*=\s*"?([\w-]+)'[^']*'([^;"\s]+)""", RegexOption.IGNORE_CASE).find(disposition)
  val name = star?.let {
    // + is a plain character here, not a space
    try { URLDecoder.decode(it.groupValues[2].replace("+", "%2B"), it.groupValues[1]) } catch (_: Exception) { null }
  } ?: Regex("""filename\s*=\s*(?:"([^"]*)"|([^;\s]+))""", RegexOption.IGNORE_CASE).find(disposition)?.let { it.groupValues[1].ifEmpty { it.groupValues[2] } }
  return name?.let(::safeName)
}

/** Fit to be a file's name; null if nothing is left of it. */
fun safeName(name: String): String? =
  name.replace(Regex("""[/\\:*?"<>|\x00-\x1f]"""), "_").trim().trimStart('.').ifEmpty { null }

/** The page's downloads, into the phone's 下载 folder. */
object Downloads {
  /** Notes the name a link gives its file: for a file made in the page (blob:) it isn't told to us. */
  const val NOTE_NAMES = """(function(){if(window.__twSaves)return;var s=window.__twSaves={};addEventListener('click',function(e){
    var a=e.target&&e.target.closest&&e.target.closest('a[download]');if(a&&a.href.indexOf('blob:')===0)s[a.href]=a.download;},true);})()"""

  /** Before Android 10 the folder needs a permission. */
  fun needsPermission(c: Context) =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && c.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED

  fun start(web: WebView, url: String, ua: String?, disposition: String?, mime: String?) {
    when {
      url.startsWith("blob:") -> saveBlob(web, url, mime)
      URLUtil.isNetworkUrl(url) -> fetch(web.context, url, ua, dispositionName(disposition) ?: URLUtil.guessFileName(url, disposition, mime))
      else -> toast(web.context, "这个链接不能下载")
    }
  }

  private fun fetch(c: Context, url: String, ua: String?, name: String) {
    try {
      val req = DownloadManager.Request(Uri.parse(url))
        .setTitle(name)
        .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
      // the jar has each server's login at its own address: the url's cookie is this page's
      CookieManager.getInstance().getCookie(url)?.let { req.addRequestHeader("Cookie", it) }
      ua?.let { req.addRequestHeader("User-Agent", it) }
      c.getSystemService(DownloadManager::class.java).enqueue(req)
      toast(c, "开始下载 $name")
    } catch (e: Exception) {
      toast(c, "下载失败：${e.message}")
    }
  }

  // ---- a file made in the page: only the page can read it ----

  /** characters of base64 fetched from the page at a time */
  private const val PART = 1 shl 20

  private fun saveBlob(web: WebView, url: String, mime: String?) {
    val u = JSONObject.quote(url)
    // read at once (the page drops the address soon after); the text waits in the page until we have it all
    web.evaluateJavascript(
      """(function(){var o=(window.__twBlobs=window.__twBlobs||{})[$u]={};fetch($u).then(function(r){return r.blob()}).then(function(b){
        var f=new FileReader();f.onload=function(){o.data=String(f.result).split(',')[1]||''};f.onerror=function(){o.err=1};f.readAsDataURL(b)}).catch(function(){o.err=1});
        return (window.__twSaves||{})[$u]||''})()""",
    ) { r ->
      val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
      val name = safeName(string(r)) ?: ("download" + if (ext != null) ".$ext" else "")
      waitBlob(web, u, name, mime, 0)
    }
  }

  private fun waitBlob(web: WebView, u: String, name: String, mime: String?, tries: Int) {
    web.evaluateJavascript("(function(){var o=(window.__twBlobs||{})[$u];return !o||o.err?-1:o.data==null?-2:o.data.length})()") { r ->
      val size = r?.toIntOrNull() ?: -1
      when {
        size >= 0 -> readBlob(web, u, name, mime, size, StringBuilder(size))
        size == -2 && tries < 150 -> web.postDelayed({ waitBlob(web, u, name, mime, tries + 1) }, 200)
        else -> toast(web.context, "下载失败：$name")
      }
    }
  }

  private fun readBlob(web: WebView, u: String, name: String, mime: String?, size: Int, got: StringBuilder) {
    if (got.length < size) {
      web.evaluateJavascript("((window.__twBlobs||{})[$u]||{data:''}).data.substr(${got.length},$PART)") { r ->
        val part = string(r)
        if (part.isEmpty()) toast(web.context, "下载失败：$name") else readBlob(web, u, name, mime, size, got.append(part))
      }
      return
    }
    web.evaluateJavascript("delete window.__twBlobs[$u]", null)
    val c = web.context.applicationContext
    thread {
      val said = try {
        write(c, name, mime) { it.write(Base64.decode(got.toString(), Base64.DEFAULT)) }
        "已存到「下载」：$name"
      } catch (e: Exception) {
        "下载失败：${e.message}"
      }
      web.post { toast(c, said) }
    }
  }

  @SuppressLint("InlinedApi")
  private fun write(c: Context, name: String, mime: String?, body: (OutputStream) -> Unit) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      @Suppress("DEPRECATION")
      val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS).apply { mkdirs() }
      val dot = name.lastIndexOf('.').takeIf { it > 0 } ?: name.length
      var file = File(dir, name)
      var n = 1
      while (file.exists()) file = File(dir, "${name.substring(0, dot)} (${n++})${name.substring(dot)}")
      file.outputStream().use(body)
      return
    }
    val values = ContentValues().apply {
      put(MediaStore.Downloads.DISPLAY_NAME, name)
      if (!mime.isNullOrEmpty()) put(MediaStore.Downloads.MIME_TYPE, mime)
    }
    val at = c.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: error("不能写入「下载」")
    try {
      (c.contentResolver.openOutputStream(at) ?: error("不能写入「下载」")).use(body)
    } catch (e: Exception) {
      c.contentResolver.delete(at, null, null)
      throw e
    }
  }

  /** a string from the page: it comes as JSON */
  private fun string(json: String?): String = try { JSONArray("[$json]").optString(0, "") } catch (_: Exception) { "" }

  private fun toast(c: Context, s: String) = Toast.makeText(c, s, Toast.LENGTH_SHORT).show()
}
