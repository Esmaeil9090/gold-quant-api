# Phase 0 — Root-Cause Confirmation (External Visual Capture Replacement)

Inspection completed strictly read-only prior to any code modification or deletion.

## 1. Compulsory YouTube Source Registration Gate Aborts Live Capture
- **`public/js/vofiGeminiLiveDock.js:930-935`**:
  `startGeminiLiveVisualIntelligence()` checks `const src = getSelectedSource();` and immediately aborts with:
  ```js
  setDockNote('Register or select a YouTube livestream source first.', true);
  return;
  ```
  Capture cannot start without first registering and selecting a YouTube livestream source.
- **`server.ts:2639-2651`**:
  `POST /api/vofi/live/session-token` looks up `vofiOrchestratorService.getSource(sourceId)` and returns HTTP `404 NOT_FOUND` if no registered source exists.
- **`src/services/vofi/geminiLiveVisualBroker.ts:912-929`**:
  The WebSocket handler (`/ws/vofi-live`) rejects the connection (`clientWs.close(1008, 'Unknown sourceId')`) if `callbacks.getSource(sourceId)` is null.
- **`src/services/vofi/vofiOrchestratorService.ts:1890-1902`**:
  `ingestGeminiLiveObservation()` throws `VOFI source "${params.sourceId}" not found.` unless a pre-registered source exists.
- **`index.html:3668-3805`**:
  Renders a fixed, permanently mounted YouTube Livestream & Gemini Live Dock (`#gdfYouTubeLiveDockSection`) directly beneath the GDF candlestick chart, coupled to `#gdfLiveDockPlayerSlot` auto-cropping (`public/js/vofiGeminiLiveDock.js:517-554`).

## 2. Desktop Electron Capture Bridge Confirmed Implemented & Working
- **`public/js/gdfDesktopBridge.js:207-364` & `:610`**:
  `window.gdfAcquireDisplayMedia` (`acquireDisplayMediaUnified`) opens the Electron picker modal (`openElectronCaptureSourcePickerModal`), calls `window.gdfDesktop.listCaptureSources()`, submits the selected source via `window.gdfDesktop.selectCaptureSource(picked.id)`, and invokes `navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })` (falling back to standard browser `navigator.mediaDevices.getDisplayMedia(browserConstraints)` outside Electron).
- **`desktop/src/preload.ts:62-74`**:
  Exposes `listCaptureSources` (`gdf:capture:list-sources`), `selectCaptureSource` (`gdf:capture:select-source`), `clearCaptureSourceSelection` (`gdf:capture:clear-selection`), and `getLastCaptureDiagnostic` (`gdf:capture:get-last-diagnostic`) through a hardened `contextBridge`.
- **`desktop/src/main.ts:44-49`, `:540-620`, `:722-779`**:
  Implements `pendingCaptureSelection` (30s TTL `CAPTURE_SELECTION_TTL_MS`), enumerates displays and application windows via `desktopCapturer.getSources({ types: ['screen', 'window'], ... })`, validates origin via `isCaptureOriginAuthorized(request.securityOrigin, request.frame?.url, localServer?.origin)`, and resolves `setDisplayMediaRequestHandler` with `callback({ video: matched })`.

## 3. Android Explicitly Blocked & Zero `MediaProjection` Path Exists
- **`public/js/vofiGeminiLiveDock.js:124-156` & `:937-944`**:
  `detectDisplayMediaSupport()` computes `isMobile = !isElectron && /Android|iPhone|iPad|iPod|Mobile/i.test(ua)` (line 127) and `supported: hasApi && !isMobile` (line 145), hard-blocking Android before capture can even attempt a native bridge.
- **`public/js/vofiYouTubeObservatory.js:146-184`, `:841`, `:1277`**:
  Duplicates the same UA mobile block (`if (caps.isMobile)` aborts live capture).
- **Repository-wide search (`MediaProjection`)**:
  Zero Android `MediaProjection` bridge, JavaScriptInterface contract, or Android foreground capture service exists anywhere in the repository.

## 4. Additional Structural Gaps Identified
- **Dynamic resize & window movement**: `public/js/vofiGeminiLiveDock.js:556-608` has no `video` `resize` tracking, no `Change Target` mid-session switching, and no structured diagnostic codes (`PERMISSION_DENIED`, `STREAM_ENDED`, `INVALID_FRAME`, `WEBSOCKET_DISCONNECT`, `GEMINI_ERROR`, `ANDROID_BRIDGE_UNAVAILABLE`).
- **Missing mandatory origin tag & 6-stage pipeline separation**: `src/contracts/vofiContracts.ts:86-160` lacks `dataOriginTag: 'USER_PROVIDED_EXTERNAL_DATA'` and explicit stage-by-stage separation of `directVisualEvidence`, `ocrText`, and `inferredInterpretation` across a clean 6-stage pipeline.
