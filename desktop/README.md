# GDF Native Windows Desktop Application (.exe)

This directory contains the isolated **Electron** desktop shell for **GDF (Gold Dynamic Flow)**. It packages the production GDF frontend locally inside a hardened Windows desktop executable (`GDF.exe`) with an NSIS Windows installer (`GDF-Setup.exe`) while keeping GDF's scientific engines, authentication, and backend API architecture untouched.

## Architecture & Security Summary

- **Local Frontend Hosting (No AI Studio Redirect)**: The production GDF frontend (`index.html`, `public/js/*`, `public/icons/*`, `public/vendor-three.min.js`) is packaged into `renderer-dist/` and served locally inside Electron over a loopback-only `127.0.0.1` ephemeral HTTP server (`src/localAssetServer.ts`) with strict path confinement and `Referrer-Policy: strict-origin-when-cross-origin`.
- **Cloud Backend Connectivity**: Connects directly to the configured HTTPS GDF backend (default `https://gold-quant-api.onrender.com`, configurable via **Desktop Settings** in the top toolbar or `File -> Backend & Desktop Settings...`) for market data, operator session + CSRF authentication, VOFI registration, and authenticated Gemini Live WebSockets (`/ws/vofi-live`).
- **Electron Hardening**:
  - `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, `webviewTag: false`.
  - Restricted `contextBridge` preload (`window.gdfDesktop`) with validated IPC channels only.
  - Strict `will-navigate` and `setWindowOpenHandler` allowlists (external links limited to official `https://` YouTube hosts).
  - Zero API keys, Firebase admin keys, or Gemini credentials bundled in the executable (`scripts/prepare-frontend.mjs` fails the build if secret patterns appear).
- **Native Panel 14 Desktop Screen & Window Capture**:
  - Uses Electron `desktopCapturer.getSources({ types: ['screen', 'window'] })` and `setDisplayMediaRequestHandler` with an explicit in-app thumbnail picker modal.
  - Supports capturing any monitor, application window, or independently opened YouTube / Bookmap browser window, streaming genuine JPEG frames to the authenticated Gemini Live WebSocket backend with Pause, Resume, Stop, and clean resource teardown on exit.
- **YouTube Observatory & Fallback**:
  - Supports toggling between **Standard (`https://www.youtube.com/embed/...`)** and **Privacy-Enhanced (`https://www.youtube-nocookie.com/embed/...`)** embed modes and opening the built-in **A/B Embed Diagnostic** window.
  - When YouTube restricts embedding or triggers anti-bot sign-in, provides one-click **Open in External Browser** + **Capture YouTube Window in Panel 14** (never copies Google cookies or bypasses YouTube authentication).

## Dependency & Compatibility Report

- **Runtime**: Node.js `>= 20.x` (tested on Node `v22.x`), Electron `35.x`, `electron-builder` `25.x`, TypeScript `5.7.x`.
- **Target OS**: Windows 10 / Windows 11 (`x64`).
- **Installer Format**: NSIS (`GDF-Setup.exe`) installing `GDF.exe`, Desktop shortcut, Start Menu shortcut, and standard Windows uninstaller.
- **Code Signing**: Unsigned by default unless a real code-signing certificate is supplied via `CSC_LINK` and `CSC_KEY_PASSWORD` environment variables during the Windows build. Never fabricate or self-sign certificates for distribution.

## Build Instructions (Windows x64)

Run these commands on a Windows 10/11 x64 machine (or via the included GitHub Actions workflow `.github/workflows/build-windows-desktop.yml`):

```powershell
# 1. Install desktop shell dependencies (isolated from root backend)
npm --prefix desktop install

# 2. Bundle the production GDF frontend & compile Electron TypeScript
npm --prefix desktop run build

# 3. Build the Windows x64 NSIS installer (GDF-Setup.exe) and unpacked app (GDF.exe)
npm --prefix desktop run dist:win
```

### Build Outputs

- Installer: `desktop/release/GDF-Setup.exe`
- Unpacked executable: `desktop/release/win-unpacked/GDF.exe`

### Optional: Local Development Launch on Windows

```powershell
npm --prefix desktop run start
```

## Windows Installation & Acceptance Verification Checklist

Execute on a clean Windows 10/11 x64 machine:
1. Run `GDF-Setup.exe` (if unsigned, click **More info -> Run anyway** in Windows SmartScreen).
2. Verify installation completes and creates both the **GDF** Desktop shortcut and **Start Menu -> GDF** entry.
3. Launch **GDF** from the Desktop or Start Menu shortcut and confirm the main GDF dashboard renders with the GDF taskbar icon, minimize/maximize/close controls, and saved window bounds on relaunch.
4. Open **Desktop Settings** (`Ctrl+,`), confirm the HTTPS GDF backend URL, and click **Test Connection**.
5. Authenticate using GDF's existing operator session / login flow and verify live market charts and VOFI source registration work.
6. In **Panel 14**, click **Start Screen Capture**, pick an open monitor or browser window displaying a YouTube/Bookmap livestream, confirm live JPEG frames stream to Gemini Live, test **Pause / Resume / Stop**, and confirm Pending Observations stay isolated from GDF math engines until explicitly approved.
7. Close GDF and verify `GDF.exe` exits cleanly with no lingering processes.
8. Uninstall via **Windows Settings -> Apps -> GDF** and verify shortcuts and program files are removed cleanly.
