# GDF (Gold Dynamic Flow) — Stage-by-Stage Change Report & Architecture Upgrade

**Release Version**: `2026.12.25-v89.0-GlrcLiquidityWorkstationAndFreeDataCore`  
**Execution Policy**: Incremental, Evidence-Based, Reversible Upgrade — Zero Paid APIs, Zero Synthetic Market Data, Strict `OBSERVED | PROXY | ESTIMATED` Epistemic Separation.

---

## 1. Updated System Architecture Diagram

```mermaid
flowchart TB
    subgraph FREE["Stage 3 — Approved Free-Only Market Data Layer (FREE_ONLY_MODE=true)"]
        YF["Yahoo Finance Public Chart\nGC=F, NQ=F, QQQ (DELAYED_15M · OBSERVED)"]
        SQ["Swissquote Public BBO\nXAU/USD L1 Quote (REAL_TIME_PUBLIC · OBSERVED)"]
        BN["Binance Vision & Kraken Public REST\nPAXGUSDT / PAXGUSD Depth20 (PROXY · NOT CME L2)"]
        MAC["FRED / CFTC COT / CBOE Public Stats\nMacro & Options Chains (FREE)"]
        REG["freeMarketDataRegistry.ts\nStrict Allowlist · Quota · Circuit Breaker · HALTED_DEGRADED"]
        YF --> REG
        SQ --> REG
        BN --> REG
        MAC --> REG
    end

    subgraph CONTRACT["Stage 5 — 6-Layer Common Data Contract (glrcContracts.ts)"]
        L1["1. RawObservation\n(provider, endpoint, delayClass, license)"]
        L2["2. NormalisedMarketData\n(TaggedQuantity: OBSERVED / PROXY / ESTIMATED)"]
        L3["3. DerivedMathematicalVariable\n(OFI, Kyle Lambda, Microprice, Absorption, Iceberg LB, Withdrawal)"]
        L4["4. LatentStateEstimate\n(Latent Inventory Kalman, Liquidity Regime, 6D Scientific Latent State)"]
        L5["5. AnalyticalInterpretation\n(Bilingual EN/FA, Walk-Forward RMSE vs Baselines, Limitations)"]
        L6["6. VisualisationPayload\n(6 Workstation Zones + Pre-Computed Historical Playback Frames)"]
        L1 --> L2 --> L3 --> L4 --> L5 --> L6
    end

    subgraph ENGINES["Stage 4 & Preserved Core Engines"]
        GLRC["GLRC Core (src/engine/glrc/)\n10 Mechanisms · is_observed=false\nFeature Flag: ENABLE_GLRC_CORE"]
        SCI["GDF 6D Scientific Core (scientificCore.ts)\nAUDIT-06 Fixed · Residual Oracle · Walk-Forward"]
        OPT["Dual Gamma & Options Intelligence\n(Preserved Unchanged)"]
        VOFI["VOFI YouTube & Gemini Live Observatory\n(Preserved Unchanged)"]
        REG --> L1
        L2 --> GLRC
        GLRC --> L3
        GLRC --> L4
        SCI --> L4
        OPT --> L6
        VOFI --> L6
    end

    subgraph API["Read-Only Backend Contracts (server.ts)"]
        EP1["GET /api/glrc/snapshot?asset=GOLD|NASDAQ"]
        EP2["GET /api/workstation/contract?asset=GOLD|NASDAQ"]
        L6 --> EP1
        L6 --> EP2
    end

    subgraph UI["Stage 6 — Analytical Workstation V2 (index.html + public/js/gdfWorkstation.js)"]
        WS["6 Coordinated Zones · Drag-and-Drop Reorder · Layer Toggles\nHistorical Scrubber · Optional 3D Theatre · EN/FA Bilingual\nFeature Flag: ENABLE_WORKSTATION_V2_UI · Zero Client Recalculation"]
        EP2 --> WS
    end
```

---

## 2. Stage-by-Stage Change Summary

### Stage 1 — Repository Re-Inspection & Forensic Verification
- Created `/VERIFICATION_OF_FORENSIC_FINDINGS.md` prior to any code modification.
- Inventoried all source modules, contracts, and executed all 27 baseline `scripts/check-*.ts` scripts.
- Confirmed zero remaining synthetic candle/price/news generators (`SYN-01..07`, `NEWS-01..02` permanently eliminated).
- Identified 4 concrete P0/P1 defects (`AUDIT-06` zero-drift equilibrium leak, Client Release Manifest version mismatch `v80.0` vs `v88.0`, `check-full-system-audit.ts` blocked mock URLs, and missing `desktop/node_modules`).

### Stage 2 — Confirmed P0/P1 Bug Fixes
- **`src/engine/scientificCore.ts`** *(P0 Math Fix)*: Fixed `AUDIT-06` zero-drift equilibrium fixed-point leak (`-$62.28` spurious drift -> `$0.0000` exact deviation) by respecting explicit zero-force or `MACRO_FEED_UNAVAILABLE` `liveMacro` inputs instead of silently overriding them with stale historical fixture observations.
- **`src/config/clientReleaseManifest.ts`, `sw.js`, `public/sw.js`, `index.html`** *(P1 Release Integrity)*: Synchronized all client, service worker, meta, and UI release version anchors to `2026.12.25-v89.0-GlrcLiquidityWorkstationAndFreeDataCore`, restoring `check-client-update-engine.ts` from 5/15 to **15/15 PASS**.
- **`scripts/check-full-system-audit.ts`** *(P1 Audit Harness)*: Updated mocked `globalThis.fetch` test URLs (Tests 02–04) to allowlisted free host URLs while keeping production `FREE_ONLY_MODE` 100% locked; restored **20/20 PASS**.
- **`desktop/`** *(P1 Build Integrity)*: Installed `desktop` TypeScript/Electron type definitions (`ELECTRON_SKIP_BINARY_DOWNLOAD=1`), restoring `check-windows-desktop-electron.ts` from 7/8 to **8/8 PASS**.
- **`index.html`** *(P1 Epistemic Labeling)*: Updated `#btnEnsemble` from `"Confidence (68%·95%)"` to `"Calibrated Intervals (P25-75 · P5-95)"` and enforced explicit `OBSERVED | PROXY | ESTIMATED` badges across all workstation outputs.

### Stage 3 — Approved Free Data Sources Integration
- **`src/services/freeMarketDataRegistry.ts`**: Documented Kraken public L2 depth endpoint (`/0/public/Depth`) under `KRAKEN_PUBLIC_API` with explicit non-CME disclosure.
- **`src/services/freeLiquidityDataFeed.ts`**: Implemented approved free-only multi-asset loader for `GOLD` (`GC=F` Yahoo delayed 15m, Swissquote `XAU/USD` BBO, Binance Vision `PAXGUSDT` depth20 `PROXY`, Kraken `PAXGUSD` depth20 `PROXY`, plus local historical recorded L2 JSONL replay) and `NASDAQ` (`NQ=F` / `QQQ` Yahoo delayed 15m in `OHLCV_PROXY` mode), strictly routed through `authorizedFreeFetch` with zero paid or synthetic fallbacks.

### Stage 4 — GLRC (Gold & Nasdaq Liquidity Reconstruction Core)
- **`src/engine/glrc/glrcMechanisms.ts`**: Implemented all 10 pure, deterministic, independently testable mechanisms (`M01_OFI`, `M02_LIQUIDITY_DENSITY`, `M03_LARGE_ORDER`, `M04_ABSORPTION`, `M05_ICEBERG_LOWER_BOUND`, `M06_LIQUIDITY_WITHDRAWAL`, `M07_LATENT_INVENTORY`, `M08_INVERSE_IMPACT_LAMBDA`, `M09_DYNAMIC_MICROPRICE`, `M10_LIQUIDITY_REGIME`). Every mechanism enforces `is_observed: false`, `provenanceTag: 'PROXY' | 'ESTIMATED'`, explicit assumptions, uncertainty bounds, and validation hooks.
- **`src/engine/glrc/glrcOrchestrator.ts`**: Added orchestrator, strictly causal walk-forward residual benchmark vs Naive Random Walk & EMA-5 baselines, `HALTED_DEGRADED` fail-closed handling, and read-only additive coupling telemetry gated by `ENABLE_GLRC_CORE`.

### Stage 5 — Authoritative 6-Layer Common Data Contract
- **`src/contracts/glrcContracts.ts`** (re-exported via **`src/contracts/quantContracts.ts`**): Formalized `RawObservation -> NormalisedMarketData -> DerivedMathematicalVariable -> LatentStateEstimate -> AnalyticalInterpretation -> VisualisationPayload` with `TaggedQuantity<T>` provenance envelopes and `frontendRecalculationForbidden: true`.
- **`server.ts`**: Mounted read-only `GET /api/glrc/snapshot` and `GET /api/workstation/contract` with strict input allowlisting (`GOLD | NASDAQ`, `5m | 15m | 1h | 4h | 1d`).

### Stage 6 & Stage 7 — Analytical Workstation UI & Reversible Feature Flags
- **`src/config/featureFlags.ts`**: Added reversible feature flags `ENABLE_GLRC_CORE` and `ENABLE_WORKSTATION_V2_UI` (both default `true`, toggleable via `GDF_ENABLE_GLRC_CORE=0` / `GDF_ENABLE_WORKSTATION_V2_UI=0`).
- **`src/config/financialDictionary.ts`**: Added `GLRC_LIQUIDITY_RECONSTRUCTION_CORE` with strict EN/FA parity and Persian typography hygiene.
- **`public/js/gdfWorkstation.js`** & **`index.html`**: Added the 6-zone Analytical Workstation V2 UI consuming ONLY `/api/workstation/contract`, with independent layer toggles, calibrated ±95% uncertainty display, `OBSERVED | PROXY | ESTIMATED` provenance tags & tooltips, drag-and-drop panel reordering (`localStorage` persisted + Reset Layout), causal historical playback scrubber, synchronized optional 3D Market Theatre toggle, and full EN/FA bilingual support.

---

## 3. Verification Scorecard (Before vs After)

| Verification Suite | Baseline (Stage 1) | Post-Upgrade (Stage 8) | Notes |
| :--- | :---: | :---: | :--- |
| `check-glrc-and-workstation.ts` *(New)* | N/A | **PASS (16/16)** | All 10 GLRC mechanisms, stress tests, live APIs, UI audit |
| `check-independent-mathematical-audit.ts` | FAIL (17/18) | **PASS (18/18)** | `AUDIT-06` fixed: `|diff| = $0.0000` |
| `check-client-update-engine.ts` | FAIL (5/15) | **PASS (15/15)** | v89.0 manifest + SW SHA-256 verified |
| `check-full-system-audit.ts` | FAIL (1/20) | **PASS (20/20)** | `FREE_ONLY_MODE` locked + HTTP/HTML/timeout guards pass |
| `check-windows-desktop-electron.ts` | FAIL (7/8) | **PASS (8/8)** | Electron TS build & `prepare-frontend` zero-secret bundle pass |
| `check-free-only-migration.ts` | PASS (18/18) | **PASS (18/18)** | Zero paid/trial/unknown providers |
| `check-bilingual-terminology.ts` | PASS (6/6) | **PASS (6/6)** | EN/FA parity & Persian typography hygiene |
| `check-scientific-core.ts` | PASS (8/8) | **PASS (8/8)** | 6D latent core, Residual Oracle, write-back parity |
| `check-options-market-intelligence.ts` | PASS (22/22) | **PASS (22/22)** | Free options & gamma structure preserved |
| `check-critical-repair-and-dual-gamma.ts` | PASS (7/7) | **PASS (7/7)** | Dual Gamma preserved |
| `check-vofi-youtube-intelligence.ts` | PASS (10/10) | **PASS (10/10)** | VOFI Observatory preserved |
| `check-desktop-youtube-auth-and-capture.ts` | PASS (10/10) | **PASS (10/10)** | Desktop auth & capture preserved |
| `check-desktop-live-screen-intelligence.ts` | PASS (6/6) | **PASS (6/6)** | Gemini Live screen intelligence preserved |
| `check-gemini-live-vofi.ts` | PASS (6/6) | **PASS (6/6)** | VOFI Gemini Live preserved |
| `check-awareness-core-upgrade.ts` | PASS (7/7) | **PASS (7/7)** | Awareness core preserved |
| `check-eight-step-scientific-cycle.ts` | PASS (18/18) | **PASS (18/18)** | 8-step scientific cycle preserved |
| `check-parallel-universe-core.ts` | PASS (12/12) | **PASS (12/12)** | Parallel Universe core preserved |
| `check-macro-event-and-political-awareness.ts` | PASS | **PASS** | Macro calendar & political awareness preserved |
| `check-phase0/3/4/5/6` + `tradingview` + `mmi` | ALL PASS | **ALL PASS** | Zero regressions across phase gates |
| `compile_applet` (`tsc`) & `lint_applet` (`tsc --noEmit`) | — | **PASS (0 errors)** | Clean compilation and type safety |
