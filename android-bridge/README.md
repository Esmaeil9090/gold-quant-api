# GDF Native Android MediaProjection Bridge

Android mobile browsers (Chrome / WebView) do **not** implement `navigator.mediaDevices.getDisplayMedia()`. To capture external apps or full screens on Android, the native Android wrapper hosting GDF's WebView must register `GdfMediaProjectionBridge` on the WebView as `window.GdfAndroidMediaProjection`.

## Required Integration Steps (Native Android App Wrapper)

1. Merge `AndroidManifest.projection.xml` permissions and `<service android:foregroundServiceType="mediaProjection" />` into your Android app's `AndroidManifest.xml`.
2. Add `GdfScreenCaptureService.kt` and `GdfMediaProjectionBridge.kt` to your Android app module (`package com.gdfquant.android.capture`).
3. Register the bridge on your GDF `WebView`:
   ```kotlin
   val captureBridge = GdfMediaProjectionBridge(this, webView)
   webView.addJavascriptInterface(captureBridge, "GdfAndroidMediaProjection")
   ```
4. Forward `onActivityResult(requestCode, resultCode, data)` (or `ActivityResultLauncher`) to `captureBridge.onActivityResult(...)`.

## Runtime Honesty Guarantee

When GDF runs inside a standard Android browser (without `window.GdfAndroidMediaProjection`), `externalVisualCaptureController.js` explicitly surfaces diagnostic code `ANDROID_BRIDGE_UNAVAILABLE` and **never** fakes or simulates Android screen capture.
