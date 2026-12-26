# GDF Phase 0 — Verification of Inspection (Tuning, PAXG L2 Spot Conversion & Bookmap/DeepCharts Redesign)

**Inspection Timestamp:** 2026-12-26  
**Policy Baseline:** `FREE_ONLY_MODE = true` · Zero Paid APIs · Zero Synthetic Market Data · Zero YouTube Remnants  

---

## 1. Existing Architecture Audit

| Subsystem | Inspected Files | Current State & Gaps Identified |
| :--- | :--- | :--- |
| **Free Market Data Registry** | `src/services/freeMarketDataRegistry.ts` | Authorizes `BINANCE_PUBLIC_VISION` (`data-api.binance.vision/api/v3/` — `klines`, `depth`, `trades`, `aggTrades`), `KRAKEN_PUBLIC_API` (`api.kraken.com/0/public/Depth`, `Trades`), `SWISSQUOTE_PUBLIC_FX_METALS` (`XAU/USD` real-time BBO), `YAHOO_FINANCE_PUBLIC_CHART` (`GC=F`, `^NDX`, `NQ=F`, `QQQ`, `GLD`), `DERIBIT_PUBLIC_BTC_OPTIONS`, `CFTC`, `FRED`. |
| **Free L2 Liquidity Adapter** | `src/services/freeLiquidityDataFeed.ts` | **Bug found:** Lines 139 & 300 pass mismatched provider IDs (`BINANCE_PUBLIC_MARKET_DATA` & `SWISSQUOTE_PUBLIC_FOREX_BBO` instead of `BINANCE_PUBLIC_VISION` & `SWISSQUOTE_PUBLIC_FX_METALS`). Lacks `aggTrades` ingestion, rolling heatmap matrix buffer, BTC L2 path, and PAXG→XAUUSD spot basis conversion. |
| **Gold Quorum & Spot Basis** | `src/services/freeGoldQuorumService.ts` | Live-verified Swissquote `XAU/USD` spot BBO and multi-venue `PAXG` quorum exist, but `/api/gold-forecast` and the main chart still plot raw `PAXGUSDT` prices instead of spot-referenced `XAUUSD` prices with transparent basis inspection. |
| **Multi-DTE Macro & Options** | `src/engine/macroMultiDteEngine.ts`, `src/engine/optionsMarketDynamicsEngine.ts` | Computes live local Black-Scholes / Black-76 Greeks across 5 DTE buckets for `XAUUSD` (GLD proxy), `US100` (QQQ/NDX proxy), and `BTC` (Deribit), plus Call Wall, Put Wall, Zero Gamma Flip, Max Pain, and strike gamma profiles. Currently only exposed inside tables/panels, NOT wired cleanly onto the main chart background layer. |
| **Hierarchical Engine & Cores** | `src/engine/hierarchicalMultiScaleEngine.ts`, `src/engine/quantEngine.ts`, `src/engine/openingRangeBreakoutEngine.ts`, `src/engine/glrc/` | All cores function properly and pass tests, but their outputs appear as parallel competing panels instead of feeding a single two-regime (**Macro Regime** conditioning **Microstructure Regime**) confidence & agreement score with clear plain-language reasoning. |
| **Main Analytical Chart** | `index.html` (`#windyCanvas`, `renderStaticChartLayer`, `renderFlowOverlay`) | Overloaded by default: wavy animated streamlines, glowing "Pulse Flash" sonar markers, waiting-money blobs, historical ±2σ envelopes, experimental drift, and parallel candidate dashed lines fight for visual attention. Lacks Bookmap-style time×price L2 heatmap, dominant aggressive trade bubbles, live OFI bar, and calm background gamma profile + walls. |
| **External Visual Capture** | `src/services/vofi/`, `public/js/externalVisualCaptureController.js` | YouTube system fully removed. Desktop window capture and Android upload/bridge work with legibility gating, `USER_PROVIDED_EXTERNAL_DATA` tag, and manual approval gate. Retained intact as a secondary microstructure input. |

---

## 2. Planned Incremental Execution (Zero Rewrites, Zero Core Deletions)

1. **Fix Registry IDs & Build Live PAXG L2 + Trade Tape + Spot Conversion Service (`src/services/bookmapMicrostructureService.ts`)**:
   - Ingest real free Binance Vision `PAXGUSDT` L2 depth (`limit=100`) + `aggTrades` (`limit=250`) with Kraken `PAXGUSD` fallback; ingest `BTCUSDT` L2 + `aggTrades` for BTC; provide honest OHLCV-proxy volume-at-price profile for `US100` (disclosing absence of free CME L2).
   - Continuously anchor `PAXG` → `XAUUSD` spot reference via `basis = XAUUSD_spot_mid - PAXG_mid` (Swissquote real-time public `XAU/USD` BBO vs Binance/Kraken `PAXG` mid), converting L2 heatmap levels, walls, trade bubbles, and spot-referenced candle display cleanly while exposing full basis telemetry (`rawPaxgPrice`, `spotXauUsdPrice`, `basisUsd`, `basisBps`, `proxyDisclosure`).
2. **Retune Hierarchical Engine into Unified Two-Regime + Single Confidence/Agreement Model**:
   - Subdivide all supporting engines (Multi-DTE Macro, L2 Book + Tape, Latent State / Kalman Residual, ORB Behaviour, Approved Visual Capture) into structured **Agreement / Disagreement Detectors** that feed one unified `confidenceAgreementScore` (0–100%), explicit conflict banner when Macro vs Micro diverge, horizon-aware spot projection range, and crisp plain-language reasons.
   - Export chart-ready `GammaStructureOverlay` (strike gamma profile histogram, Zero Gamma, Call Wall, Put Wall, Max Pain — all mapped cleanly to chart spot scale) directly from `macroMultiDteEngine.ts`.
3. **Redesign Main Chart (`#windyCanvas`) with Bookmap / DeepCharts Visual Hierarchy**:
   - **Background (calm, low opacity)**: Gamma exposure histogram, Zero Gamma, Call Wall, Put Wall, Max Pain, key multi-DTE levels.
   - **Middle (core visual)**: Bookmap-style horizontal time×price L2 Liquidity Heatmap (indigo → blue → cyan → amber → gold) with visible liquidity walls and wall additions/pulls + right-edge live DOM bar profile.
   - **Foreground (dominant & legible)**: Crisp spot-referenced candlesticks (or line), visually dominant aggressive trade bubbles (size = volume, green = buy aggression, red = sell aggression), live Order-Flow Imbalance (OFI) gauge, clean horizon projection corridor, and subtle current-day ORB lines (solid green upper, solid red lower, dotted yellow mid).
   - Disable noisy legacy visual overlays (`streamlines`, `experimentalDrift`, `parallelCandidate`) by default while keeping layer toggles working cleanly.
4. **Streamline Executive Summary Cockpit Above Main Chart**:
   - Present the 5 priority user outputs cleanly without intermediate clutter: (1) Horizon-Aware Projection Range, (2) Macro Regime Summary, (3) Microstructure State (L2 + Order Flow + PAXG→Spot proxy disclosure), (4) Confidence / Agreement Score & Conflict Alert, (5) Plain-Language Reasons + optional Basis Inspector popover.
5. **Verify Live Behavior & Regressions**:
   - Prove live PAXG L2 ingestion, PAXG→XAUUSD spot conversion, Bookmap chart payload contract, unified micro/macro confidence convergence & conflict detection, Electron desktop build, and all existing regression suites.
