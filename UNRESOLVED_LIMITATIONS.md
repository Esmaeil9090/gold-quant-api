# GDF (Gold Dynamic Flow) — Unresolved Limitations & Epistemic Boundaries

This document records every fundamental data, mathematical, and operational limitation that cannot be eliminated under a strict **Free-Only, Zero-Fabrication** architecture. Every item below is also surfaced directly inside the backend Common Data Contract (`interpretation.explicitLimitationsEn` / `Fa`) and rendered in the Analytical Workstation UI.

---

## 1. No Free Real-Time CME GC=F / NQ=F Level-2 or Level-3 Order Book
- **Limitation**: Neither CME COMEX Gold Futures (`GC=F`) nor CME E-mini Nasdaq-100 Futures (`NQ=F`) provide free real-time Level-2 (Market By Price) or Level-3 (Market By Order / MBO) order-book feeds.
- **Current Honest Behaviour**:
  - **Gold (`GOLD`)**: GLRC ingests live public crypto-gold spot depth (`PAXG/USDT` on Binance Vision and `PAXG/USD` on Kraken) explicitly tagged **`PROXY`** (`isCmeExchangeL2: false`, `is_observed: false`), paired with delayed free Yahoo Finance `GC=F` bars (`DELAYED_15M`, `OBSERVED`) and Swissquote public `XAU/USD` Level-1 BBO (`REAL_TIME_PUBLIC`, `OBSERVED`).
  - **Nasdaq (`NASDAQ`)**: GLRC operates on delayed free Yahoo Finance `NQ=F` / `QQQ` OHLCV bars (`DELAYED_15M`) in `OHLCV_PROXY` mode; all depth, OFI, absorption, and withdrawal outputs are explicitly tagged **`PROXY`** or **`ESTIMATED`** (`is_observed: false`).
  - **Future Paid-Feed Upgrade Path**: `OrderBookSnapshotInput` in `src/contracts/glrcContracts.ts` is schema-ready if an operator ever licenses an exchange L2/L3 feed, without altering GLRC mechanism interfaces.

## 2. Hidden / Iceberg Liquidity (`M05`) Is Strictly a Lower-Bound Estimate
- **Limitation**: True hidden reserve quantities (iceberg orders) cannot be measured from aggregated L2 snapshots or OHLCV bars because resting replenishment is indistinguishable from newly arriving independent limit orders at the same price, and unexecuted hidden reserve remains invisible.
- **Current Honest Behaviour**: `M05_ICEBERG_LOWER_BOUND` strictly enforces `isStrictLowerBoundOnly: true`, `is_observed: false`, and `uncertainty.upper95: null` (explicitly unbounded above).

## 3. Market-Maker Inventory Pressure (`M07`) Is a Latent State Estimate Only
- **Limitation**: Public market data never discloses proprietary dealer, market-maker, or clearing-member net inventory, nor off-exchange OTC/cross-asset hedges.
- **Current Honest Behaviour**: `M07_LATENT_INVENTORY` runs a causal 1D Kalman state recursion driven by signed order flow and return mean-reversion, explicitly marked `isConfirmedDealerPosition: false`, `provenanceTag: 'ESTIMATED'`, and `is_observed: false`.

## 4. Calibration & Confidence Bounds Are Strictly Bounded by Free/Delayed Data
- **Limitation**: Empirical 90% coverage and walk-forward RMSE deltas against Naive Random Walk / EMA-5 baselines are evaluated strictly on the available free/delayed bar series (typically 15m delayed or crypto-proxy bars). They do **not** guarantee out-of-sample live execution alpha, nor account for exchange latency, fees, or slippage under live CME market stress.
- **Current Honest Behaviour**: Every confidence percentage gauge was audited/replaced with empirical residual quantile intervals (`P25-P75 / P5-P95`) and causal walk-forward error benchmarks.

## 5. Live-Feed Sensitivity in `check-apdt1-dual-engine.ts` (H3 BTC Integration Sub-Check)
- **Observation**: During Stage 8 regression runs, `check-apdt1-dual-engine.ts` passed 5/6 hypotheses (`H1, H2, H4, H5, H6` PASS) and passed all unit checks for `H3`, while the live-candle integration comparison in `H3` (`postShockAbsErr $2.00 vs $0.50` on the live BTCUSDT bar fetched from Binance at test runtime) depended on the transient live BTC candle profile. No BTC engine files were modified in this upgrade, and test thresholds were intentionally not weakened.

## 6. Workspace Version Control Note
- The current container workspace is not initialized as a Git repository (`.git` absent). Reversibility is instead enforced via:
  1. Runtime feature flags (`GDF_ENABLE_GLRC_CORE=0`, `GDF_ENABLE_WORKSTATION_V2_UI=0`),
  2. Strictly additive module boundaries (`src/contracts/glrcContracts.ts`, `src/services/freeLiquidityDataFeed.ts`, `src/engine/glrc/*`, `public/js/gdfWorkstation.js`), and
  3. Complete change documentation in `/CHANGE_REPORT_GLRC_UPGRADE.md`.

---

## Frontend Contract Compliance Confirmation
- `public/js/gdfWorkstation.js` consumes **ONLY** the backend 6-layer Common Data Contract (`GET /api/workstation/contract`), with `provenanceBreakdown.frontendRecalculationForbidden: true`.
- Every metric, mechanism card, liquidity density bin, and workstation zone visibly distinguishes **`OBSERVED`** (emerald), **`PROXY`** (amber), **`ESTIMATED`** (sky-blue), and **`HALTED_DEGRADED`** (crimson).
