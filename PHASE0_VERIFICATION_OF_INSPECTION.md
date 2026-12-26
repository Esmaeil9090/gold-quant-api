# GDF — Phase 0 Verification of Inspection Report

**Date**: 2026-12-26  
**Scope**: Complete pre-implementation audit of the existing GDF (Gold Dynamic Flow) repository prior to the Hierarchical Microstructure + Macro System, High-Accuracy External Visual Capture, Multi-Asset Intelligence (`XAUUSD · US100 · BTC`), and Asset-Specific Opening Range Breakout (ORB) upgrade.

---

## 1. Inspected Repository Modules & Verified Current State

### 1.1 Core Mathematical & Microstructure Engines (`src/engine/`)
- **`src/engine/scientificCore.ts`**: Verified intact. Implements volume-clock transformation, 6D latent state-space filter, GARCH volatility, liquidity/absorption modeling, residual analysis, and scientific scoreboard. Zero synthetic candle generation.
- **`src/engine/quantEngine.ts`**: Verified intact. Orchestrates candle analytics, ATR, directional pressure, macro wind vector, VPIN telemetry, sweep discriminator, Morse manifold, cointegration basis, PCA macro factors, GARCH volatility, and ensemble generation.
- **`src/engine/orderFlowIntelligence.ts`**: Verified intact. Computes order-flow imbalance (OFI), absorption, resting/sweeping liquidity diagnostics, and OHLCV-proxy provenance disclosures.
- **`src/engine/btcEngineEntry.ts` & `src/engine/btcScientificCore.ts`**: Verified intact. Dedicated BTC Brain (`BDF-B`) with live public perpetual derivatives fetcher (Bybit V5 Linear, OKX Swap, Binance Futures) strictly separating Spot vs Perp Mark prices.
- **`src/engine/mathematicalGammaEngine.ts`**: Verified intact (System A — pure mathematical manifold curvature, strictly segregated from options gamma).
- **`src/engine/optionsGammaIntelligenceEngine.ts`**: Verified intact (System B — exact analytical Black-Scholes & Black-76 Greeks including Delta, Gamma, Vega, Theta, Rho, Vanna, Volga, Charm, Color, Speed, and Barone-Adesi-Whaley American early-exercise premium diagnostic).
- **`src/engine/optionsMarketDynamicsEngine.ts`**: Verified intact, **with identified Phase 4 gap**:
  - Currently aggregates expiries into 5 short-term-skewed buckets (`ZERO_DTE`, `DAILY_1_2D`, `WEEKLY_3_10D`, `MONTHLY_11_45D`, `QUARTERLY_46D_PLUS`).
  - Does **not** yet produce the mandatory 5 macro multi-DTE term-structure buckets (`0–7 DTE`, `8–45 DTE`, `46–120 DTE`, `121–365 DTE`, `365+ DTE`) or normalized cross-asset Macro Positioning State `M_t`.
  - Does **not** yet support free BTC options (Deribit public API).

### 1.2 Free Market Data Registry & Acquisition (`src/services/`)
- **`src/services/freeMarketDataRegistry.ts`**: Verified `FREE_ONLY_MODE = true`, `ALLOW_PAID_APIS = false`, `ALLOW_PAID_FALLBACKS = false`, `ALLOW_TRIAL_SUBSCRIPTIONS = false`, `ALLOW_SYNTHETIC_MARKET_DATA = false`.
  - Already allowlists Swissquote (`XAU/USD`), Yahoo Finance Chart (`GC=F`, `MGC=F`, `GLD`, `QQQ`, `^NDX`, `NQ=F`, `DX-Y.NYB`, `^TNX`), Yahoo Finance Options (`GLD`, `QQQ`, `^NDX`), Binance, Coinbase, Kraken, Bybit, OKX, CFTC, FRED, CBOE.
  - **Identified Phase 4 gap**: Does not yet include `DERIBIT_PUBLIC_BTC_OPTIONS` (`https://www.deribit.com/api/v2/public/get_book_summary_by_currency`) for free, unauthenticated real-time BTC options chains.
- **`src/services/realDataWaterfall.ts`**: Verified intact for `GOLD` (`PAXG_SPOT_TOKEN` / `XAUUSD_SPOT` / `COMEX_GC_FUTURES`) and `BTC` (`BTC_SPOT_USD` / `CME_BTC_FUTURES`).
  - **Identified Phase 7 gap**: No primary candlestick waterfall route/provider for `US100` (`^NDX` cash index + `NQ=F` futures basis + `QQQ` tertiary proxy) wired into the primary chart endpoint.
- **`src/services/optionsMarketDataAcquisition.ts`**: Verified live free Yahoo Finance crumb/cookie options ingestion for `GLD`, `QQQ`, `^NDX`, and official CFTC COT (`088691` GC, `209742` NQ).
  - **Identified Phase 4 gaps**:
    1. Multi-expiry selection needs explicit coverage sampling across all 5 macro DTE horizons (`0–7`, `8–45`, `46–120`, `121–365`, `365+` DTE).
    2. Needs free BTC options chain acquisition from Deribit public REST API (`get_book_summary_by_currency?currency=BTC&kind=option`).

### 1.3 External Visual Capture & VOFI (`src/services/vofi/`, `src/contracts/vofiContracts.ts`, `public/js/externalVisualCaptureController.js`, `desktop/src/`)
- **Phase 1 (Remove YouTube-Centric System) — CONFIRMED ALREADY COMPLETE**:
  - `grep` across `src/`, `public/js/`, `desktop/src/`, `index.html`, and `server.ts` confirms **zero active YouTube embed, source-registration, or discovery remnants** (only the explicit attestation flag `youtubeIntelligenceRemoved: true`).
  - Platform-agnostic external capture works via Windows Electron `desktopCapturer`, Browser `getDisplayMedia`, Android `MediaProjection` bridge (`/android-bridge`), and authorized uploaded frames, connected to live `gemini-4-live` (`v1beta`, `User-Agent: 'aistudio-build'`), routed through the 6-stage observation pipeline into `PENDING_REVIEW` tagged `USER_PROVIDED_EXTERNAL_DATA`.
- **Identified Phase 2 gaps**:
  1. Needs explicit **visual quality & legibility grading** (`HIGH | MEDIUM | LOW | UNUSABLE`, `legibilityScore`, `qualityIssues`) with deterministic server-side **confidence down-weighting** on `LOW` quality and **numeric extraction refusal** on `UNUSABLE` frames.
  2. Needs richer structured numerical extraction for DeepCharts/Bookmap/0DTE gamma/heatmap/volume-profile overlays (`zeroGammaLevel`, `callWallLevel`, `putWallLevel`, `gammaLevels0Dte`, `pocPrice`, `vahPrice`, `valPrice`, `heatmapLiquidityLevels`, `cvdOrDeltaText`).
  3. Needs explicit **cross-market instrument & basis detection** (`SPOT` vs `FUTURES` vs `ETF_PROXY` vs `INDEX` vs `PERPETUAL`) calculating the real spread (`basisSpread`, `basisPct`) against the selected GDF chart asset (`XAUUSD`, `US100`, `BTC`) and returning explicitly labelled basis-adjusted levels so raw prices are never silently mixed.

### 1.4 Server, Contracts & Frontend (`server.ts`, `index.html`, `public/js/`)
- **`server.ts`**: Serves `/api/gold-forecast`, `/api/btc-forecast`, `/api/forecast`, `/api/options-intelligence/*`, `/api/glrc/*`, `/api/vofi/*`, and CSRF-protected operator mutation auth (`/api/auth/operator-session`).
- **`index.html`**:
  - Tier 1 Asset Ribbon currently exposes only 2 buttons (`GOLD`, `BTC/USD`). Missing **`US100`**.
  - Main 2D canvas chart renders candles, equilibrium anchor, liquidity zones, and ensemble plumes — no **Opening Range Breakout (ORB)** lines yet.
  - No dedicated **Hierarchical Micro–Macro + 5-Bucket Multi-DTE + ORB + Cross-Asset Comparison** panel yet.

---

## 2. Missing Components to Implement (Incremental Plan)

1. **Phase 2 (High-Accuracy Visual Capture + Cross-Market Basis)**:
   - Upgrade `src/contracts/vofiContracts.ts`, `src/services/vofi/geminiLiveVisualBroker.ts`, `src/services/vofi/visualObservationPipeline.ts`, `src/services/vofi/vofiOrchestratorService.ts`, and `public/js/externalVisualCaptureController.js`.
2. **Phase 4 (Multi-Asset Free Data & 5-Bucket Multi-DTE Macro Layer)**:
   - Register `DERIBIT_PUBLIC_BTC_OPTIONS` in `src/services/freeMarketDataRegistry.ts`.
   - Create `src/services/multiAssetMarketService.ts` (unified free candles + explicit spot-vs-futures basis for `XAUUSD`, `US100`, `BTC`).
   - Add Deribit free BTC options acquisition & 5-bucket horizon expiry sampling in `src/services/optionsMarketDataAcquisition.ts`.
   - Create `src/contracts/hierarchicalArchitectureContracts.ts` (7-layer isolated data contracts).
   - Create `src/engine/macroMultiDteEngine.ts` (local BS/Black-76 Greeks including Delta/Gamma/Theta/Vega/Charm/Vanna, 5-bucket term structure `0–7`, `8–45`, `46–120`, `121–365`, `365+` DTE, Macro Positioning State `M_t` per asset).
3. **Phase 6 (Asset-Specific Opening Range Breakout Engine)**:
   - Create `src/engine/openingRangeBreakoutEngine.ts` with DST-aware `America/New_York` conversion:
     - `XAUUSD`: `08:20 ET` COMEX/NY gold open (15m primary, 30m optional).
     - `US100`: `09:30 ET` NY cash equity open (15m primary, 30m optional).
     - `BTC`: `09:30 ET` NY institutional-flow conventional open (explicitly labelled conventional, not an exchange open; 15m/30m) + optional `00:00 UTC` daily reset alternative.
   - Current trading day / selected date ONLY, with visual line spec (solid green upper, solid red lower, dotted yellow midpoint) and mathematical microstructure features.
4. **Phases 3, 5, 7, 8 (Hierarchical Conditioning Engine, Backend Routes & Multi-Asset UI)**:
   - Create `src/engine/hierarchicalMultiScaleEngine.ts` implementing `X_t = g(micro + approvedVisual + ORB | M_t)` with full traceability (`rawMicro -> macroConditioning -> adjustedMicro`), noise/shrinkage modulation, timeframe dominance switching, and continuous divergence diagnostics.
   - Expose `/api/us100-forecast`, `/api/hierarchical/snapshot`, `/api/hierarchical/multi-asset-comparison`, `/api/macro-multi-dte`, and `/api/orb/snapshot` in `server.ts`.
   - Update `index.html` with 3-asset selector (`XAUUSD · US100 · BTC`), current-day-only ORB chart lines, and new backend-driven `/public/js/hierarchicalMultiAssetPanel.js` (zero client-side financial recalculation).
5. **Phases 9 & 10 (Live Proof Suite & Documentation)**:
   - Write `/docs/GDF_HIERARCHICAL_ARCHITECTURE.md` and run live verification suite `/scripts/check-hierarchical-multi-asset-orb.ts` plus existing regression checks and Electron desktop build.

---

*Phase 0 Inspection Complete. Proceeding to Phase 2 implementation.*
