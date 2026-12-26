# GDF — Hierarchical Microstructure + Macro Mathematical Architecture

**Schema Version**: `GDF-HIERARCHICAL-3.0`  
**Supported Primary Assets**: `XAUUSD` · `US100` · `BTC`  
**Data Policy**: `FREE_ONLY_MODE = true` (zero paid APIs, zero fabricated/synthetic market observations).

---

## 1. Seven Strictly Isolated Data Contract Layers (`src/contracts/hierarchicalArchitectureContracts.ts`)

The frontend **never recalculates** financial values, Greeks, basis spreads, ORB levels, or conditioning deltas (`frontendRecalculationForbidden: true`). Every metric flows from seven strictly separated backend layers:

1. **Layer 1 — Raw Free Market Observations (`src/services/multiAssetMarketService.ts`)**
   - `XAUUSD`: Free public spot/token waterfall (`PAXG_SPOT_TOKEN` / `XAUUSD_SPOT`) + separate `COMEX_GC_FUTURES` (`GC=F`) benchmark for explicit basis `GC=F - Spot`.
   - `US100`: Free delayed Yahoo Finance `^NDX` (`US100_CASH_INDEX`, `DELAYED_15M`) + separate `CME_NQ_FUTURES` (`NQ=F`) benchmark for explicit basis `NQ=F - ^NDX` (`QQQ_ETF_PROXY` tertiary fallback, strictly tagged).
   - `BTC`: Free public `BTC_SPOT_USD` waterfall + separate `CME_BTC_FUTURES` / public perp benchmark for explicit basis.
   - **Zero silent mixing**: futures prices are never merged into spot/index candle series.

2. **Layer 2 — Locally Computed Greeks (`src/engine/optionsGammaIntelligenceEngine.ts` + `src/engine/macroMultiDteEngine.ts`)**
   - Uses audited generalized Black-Scholes (`GLD`, `QQQ`, `^NDX`) and Black-76 (`DERIBIT_BTC_EUROPEAN_OPTIONS`) analytical formulas (`modelVersion: 'GDF-BS-B76-EXTENDED-3.0'`).
   - Locally computes: **Delta, Gamma, Theta, Vega, Charm, Vanna, Color, Speed**.
   - Free options data sources:
     - `XAUUSD`: Free delayed Yahoo `GLD` options chain spanning all 5 DTE horizons + Official CFTC Disaggregated COT (`088691`).
     - `US100`: Free delayed Yahoo `QQQ` / `^NDX` options chain spanning all 5 DTE horizons + Official CFTC TFF COT (`209742`).
     - `BTC`: Free real-time public Deribit BTC European options (`https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option`, registered in `freeMarketDataRegistry.ts`).
   - Explicit dealer-sign assumption recorded on every snapshot: `DEALER_LONG_CALLS_SHORT_PUTS_CONVENTION (+Call GEX / -Put GEX)`.

3. **Layer 3 — 5-Bucket Multi-DTE Term Structure & Macro Positioning State `M_t`**
   - Five stable term-structure buckets per asset:
     1. `0_7_DTE` (0–7 DTE Tactical / Weekly)
     2. `8_45_DTE` (8–45 DTE Monthly Core)
     3. `46_120_DTE` (46–120 DTE Quarterly Cycle)
     4. `121_365_DTE` (121–365 DTE Institutional Long-Dated)
     5. `365_PLUS_DTE` (365+ DTE LEAPS Structural)
   - Per-bucket quantities: Net GEX (1% move), Gross GEX, Net DEX, Net Charm/Day, Net Vanna/1 Vol Pt, Call/Put Volume & OI Ratios, Volume- & OI-Weighted IV, and Approximate Zero-Gamma Flip (with explicit `INSUFFICIENT_STRIKES` diagnostic when fewer than 6 strikes exist).
   - Macro Positioning State `M_t = f(multi-DTE Greeks term structure, real/nominal yields, DXY, breakeven inflation, CFTC COT)`:
     - Outputs normalized `macroBiasScore` in `[-1, +1]`, `gammaStabilizationRegime` (`POSITIVE_GAMMA_DAMPING | NEGATIVE_GAMMA_AMPLIFYING | NEUTRAL_OR_UNAVAILABLE`), and deterministic state-space controls (`processNoiseMultiplier`, `observationNoiseMultiplier`, `shrinkageFactor`, `shortTermConfidenceCap`).

4. **Layer 4 — Raw Internal Microstructure State**
   - Preserves existing unmodified `quantEngine.ts`, `scientificCore.ts`, and `orderFlowIntelligence.ts` (volume-clock, 6D state-space filter, GARCH volatility, directional pressure, OHLCV-proxy OFI, absorption, liquidity).

5. **Layer 5 — External Visual Observation Layer (`USER_PROVIDED_EXTERNAL_DATA`)**
   - Platform-agnostic external capture (Windows Electron `desktopCapturer`, Browser `getDisplayMedia`, Native Android `MediaProjection`, uploaded frames) backed by live `gemini-4-live` (`v1beta`).
   - Deterministic Phase 2 **Visual Legibility & Quality Gate** (`evaluateVisualLegibilityAndGate`):
     - `UNUSABLE` or `legibilityScore < 0.25`: refuses numeric extraction (strips unverified prices/levels), caps confidence `<= 0.15`, emits `LOW_VISUAL_QUALITY` diagnostic.
     - `LOW` or `legibilityScore < 0.55`: aggressively down-weights confidence (`<= legibilityScore * 0.65`).
   - Explicit **Cross-Market Basis Mapping** (`computeCrossMarketBasisMapping`): detects `SPOT` vs `FUTURES` vs `ETF_PROXY` vs `INDEX` vs `PERPETUAL`, calculates real spread vs selected chart asset (`XAUUSD`, `US100`, `BTC`), and maps levels explicitly without silently overwriting raw observations.
   - **Mandatory Manual Approval Gate**: Only manually approved gateway records can enter Layer 5; `PENDING_REVIEW` and `REJECTED` observations are strictly excluded.

6. **Layer 6 — Asset-Specific Opening Range Breakout (ORB) (`src/engine/openingRangeBreakoutEngine.ts`)**
   - Exact DST-aware `America/New_York` conversion (`Intl.DateTimeFormat`).
   - Asset-specific session anchors (current trading day / selected date ONLY):
     - `XAUUSD`: **08:20 ET** COMEX/NY Gold Open (`15m` primary, `30m` optional).
     - `US100`: **09:30 ET** NY Cash Equity Open (`15m` primary, `30m` optional).
     - `BTC`: **09:30 ET** NY Institutional-Flow Conventional Open (`15m`/`30m`, explicitly labelled `CONVENTIONAL — NOT A TRUE EXCHANGE SESSION OPEN`) + optional `00:00 UTC` daily reset alternative.
   - Visual horizontal line contract:
     - Upper ORB: Solid Green (`#10b981`)
     - Lower ORB: Solid Red (`#ef4444`)
     - Midpoint ORB: Dotted Yellow (`#f5d76e`)
   - Mathematical features: `priceRelativeToOrb`, `breakoutState` (`NONE | BULLISH_BREAKOUT | BEARISH_BREAKOUT | FAILED_BULLISH_BREAKOUT | FAILED_BEARISH_BREAKOUT`), distance-to-ORB in ATR, `breakoutConfirmationScore`, `orbMicroDriftBias`.

7. **Layer 7 — Hierarchical Conditioning Output (`src/engine/hierarchicalMultiScaleEngine.ts`)**
   - Equation: `X_t = g(internal microstructure + approved visual + ORB | M_t)`.
   - Timeframe dominance:
     - Low timeframes (`1m`, `5m`, `15m`, `30m`, `1h`): `MICROSTRUCTURE_DOMINANT_HORIZON_ADJUSTED` (base micro weight 68%, macro 32%).
     - High timeframes (`4h`, `1d`, `1w`): `MACRO_MULTI_DTE_DOMINANT` (base macro weight 72%, micro 28%).
   - Conditioning mechanics:
     - Modulates Kalman process noise `Q_adj` (dampened `0.82x` in positive gamma, amplified `1.32x` in negative gamma and further `+18%` under structural divergence), observation noise `R_adj`, and shrinkage toward `M_t`.
     - Down-weights conflicting short-term OFI, ORB breakout conviction, and approved visual 0DTE signals when opposing `M_t`.
   - Emits a full **Traceability Ledger** (`rawMicroValue -> macroConditioningDelta -> adjustedValue`) and continuous **Divergence Diagnostics** (`ALIGNED | MILD_TENSION | STRUCTURAL_DIVERGENCE | MACRO_UNAVAILABLE`).

---

## 2. Backend HTTP Endpoints
- `GET /api/gold-forecast`, `GET /api/us100-forecast`, `GET /api/btc-forecast`
- `GET /api/hierarchical/snapshot?asset=XAUUSD|US100|BTC&timeframe=...&orbMinutes=15|30&btcOrbAnchor=...`
- `GET /api/hierarchical/multi-asset-comparison?timeframe=...`
- `GET /api/macro-multi-dte?asset=XAUUSD|US100|BTC`
- `GET /api/orb/snapshot?asset=XAUUSD|US100|BTC&timeframe=...&orbMinutes=15|30&btcOrbAnchor=...`
