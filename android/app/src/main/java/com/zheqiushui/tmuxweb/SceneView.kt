package com.zheqiushui.tmuxweb

import android.annotation.SuppressLint
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Spacer
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.delay

/**
 * The tree and its three suns from the login page, under the server list: a page carried in the app
 * (app-scene/scene.html), so it needs no server. Its edges dissolve into [background], and two small
 * rows show it in another season or at another hour; the small x beside them calls [onClose].
 * It draws only while [playing].
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun SceneView(playing: Boolean, background: Color, modifier: Modifier, onClose: () -> Unit) {
  val close by rememberUpdatedState(onClose)
  val color = "#%06x".format(background.toArgb() and 0xFFFFFF)
  // the servers first: starting a WebView holds up the screen for a moment
  var ready by remember { mutableStateOf(false) }
  LaunchedEffect(Unit) { delay(400); ready = true }
  // its process can be killed for memory: then the space stays empty until the list opens again
  var gone by remember { mutableStateOf(false) }
  if (gone || !ready) return Spacer(modifier)
  AndroidView(
    modifier = modifier,
    factory = { context ->
      WebView(context).apply {
        layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        setBackgroundColor(0)
        settings.javaScriptEnabled = true
        isVerticalScrollBarEnabled = false
        overScrollMode = View.OVER_SCROLL_NEVER
        webViewClient = object : WebViewClient() {
          override fun onPageFinished(view: WebView, url: String) = view.evaluateJavascript("window.sceneClosable && sceneClosable()", null)

          override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (request.url.scheme == "scene") close()
            return true // nothing else to go to
          }

          override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            gone = true
            return true
          }
        }
        loadUrl("file:///android_asset/scene.html$color")
      }
    },
    update = { web ->
      if (playing) web.onResume() else web.onPause()
      web.evaluateJavascript("window.scenePause && (scenePause(${!playing}), sceneBackground('$color'))", null)
    },
    onRelease = { it.destroy() },
  )
}
