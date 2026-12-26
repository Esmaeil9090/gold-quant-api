package com.gdfquant.android.capture

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject

/**
 * WebView JavaScript bridge registered as `window.GdfAndroidMediaProjection`.
 *
 * Host Activity setup:
 *   1. val bridge = GdfMediaProjectionBridge(activity, webView)
 *   2. webView.addJavascriptInterface(bridge, "GdfAndroidMediaProjection")
 *   3. Forward ActivityResult for REQUEST_CODE_MEDIA_PROJECTION to bridge.onActivityResult(...)
 */
class GdfMediaProjectionBridge(
    private val activity: Activity,
    private val webView: WebView,
) {
    companion object {
        const val REQUEST_CODE_MEDIA_PROJECTION = 9412
    }

    private var pendingIntervalMs: Long = 1500L
    private var lastResultCode: Int? = null
    private var lastResultData: Intent? = null

    init {
        GdfScreenCaptureService.frameListener = object : GdfScreenCaptureService.FrameListener {
            override fun onFrameCaptured(
                jpegBase64: String,
                width: Int,
                height: Int,
                capturedAtMs: Long,
                targetLabel: String,
            ) {
                val payload = JSONObject().apply {
                    put("jpegBase64", jpegBase64)
                    put("width", width)
                    put("height", height)
                    put("capturedAtMs", capturedAtMs)
                    put("displaySurface", "android_screen")
                    put("targetLabel", targetLabel)
                }
                dispatchJs("window.__gdfOnAndroidMediaProjectionFrame && window.__gdfOnAndroidMediaProjectionFrame($payload);")
            }

            override fun onCaptureError(code: String, message: String) {
                val safeCode = JSONObject.quote(code)
                val safeMsg = JSONObject.quote(message)
                dispatchJs("window.__gdfOnAndroidMediaProjectionError && window.__gdfOnAndroidMediaProjectionError($safeCode, $safeMsg);")
            }

            override fun onCaptureEnded(reason: String) {
                val safeReason = JSONObject.quote(reason)
                dispatchJs("window.__gdfOnAndroidMediaProjectionError && window.__gdfOnAndroidMediaProjectionError('STREAM_ENDED', $safeReason);")
            }
        }
    }

    @JavascriptInterface
    fun isAvailable(): Boolean = true

    @JavascriptInterface
    fun getCapabilities(): String {
        val obj = JSONObject().apply {
            put("bridge", "GdfAndroidMediaProjection")
            put("sdkInt", Build.VERSION.SDK_INT)
            put("supportsSingleAppChoice", Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
            put("supportsFullDisplay", true)
        }
        return obj.toString()
    }

    @JavascriptInterface
    fun requestPermission() {
        activity.runOnUiThread {
            val mgr = activity.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            val intent = mgr.createScreenCaptureIntent()
            @Suppress("DEPRECATION")
            activity.startActivityForResult(intent, REQUEST_CODE_MEDIA_PROJECTION)
        }
    }

    @JavascriptInterface
    fun startCapture(intervalMs: Int) {
        pendingIntervalMs = intervalMs.toLong().coerceIn(1000L, 10_000L)
        val code = lastResultCode
        val data = lastResultData
        if (code == null || data == null) {
            requestPermission()
            return
        }
        launchServiceStart(code, data, pendingIntervalMs)
    }

    @JavascriptInterface
    fun pauseCapture() {
        val intent = Intent(activity, GdfScreenCaptureService::class.java).apply {
            action = GdfScreenCaptureService.ACTION_PAUSE
        }
        activity.startService(intent)
    }

    @JavascriptInterface
    fun resumeCapture() {
        val intent = Intent(activity, GdfScreenCaptureService::class.java).apply {
            action = GdfScreenCaptureService.ACTION_RESUME
        }
        activity.startService(intent)
    }

    @JavascriptInterface
    fun changeTarget() {
        stopCapture()
        lastResultCode = null
        lastResultData = null
        requestPermission()
    }

    @JavascriptInterface
    fun stopCapture() {
        val intent = Intent(activity, GdfScreenCaptureService::class.java).apply {
            action = GdfScreenCaptureService.ACTION_STOP
        }
        activity.startService(intent)
    }

    fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode != REQUEST_CODE_MEDIA_PROJECTION) return
        if (resultCode != Activity.RESULT_OK || data == null) {
            val msg = JSONObject.quote("User denied Android MediaProjection screen capture permission.")
            dispatchJs("window.__gdfOnAndroidMediaProjectionError && window.__gdfOnAndroidMediaProjectionError('PERMISSION_DENIED', $msg);")
            return
        }
        lastResultCode = resultCode
        lastResultData = data
        launchServiceStart(resultCode, data, pendingIntervalMs)
    }

    private fun launchServiceStart(resultCode: Int, data: Intent, intervalMs: Long) {
        val intent = Intent(activity, GdfScreenCaptureService::class.java).apply {
            action = GdfScreenCaptureService.ACTION_START
            putExtra(GdfScreenCaptureService.EXTRA_RESULT_CODE, resultCode)
            putExtra(GdfScreenCaptureService.EXTRA_RESULT_DATA, data)
            putExtra(GdfScreenCaptureService.EXTRA_INTERVAL_MS, intervalMs)
            putExtra(GdfScreenCaptureService.EXTRA_TARGET_LABEL, "Android MediaProjection Screen")
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            activity.startForegroundService(intent)
        } else {
            activity.startService(intent)
        }
    }

    private fun dispatchJs(script: String) {
        activity.runOnUiThread {
            webView.evaluateJavascript(script, null)
        }
    }
}
