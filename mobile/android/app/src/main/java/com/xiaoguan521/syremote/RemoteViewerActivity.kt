package com.xiaoguan521.syremote

import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/**
 * Fullscreen landscape WebView viewer for TailRemote 120fps WebRTC desktop sessions,
 * paired with a collapsible UU-style floating touch toolbar for PC shortcut keys & soft keyboard.
 */
class RemoteViewerActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_URL = "extra_remote_url"
        const val EXTRA_TITLE = "extra_remote_title"
    }

    private enum class OrientationMode(val label: String, val androidMode: Int) {
        LANDSCAPE("横屏", ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE),
        PORTRAIT("竖屏", ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT),
        AUTO("自动", ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR),
    }

    private lateinit var webView: WebView
    private var toolbarExpanded = false
    private var shortcutsExpanded = false
    private var orientationMode = OrientationMode.LANDSCAPE

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        requestedOrientation = orientationMode.androidMode
        hideSystemBars()

        val remoteUrl = intent.getStringExtra(EXTRA_URL) ?: ""
        val remoteTitle = intent.getStringExtra(EXTRA_TITLE) ?: "远程桌面"
        val parsedUri = android.net.Uri.parse(remoteUrl)
        val allowedHost = parsedUri.host?.lowercase() ?: ""
        val port = parsedUri.port
        val validUrl = parsedUri.scheme.equals("https", ignoreCase = true) &&
            parsedUri.userInfo.isNullOrEmpty() &&
            allowedHost.isNotBlank() &&
            allowedHost != "localhost" &&
            allowedHost != "127.0.0.1" &&
            allowedHost != "::1" &&
            (port == -1 || port == 443 || port == 7443)

        if (!validUrl) {
            finish()
            return
        }

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#0D1016"))
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#0D1016"))
            setLayerType(View.LAYER_TYPE_HARDWARE, null)
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                useWideViewPort = true
                loadWithOverviewMode = true
                builtInZoomControls = false
                displayZoomControls = false
                cacheMode = WebSettings.LOAD_DEFAULT
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: android.webkit.WebResourceRequest?
                ): Boolean {
                    val u = request?.url ?: return true
                    val ok = u.scheme.equals("https", ignoreCase = true) &&
                        u.host.equals(allowedHost, ignoreCase = true)
                    return !ok
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    // Grant audio/video/protected-media permissions for WebRTC remote session
                    request.grant(request.resources)
                }
            }
        }

        root.addView(
            webView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )

        root.addView(buildFloatingTouchBar(remoteTitle))
        setContentView(root)

        webView.loadUrl(remoteUrl)
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        hideSystemBars()
        // Notify TailRemote web viewer to recalculate video canvas aspect ratio cleanly
        webView.postDelayed({
            webView.evaluateJavascript("window.dispatchEvent(new Event('resize'));", null)
        }, 120)
    }

    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.hide(WindowInsetsCompat.Type.systemBars())
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    }

    private fun buildFloatingTouchBar(title: String): View {
        val density = resources.displayMetrics.density
        fun dp(v: Int) = (v * density).toInt()

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.CENTER_HORIZONTAL
            ).apply {
                topMargin = dp(8)
            }
        }

        val panelBg = GradientDrawable().apply {
            setColor(Color.parseColor("#E610151E"))
            cornerRadius = dp(16).toFloat()
            setStroke(dp(1), Color.parseColor("#2A3548"))
        }

        val primaryRow = LinearLayout(this).apply {
            visibility = View.GONE
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = panelBg
            setPadding(dp(8), dp(6), dp(8), dp(6))
        }

        val shortcutsScroll = HorizontalScrollView(this).apply {
            visibility = View.GONE
            isHorizontalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = dp(6)
            }
        }

        val shortcutsRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = panelBg
            setPadding(dp(8), dp(6), dp(8), dp(6))
        }

        fun makeChip(label: String, accent: Boolean = false, danger: Boolean = false, last: Boolean = false, onClick: (TextView) -> Unit): TextView {
            val bg = GradientDrawable().apply {
                setColor(
                    when {
                        danger -> Color.parseColor("#DC2626")
                        accent -> Color.parseColor("#2859D9")
                        else -> Color.parseColor("#1C2535")
                    }
                )
                cornerRadius = dp(10).toFloat()
            }
            return TextView(this).apply {
                text = label
                textSize = 12.5f
                setTextColor(Color.WHITE)
                background = bg
                setPadding(dp(12), dp(6), dp(12), dp(6))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    marginEnd = if (last) 0 else dp(6)
                }
                setOnClickListener { onClick(this) }
            }
        }

        // First row: 键盘、方向、快捷键、退出 (exit is always visible without scrolling)
        primaryRow.addView(makeChip("键盘", accent = true) { toggleSoftKeyboard() })
        primaryRow.addView(makeChip("方向:${orientationMode.label}") { chip ->
            orientationMode = when (orientationMode) {
                OrientationMode.LANDSCAPE -> OrientationMode.PORTRAIT
                OrientationMode.PORTRAIT -> OrientationMode.AUTO
                OrientationMode.AUTO -> OrientationMode.LANDSCAPE
            }
            requestedOrientation = orientationMode.androidMode
            chip.text = "方向:${orientationMode.label}"
            webView.postDelayed({
                webView.evaluateJavascript("window.dispatchEvent(new Event('resize'));", null)
            }, 150)
        })
        primaryRow.addView(makeChip("快捷键") { chip ->
            shortcutsExpanded = !shortcutsExpanded
            shortcutsScroll.visibility = if (shortcutsExpanded) View.VISIBLE else View.GONE
            chip.text = if (shortcutsExpanded) "收起快捷键" else "快捷键"
        })
        primaryRow.addView(makeChip("退出", danger = true, last = true) { finish() })

        // Secondary panel: Esc, Tab, Win, Ctrl+C, Ctrl+V, Alt+Tab, 重连
        shortcutsRow.addView(makeChip("Esc") { dispatchJsKey("Escape", "Escape", 27) })
        shortcutsRow.addView(makeChip("Tab") { dispatchJsKey("Tab", "Tab", 9) })
        shortcutsRow.addView(makeChip("Win") { dispatchJsKey("Meta", "MetaLeft", 91) })
        shortcutsRow.addView(makeChip("复制") { dispatchJsCombo("c", "KeyC", 67, ctrl = true) })
        shortcutsRow.addView(makeChip("粘贴") { dispatchJsCombo("v", "KeyV", 86, ctrl = true) })
        shortcutsRow.addView(makeChip("Alt+Tab") { dispatchJsCombo("Tab", "Tab", 9, alt = true) })
        shortcutsRow.addView(makeChip("重连", last = true) { webView.reload() })

        shortcutsScroll.addView(shortcutsRow)

        val pillBg = GradientDrawable().apply {
            setColor(Color.parseColor("#CC10151E"))
            cornerRadius = dp(14).toFloat()
            setStroke(dp(1), Color.parseColor("#88ADFF"))
        }

        val togglePill = TextView(this).apply {
            text = "▾ $title"
            textSize = 11.5f
            setTextColor(Color.parseColor("#EDF2FA"))
            background = pillBg
            setPadding(dp(12), dp(4), dp(12), dp(4))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dp(6)
            }
            setOnClickListener {
                toolbarExpanded = !toolbarExpanded
                primaryRow.visibility = if (toolbarExpanded) View.VISIBLE else View.GONE
                if (!toolbarExpanded) {
                    shortcutsExpanded = false
                    shortcutsScroll.visibility = View.GONE
                }
                text = if (toolbarExpanded) "▴ 收起" else "▾ $title"
            }
        }

        container.addView(togglePill)
        container.addView(primaryRow)
        container.addView(shortcutsScroll)
        return container
    }

    private fun dispatchJsKey(key: String, code: String, keyCode: Int) {
        val js = """
            (function(){
              var t = document.activeElement || document.body;
              var opts = {key:'$key', code:'$code', keyCode:$keyCode, which:$keyCode, bubbles:true, cancelable:true};
              t.dispatchEvent(new KeyboardEvent('keydown', opts));
              t.dispatchEvent(new KeyboardEvent('keyup', opts));
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
    }

    private fun dispatchJsCombo(key: String, code: String, keyCode: Int, ctrl: Boolean = false, alt: Boolean = false) {
        val js = """
            (function(){
              var t = document.activeElement || document.body;
              var opts = {key:'$key', code:'$code', keyCode:$keyCode, which:$keyCode, ctrlKey:$ctrl, altKey:$alt, bubbles:true, cancelable:true};
              t.dispatchEvent(new KeyboardEvent('keydown', opts));
              t.dispatchEvent(new KeyboardEvent('keyup', opts));
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
    }

    private fun toggleSoftKeyboard() {
        webView.requestFocus()
        val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        imm.toggleSoftInput(InputMethodManager.SHOW_FORCED, 0)
    }

    override fun onDestroy() {
        webView.destroy()
        super.onDestroy()
    }
}
