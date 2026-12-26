package com.gdfquant.android.capture

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.util.Base64
import android.util.DisplayMetrics
import android.view.WindowManager
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Foreground MediaProjection service for native Android external screen capture.
 *
 * Captures real screen frames via Android MediaProjection + VirtualDisplay + ImageReader,
 * handles dynamic orientation/dimension changes via VirtualDisplay.resize(), and emits
 * timestamped JPEG frames to GdfMediaProjectionBridge for forwarding to Gemini Live.
 *
 * Never fabricates frames or simulates capture when MediaProjection permission is absent.
 */
class GdfScreenCaptureService : Service() {

    companion object {
        const val ACTION_START = "com.gdfquant.android.capture.ACTION_START"
        const val ACTION_PAUSE = "com.gdfquant.android.capture.ACTION_PAUSE"
        const val ACTION_RESUME = "com.gdfquant.android.capture.ACTION_RESUME"
        const val ACTION_STOP = "com.gdfquant.android.capture.ACTION_STOP"

        const val EXTRA_RESULT_CODE = "extra_result_code"
        const val EXTRA_RESULT_DATA = "extra_result_data"
        const val EXTRA_INTERVAL_MS = "extra_interval_ms"
        const val EXTRA_TARGET_LABEL = "extra_target_label"

        private const val NOTIFICATION_CHANNEL_ID = "gdf_external_capture_channel"
        private const val NOTIFICATION_ID = 4104
        private const val MAX_OUTPUT_WIDTH = 1024
        private const val JPEG_QUALITY = 80

        @Volatile
        var frameListener: FrameListener? = null
    }

    interface FrameListener {
        fun onFrameCaptured(
            jpegBase64: String,
            width: Int,
            height: Int,
            capturedAtMs: Long,
            targetLabel: String,
        )

        fun onCaptureError(code: String, message: String)
        fun onCaptureEnded(reason: String)
    }

    private var mediaProjection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var captureThread: HandlerThread? = null
    private var captureHandler: Handler? = null

    private val isPaused = AtomicBoolean(false)
    private val lastEmitMs = AtomicLong(0L)
    private var intervalMs: Long = 1500L
    private var currentWidth: Int = 0
    private var currentHeight: Int = 0
    private var currentDensityDpi: Int = DisplayMetrics.DENSITY_DEFAULT
    private var targetLabel: String = "Android Screen (MediaProjection)"

    private val projectionCallback = object : MediaProjection.Callback() {
        override fun onStop() {
            frameListener?.onCaptureEnded("Android MediaProjection session was stopped by the user or OS.")
            stopCaptureInternal()
            stopSelf()
        }

        override fun onCapturedContentResize(width: Int, height: Int) {
            if (width > 0 && height > 0 && (width != currentWidth || height != currentHeight)) {
                reconfigureSurface(width, height, currentDensityDpi)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Int.MIN_VALUE)
                val resultData: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(EXTRA_RESULT_DATA)
                }
                intervalMs = intent.getLongExtra(EXTRA_INTERVAL_MS, 1500L).coerceIn(1000L, 10_000L)
                targetLabel = intent.getStringExtra(EXTRA_TARGET_LABEL)?.take(120)
                    ?: "Android Screen (MediaProjection)"

                if (resultData == null || resultCode == Int.MIN_VALUE) {
                    frameListener?.onCaptureError(
                        "PERMISSION_DENIED",
                        "Android MediaProjection consent token is missing or denied.",
                    )
                    stopSelf()
                    return START_NOT_STICKY
                }

                startForegroundCompat()
                startProjection(resultCode, resultData)
            }

            ACTION_PAUSE -> {
                isPaused.set(true)
            }

            ACTION_RESUME -> {
                isPaused.set(false)
            }

            ACTION_STOP -> {
                stopCaptureInternal()
                stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopCaptureInternal()
        super.onDestroy()
    }

    private fun startForegroundCompat() {
        val notification = Notification.Builder(this, NOTIFICATION_CHANNEL_ID)
            .setContentTitle("GDF External Visual Capture Active")
            .setContentText("Streaming user-authorized frames to GDF Pending Review")
            .setSmallIcon(android.R.drawable.ic_menu_camera)
            .setOngoing(true)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun startProjection(resultCode: Int, resultData: Intent) {
        stopCaptureInternal()
        try {
            val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            val projection = mgr.getMediaProjection(resultCode, resultData)
            if (projection == null) {
                frameListener?.onCaptureError(
                    "PERMISSION_DENIED",
                    "MediaProjectionManager returned null projection.",
                )
                stopSelf()
                return
            }

            captureThread = HandlerThread("GdfMediaProjectionThread").apply { start() }
            captureHandler = Handler(captureThread!!.looper)

            mediaProjection = projection
            projection.registerCallback(projectionCallback, captureHandler)

            val metrics = resolveDisplayMetrics()
            currentWidth = metrics.widthPixels.coerceAtLeast(320)
            currentHeight = metrics.heightPixels.coerceAtLeast(240)
            currentDensityDpi = metrics.densityDpi.coerceAtLeast(160)

            isPaused.set(false)
            setupImageReaderAndVirtualDisplay(currentWidth, currentHeight, currentDensityDpi)
        } catch (err: Throwable) {
            frameListener?.onCaptureError(
                "STREAM_ENDED",
                "Failed to initialize Android MediaProjection: ${err.message ?: err.javaClass.simpleName}",
            )
            stopCaptureInternal()
            stopSelf()
        }
    }

    private fun setupImageReaderAndVirtualDisplay(width: Int, height: Int, dpi: Int) {
        imageReader?.close()
        virtualDisplay?.release()

        val reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
        reader.setOnImageAvailableListener({ r ->
            processNextImage(r)
        }, captureHandler)
        imageReader = reader

        virtualDisplay = mediaProjection?.createVirtualDisplay(
            "GdfExternalVisualCapture",
            width,
            height,
            dpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            reader.surface,
            null,
            captureHandler,
        )
    }

    private fun reconfigureSurface(newWidth: Int, newHeight: Int, dpi: Int) {
        currentWidth = newWidth
        currentHeight = newHeight
        imageReader?.close()
        val reader = ImageReader.newInstance(newWidth, newHeight, PixelFormat.RGBA_8888, 2)
        reader.setOnImageAvailableListener({ r -> processNextImage(r) }, captureHandler)
        imageReader = reader
        virtualDisplay?.resize(newWidth, newHeight, dpi)
        virtualDisplay?.surface = reader.surface
    }

    private fun processNextImage(reader: ImageReader) {
        var image: Image? = null
        try {
            image = reader.acquireLatestImage() ?: return
            if (isPaused.get()) return

            val nowMs = System.currentTimeMillis()
            if (nowMs - lastEmitMs.get() < intervalMs) {
                return
            }

            val width = image.width
            val height = image.height
            if (width <= 0 || height <= 0) return

            val plane = image.planes[0]
            val buffer = plane.buffer
            val pixelStride = plane.pixelStride
            val rowStride = plane.rowStride
            val rowPadding = rowStride - pixelStride * width
            val bitmapWidth = width + rowPadding / pixelStride

            val rawBitmap = Bitmap.createBitmap(bitmapWidth, height, Bitmap.Config.ARGB_8888)
            rawBitmap.copyPixelsFromBuffer(buffer)

            val cropped = Bitmap.createBitmap(rawBitmap, 0, 0, width, height)
            rawBitmap.recycle()

            val targetWidth = width.coerceAtMost(MAX_OUTPUT_WIDTH)
            val targetHeight = ((height.toDouble() * targetWidth.toDouble()) / width.toDouble())
                .toInt()
                .coerceAtLeast(1)

            val outputBitmap = if (targetWidth < width) {
                Bitmap.createScaledBitmap(cropped, targetWidth, targetHeight, true).also {
                    cropped.recycle()
                }
            } else {
                cropped
            }

            val baos = ByteArrayOutputStream()
            outputBitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, baos)
            val outW = outputBitmap.width
            val outH = outputBitmap.height
            outputBitmap.recycle()

            val jpegBytes = baos.toByteArray()
            if (jpegBytes.size < 64) return

            lastEmitMs.set(nowMs)
            val b64 = Base64.encodeToString(jpegBytes, Base64.NO_WRAP)
            frameListener?.onFrameCaptured(b64, outW, outH, nowMs, targetLabel)
        } catch (err: Throwable) {
            frameListener?.onCaptureError(
                "INVALID_FRAME",
                "Android ImageReader frame encode failed: ${err.message ?: err.javaClass.simpleName}",
            )
        } finally {
            try {
                image?.close()
            } catch (_: Throwable) {
            }
        }
    }

    private fun resolveDisplayMetrics(): DisplayMetrics {
        val metrics = DisplayMetrics()
        val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val bounds = wm.currentWindowMetrics.bounds
            metrics.widthPixels = bounds.width()
            metrics.heightPixels = bounds.height()
            metrics.densityDpi = resources.configuration.densityDpi
        } else {
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealMetrics(metrics)
        }
        return metrics
    }

    private fun stopCaptureInternal() {
        try {
            virtualDisplay?.release()
        } catch (_: Throwable) {
        }
        virtualDisplay = null

        try {
            imageReader?.close()
        } catch (_: Throwable) {
        }
        imageReader = null

        try {
            mediaProjection?.unregisterCallback(projectionCallback)
            mediaProjection?.stop()
        } catch (_: Throwable) {
        }
        mediaProjection = null

        try {
            captureThread?.quitSafely()
        } catch (_: Throwable) {
        }
        captureThread = null
        captureHandler = null
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(NotificationManager::class.java)
            val channel = NotificationChannel(
                NOTIFICATION_CHANNEL_ID,
                "GDF External Visual Capture",
                NotificationManager.IMPORTANCE_LOW,
            )
            mgr?.createNotificationChannel(channel)
        }
    }
}
