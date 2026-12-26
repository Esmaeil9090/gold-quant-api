/**
 * @file src/services/freeMarketDataRegistry.ts
 * @description Centralized GDF Free-Only Market Data Policy & Provider Registry.
 *
 * Enforces server-side:
 *   FREE_ONLY_MODE = true
 *   ALLOW_PAID_APIS = false
 *   ALLOW_PAID_FALLBACKS = false
 *   ALLOW_TRIAL_SUBSCRIPTIONS = false
 *   ALLOW_UNVERIFIED_PROVIDERS = false
 *   ALLOW_SYNTHETIC_MARKET_DATA = false
 *
 * Provides:
 *   - Complete audited provider & endpoint allowlist across Stocks, Forex, Crypto,
 *     Gold/Commodities, Futures, Options, Gamma, Bonds, Macroeconomics, and News.
 *   - Strict blocking of PAID, TRIAL-ONLY, and UNKNOWN providers & fallbacks.
 *   - Per-provider quota tracking (minute & daily budgets), shared caching,
 *     in-flight request deduplication, exponential-backoff retries, circuit breakers,
 *     WebSocket lifecycle tracking, and truthful DATA_UNAVAILABLE failover.
 */

export const FREE_ONLY_DATA_POLICY = Object.freeze({
  FREE_ONLY_MODE: true,
  ALLOW_PAID_APIS: false,
  ALLOW_PAID_FALLBACKS: false,
  ALLOW_TRIAL_SUBSCRIPTIONS: false,
  ALLOW_UNVERIFIED_PROVIDERS: false,
  ALLOW_SYNTHETIC_MARKET_DATA: false,
} as const);

export type ProviderAccessClassification =
  | 'FREE'
  | 'FREE-TIER'
  | 'DELAYED-FREE'
  | 'HISTORICAL-FREE'
  | 'TRIAL-ONLY'
  | 'PAID'
  | 'UNKNOWN';

export type ProviderMarketCategory =
  | 'STOCKS'
  | 'FOREX'
  | 'CRYPTO'
  | 'GOLD_COMMODITIES'
  | 'FUTURES'
  | 'OPTIONS'
  | 'GAMMA'
  | 'BONDS'
  | 'MACROECONOMICS'
  | 'NEWS';

export type ProviderAuthorizationStatus =
  | 'AUTHORIZED_ACTIVE'
  | 'AUTHORIZED_KEY_REQUIRED_INACTIVE'
  | 'BLOCKED_PAID'
  | 'BLOCKED_TRIAL'
  | 'BLOCKED_UNKNOWN';

export type ProviderDelayClass =
  | 'REAL_TIME_PUBLIC'
  | 'DELAYED_15M'
  | 'EOD_DAILY'
  | 'WEEKLY_OFFICIAL'
  | 'HISTORICAL_ONLY'
  | 'UNAVAILABLE';

export type ProviderConnectionHealth =
  | 'HEALTHY'
  | 'DEGRADED'
  | 'CIRCUIT_OPEN'
  | 'QUOTA_EXHAUSTED'
  | 'DISABLED_POLICY'
  | 'INACTIVE_NO_KEY'
  | 'UNPROBED';

export interface FreeMarketProviderDefinition {
  providerId: string;
  providerName: string;
  categories: ProviderMarketCategory[];
  classification: ProviderAccessClassification;
  authorizationStatus: ProviderAuthorizationStatus;
  allowedHosts: string[];
  allowedPathPrefixes: string[];
  exactEndpoints: string[];
  authRequirement: string;
  requiredEnvKey?: string;
  freeQuota: {
    requestsPerMinute: number;
    requestsPerDay: number;
    description: string;
  };
  dataCoverage: string;
  updateFrequency: string;
  historicalAvailability: string;
  rateLimitBehavior: string;
  delayClass: ProviderDelayClass;
  delayDisclosure: string;
  usageRestrictions: string;
  attributionRequired: string;
  permitsGdfUse: boolean;
  auditDispositionNote: string;
}

export interface ProviderRuntimeHealthState {
  providerId: string;
  requestsUsedMinute: number;
  requestsUsedDay: number;
  minuteWindowStartMs: number;
  dayWindowKey: string;
  cacheHits: number;
  deduplicatedRequests: number;
  paidOrPolicyBlockedCount: number;
  consecutiveFailures: number;
  circuitBreakerOpenUntilMs: number | null;
  lastAttemptAtIso: string | null;
  lastSuccessAtIso: string | null;
  lastHttpStatus: number | null;
  lastLatencyMs: number | null;
  lastErrorReason: string | null;
  connectionHealth: ProviderConnectionHealth;
  dataQualityScore: number;
}

export interface WebSocketFeedRecord {
  feedId: string;
  providerId: string;
  url: string;
  instrumentIdentity: string;
  classification: ProviderAccessClassification;
  status: 'REGISTERED' | 'CONNECTED' | 'DISCONNECTED' | 'BLOCKED_POLICY';
  lastHeartbeatIso: string | null;
  messagesReceived: number;
}

export interface FreeFetchProvenance {
  providerId: string;
  providerName: string;
  classification: ProviderAccessClassification;
  delayClass: ProviderDelayClass;
  delayDisclosure: string;
  endpointUrl: string;
  fetchedAtIso: string;
  httpStatus: number | null;
  latencyMs: number;
  fromCache: boolean;
  deduplicated: boolean;
}

export class FreeOnlyPolicyViolationError extends Error {
  public readonly code:
    | 'BLOCKED_PAID_API'
    | 'BLOCKED_PAID_FALLBACK'
    | 'BLOCKED_TRIAL_PROVIDER'
    | 'BLOCKED_UNKNOWN_PROVIDER'
    | 'BLOCKED_UNALLOWLISTED_URL'
    | 'PROVIDER_KEY_NOT_CONFIGURED'
    | 'FREE_QUOTA_EXHAUSTED'
    | 'CIRCUIT_BREAKER_OPEN';
  public readonly providerId: string;
  public readonly classification: ProviderAccessClassification;

  constructor(
    code: FreeOnlyPolicyViolationError['code'],
    providerId: string,
    classification: ProviderAccessClassification,
    message: string
  ) {
    super(message);
    this.name = 'FreeOnlyPolicyViolationError';
    this.code = code;
    this.providerId = providerId;
    this.classification = classification;
  }
}

// ============================================================================
// Centralized Verified Free Market Data Provider Registry
// ============================================================================
const PROVIDER_DEFINITIONS: FreeMarketProviderDefinition[] = [
  // ---- GOLD / COMMODITIES / SPOT FX ----
  {
    providerId: 'SWISSQUOTE_PUBLIC_FX_METALS',
    providerName: 'Swissquote Public BBO Feed (XAU/USD, XAG/USD)',
    categories: ['GOLD_COMMODITIES', 'FOREX'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['forex-data-feed.swissquote.com'],
    allowedPathPrefixes: ['/public-quotes/bboquotes/instrument/'],
    exactEndpoints: [
      'https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/XAU/USD',
      'https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/XAG/USD',
    ],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 30, requestsPerDay: 10000, description: 'Public unauthenticated BBO feed; polite polling' },
    dataCoverage: 'Spot XAU/USD and XAG/USD institutional bid/ask profiles',
    updateFrequency: 'Live public quotes (polled with 30s cache)',
    historicalAvailability: 'Current spot BBO only (no historical bars)',
    rateLimitBehavior: 'Fair-use public throttling; cached 30s in GDF registry',
    delayClass: 'REAL_TIME_PUBLIC',
    delayDisclosure: 'Live public indicative OTC spot BBO quotes (strictly tagged XAUUSD_SPOT / XAGUSD_SPOT)',
    usageRestrictions: 'Indicative public quotes for research & display; not an execution venue',
    attributionRequired: 'Swissquote Public Quotes',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 on 2026-12-24; provides true XAU/USD & XAG/USD spot separate from PAXG & COMEX GC.',
  },
  {
    providerId: 'YAHOO_FINANCE_PUBLIC_CHART',
    providerName: 'Yahoo Finance Public Chart API (Equities, Futures, Indices)',
    categories: ['STOCKS', 'GOLD_COMMODITIES', 'FUTURES', 'BONDS'],
    classification: 'DELAYED-FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'],
    allowedPathPrefixes: ['/v8/finance/chart/'],
    exactEndpoints: [
      'https://query1.finance.yahoo.com/v8/finance/chart/GC=F',
      'https://query1.finance.yahoo.com/v8/finance/chart/MGC=F',
      'https://query1.finance.yahoo.com/v8/finance/chart/SI=F',
      'https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB',
      'https://query1.finance.yahoo.com/v8/finance/chart/^TNX',
      'https://query1.finance.yahoo.com/v8/finance/chart/GLD',
      'https://query1.finance.yahoo.com/v8/finance/chart/QQQ',
      'https://query1.finance.yahoo.com/v8/finance/chart/^NDX',
      'https://query1.finance.yahoo.com/v8/finance/chart/NQ=F',
    ],
    authRequirement: 'NONE (public User-Agent)',
    freeQuota: { requestsPerMinute: 40, requestsPerDay: 8000, description: 'Public fair-use rate limit; cached 5–15 min' },
    dataCoverage: 'COMEX GC=F, MGC=F, SI=F, CME NQ=F, DXY, ^TNX, US equities/ETFs/indices',
    updateFrequency: '15m delayed intraday & daily OHLCV',
    historicalAvailability: 'Multi-year daily & 60d intraday bars',
    rateLimitBehavior: 'HTTP 429 on bursts; exponential backoff + registry cache enforced',
    delayClass: 'DELAYED_15M',
    delayDisclosure: 'Delayed ~10–15 minutes per exchange rules (COMEX/CME/NASDAQ/NYSE); never labeled real-time',
    usageRestrictions: 'Personal & research analytics use only; no commercial redistribution',
    attributionRequired: 'Yahoo Finance Public Market Data',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 for GC=F, MGC=F, SI=F, DX-Y.NYB, ^TNX, GLD, QQQ, ^NDX, NQ=F.',
  },
  {
    providerId: 'YAHOO_FINANCE_PUBLIC_OPTIONS',
    providerName: 'Yahoo Finance Public Options Chain API (GLD, QQQ, ^NDX, SPY)',
    categories: ['OPTIONS', 'GAMMA', 'STOCKS'],
    classification: 'DELAYED-FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['fc.yahoo.com', 'query1.finance.yahoo.com', 'query2.finance.yahoo.com'],
    allowedPathPrefixes: ['/', '/v1/test/getcrumb', '/v7/finance/options/'],
    exactEndpoints: [
      'https://fc.yahoo.com',
      'https://query1.finance.yahoo.com/v1/test/getcrumb',
      'https://query2.finance.yahoo.com/v1/test/getcrumb',
      'https://query1.finance.yahoo.com/v7/finance/options/GLD',
      'https://query2.finance.yahoo.com/v7/finance/options/GLD',
      'https://query1.finance.yahoo.com/v7/finance/options/QQQ',
      'https://query2.finance.yahoo.com/v7/finance/options/QQQ',
      'https://query1.finance.yahoo.com/v7/finance/options/%5ENDX',
      'https://query2.finance.yahoo.com/v7/finance/options/%5ENDX',
    ],
    authRequirement: 'CRUMB_COOKIE_PUBLIC (zero paid credentials)',
    freeQuota: { requestsPerMinute: 25, requestsPerDay: 4000, description: 'Public session crumb; cached 5 min per symbol' },
    dataCoverage: 'Listed US ETF & Index option chains (strikes, bid/ask, last, volume, OI, IV across expiries)',
    updateFrequency: 'Delayed ~15m during US options market hours; EOD after close',
    historicalAvailability: 'Live snapshot only (archived locally in GDF NDJSON history)',
    rateLimitBehavior: 'HTTP 429 / 401 crumb expiry; dual-host query1/query2 failover + crumb refresh retry',
    delayClass: 'DELAYED_15M',
    delayDisclosure: 'Delayed ~15 min OPRA-derived public snapshot; COMEX/CME futures options unavailable here',
    usageRestrictions: 'Personal & research use only; local Greeks computed independently by GDF',
    attributionRequired: 'Yahoo Finance Public Options',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 with 1,000+ contracts across GLD, QQQ, ^NDX (query1 + query2 failover).',
  },
  {
    providerId: 'NASDAQ_PUBLIC_OPTIONS',
    providerName: 'Nasdaq Public Delayed Options Chain API (GLD, QQQ, NDX — Zero-Cookie Fallback)',
    categories: ['OPTIONS', 'GAMMA', 'STOCKS'],
    classification: 'DELAYED-FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['api.nasdaq.com'],
    allowedPathPrefixes: ['/api/quote/'],
    exactEndpoints: [
      'https://api.nasdaq.com/api/quote/GLD/option-chain?assetclass=etf',
      'https://api.nasdaq.com/api/quote/QQQ/option-chain?assetclass=etf',
      'https://api.nasdaq.com/api/quote/NDX/option-chain?assetclass=index',
    ],
    authRequirement: 'NONE (public unauthenticated JSON endpoint)',
    freeQuota: { requestsPerMinute: 15, requestsPerDay: 2000, description: 'Polite secondary fallback when Yahoo Finance crumb/options fail; cached 5 min' },
    dataCoverage: 'Listed US ETF & Index option chains (strikes, expirations, bid/ask, last, volume, open interest); GDF inverts Black-Scholes IV locally from observed prices',
    updateFrequency: 'Delayed ~15m during US options market hours; EOD after close',
    historicalAvailability: 'Live delayed snapshot only',
    rateLimitBehavior: 'Fair-use public rate limiting; used as secondary fallback with 5-min cache',
    delayClass: 'DELAYED_15M',
    delayDisclosure: 'Delayed ~15 min public OPRA options chain via Nasdaq API; IV inverted locally via Black-Scholes from observed mid/last prices',
    usageRestrictions: 'Personal & research analytics only; zero paid credentials',
    attributionRequired: 'Nasdaq Public Market Data',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 for GLD (1,012 rows), QQQ (1,983 rows), and NDX (4,591 rows) with zero cookie/crumb requirement.',
  },
  {
    providerId: 'DERIBIT_PUBLIC_BTC_OPTIONS',
    providerName: 'Deribit Public BTC Options Book Summary API (Free Unauthenticated)',
    categories: ['OPTIONS', 'GAMMA', 'CRYPTO'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['www.deribit.com', 'deribit.com'],
    allowedPathPrefixes: ['/api/v2/public/get_book_summary_by_currency'],
    exactEndpoints: [
      'https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option',
    ],
    authRequirement: 'NONE (public exchange REST API)',
    freeQuota: { requestsPerMinute: 20, requestsPerDay: 5000, description: 'Public unauthenticated exchange summary; cached 5 min in GDF' },
    dataCoverage: 'Full listed BTC European options chain across all expirations (0DTE through 365+D LEAPS): strike, OI, 24h volume, mark IV, bid/ask, underlying index/futures price',
    updateFrequency: 'Real-time public snapshot (cached 5 min)',
    historicalAvailability: 'Live snapshot only',
    rateLimitBehavior: 'Polite public exchange rate limiting; 5-min cache prevents bursts',
    delayClass: 'REAL_TIME_PUBLIC',
    delayDisclosure: 'Live public Deribit BTC European options snapshot (inverse BTC-settled contracts; explicitly segregated from BTC spot & CME BTC futures)',
    usageRestrictions: 'Public market data for research & analytics; no execution',
    attributionRequired: 'Deribit Public Market Data',
    permitsGdfUse: true,
    auditDispositionNote: 'Free unauthenticated public exchange endpoint providing multi-DTE BTC options for local Black-76 Greek calculation.',
  },
  {
    providerId: 'MARKETDATA_APP_FREE_OPTIONS',
    providerName: 'MarketData.app Free Options API (Free AAPL / Free-Tier 100 req/day)',
    categories: ['OPTIONS', 'GAMMA', 'STOCKS'],
    classification: 'FREE-TIER',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['api.marketdata.app'],
    allowedPathPrefixes: ['/v1/options/chain/'],
    exactEndpoints: ['https://api.marketdata.app/v1/options/chain/AAPL/'],
    authRequirement: 'NONE for AAPL free symbol (HTTP 203); optional free token MARKETDATA_FREE_TOKEN (100 req/day)',
    freeQuota: { requestsPerMinute: 10, requestsPerDay: 90, description: 'Strict free tier (100 req/day max; GDF caps at 90/day)' },
    dataCoverage: 'Option chain with bid/ask, OI, volume, IV, and provider-reported Greeks (AAPL permanently free without key)',
    updateFrequency: 'Delayed/EOD on free tier',
    historicalAvailability: 'Limited free historical lookback',
    rateLimitBehavior: 'HTTP 429 / 402 on quota overflow; strictly blocked from paid upgrade',
    delayClass: 'DELAYED_15M',
    delayDisclosure: 'Free-tier delayed/cached options chain (HTTP 203); provider Greeks kept strictly separate from GDF local Greeks',
    usageRestrictions: 'Free tier personal/research use; never exceed 100 calls/day',
    attributionRequired: 'MarketData.app Free API',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 203 for AAPL with real chain & provider Greeks without payment; GLD requires token (HTTP 401).',
  },
  {
    providerId: 'CBOE_PUBLIC_OPTIONS_STATS',
    providerName: 'Cboe Public Options Statistics & VIX History',
    categories: ['OPTIONS', 'GAMMA', 'STOCKS'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['cdn.cboe.com'],
    allowedPathPrefixes: ['/data/us/options/market_statistics/daily/', '/api/global/us_indices/daily_prices/'],
    exactEndpoints: [
      'https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv',
      'https://cdn.cboe.com/data/us/options/market_statistics/daily/',
    ],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 20, requestsPerDay: 2000, description: 'Public static CDN files; cached 30 min' },
    dataCoverage: 'Official Cboe Daily Put/Call Ratios (Total, Equity, Index, VIX) & VIX daily OHLC history since 1990',
    updateFrequency: 'Daily EOD',
    historicalAvailability: 'VIX daily back to 1990; daily put/call stats',
    rateLimitBehavior: 'Static CDN; delayed chain endpoints (/delayed_quotes/options/*) return HTTP 403 and are NOT allowlisted',
    delayClass: 'EOD_DAILY',
    delayDisclosure: 'Official Cboe EOD market-wide options statistics & VIX daily history',
    usageRestrictions: 'Public exchange statistics for informational & research use',
    attributionRequired: 'Cboe Global Markets Public Data',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 for VIX_History.csv & daily put/call JSON; delayed strike JSON returned 403 and excluded.',
  },
  // ---- FUTURES & OFFICIAL POSITIONING ----
  {
    providerId: 'CFTC_PUBLIC_SOCRATA_COT',
    providerName: 'CFTC Public Reporting API (Disaggregated & TFF COT)',
    categories: ['FUTURES', 'GOLD_COMMODITIES', 'OPTIONS', 'GAMMA', 'NEWS'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['publicreporting.cftc.gov'],
    allowedPathPrefixes: ['/resource/'],
    exactEndpoints: [
      'https://publicreporting.cftc.gov/resource/kh3c-gbw2.json',
      'https://publicreporting.cftc.gov/resource/72hh-3qpy.json',
      'https://publicreporting.cftc.gov/resource/yw9f-hn96.json',
      'https://publicreporting.cftc.gov/resource/gpe5-46if.json',
    ],
    authRequirement: 'NONE (US Government Public Open Data)',
    freeQuota: { requestsPerMinute: 30, requestsPerDay: 5000, description: 'Public Socrata open-data endpoint; cached 30 min' },
    dataCoverage: 'Official COMEX Gold (088691) & CME Nasdaq-100 (209742) Combined & Futures-Only positioning -> exact Options-Only delta-adjusted OI & Dealer Net',
    updateFrequency: 'Weekly (Tuesday close, released Friday 15:30 ET)',
    historicalAvailability: 'Multi-year weekly archive',
    rateLimitBehavior: 'Polite Socrata throttling; 30-min cache',
    delayClass: 'WEEKLY_OFFICIAL',
    delayDisclosure: 'Official weekly Tuesday-close positioning published Friday 15:30 ET (strictly publication-aligned)',
    usageRestrictions: 'US public domain government data',
    attributionRequired: 'U.S. Commodity Futures Trading Commission (CFTC)',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200; powers GDF 2-year causal Options Model A–D validation with zero look-ahead.',
  },
  // ---- CRYPTO & TOKENIZED GOLD ----
  {
    providerId: 'BINANCE_PUBLIC_VISION',
    providerName: 'Binance Public Market Data (data-api.binance.vision + Futures fapi)',
    categories: ['CRYPTO', 'GOLD_COMMODITIES', 'FUTURES'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['data-api.binance.vision', 'api.binance.com', 'fapi.binance.com'],
    allowedPathPrefixes: ['/api/v3/', '/fapi/v1/'],
    exactEndpoints: [
      'https://data-api.binance.vision/api/v3/klines',
      'https://data-api.binance.vision/api/v3/ticker/price',
      'https://data-api.binance.vision/api/v3/depth',
      'https://data-api.binance.vision/api/v3/trades',
      'https://fapi.binance.com/fapi/v1/premiumIndex',
    ],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 120, requestsPerDay: 50000, description: 'Public market-data weight limit (1200–6000 weight/min)' },
    dataCoverage: 'PAXG/USDT tokenized gold spot, BTC/USDT spot & perpetual funding/mark/index',
    updateFrequency: 'Real-time public REST & WebSocket',
    historicalAvailability: 'Multi-year 1m–1d klines',
    rateLimitBehavior: 'HTTP 429 / 418 weight limit; registry rate cap & exponential backoff active',
    delayClass: 'REAL_TIME_PUBLIC',
    delayDisclosure: 'Real-time public exchange data (PAXG strictly tagged PAXG_SPOT_TOKEN, never XAUUSD)',
    usageRestrictions: 'Public exchange market data',
    attributionRequired: 'Binance Public Market Data',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 on data-api.binance.vision & fapi.binance.com.',
  },
  {
    providerId: 'COINBASE_EXCHANGE_PUBLIC',
    providerName: 'Coinbase Exchange Public Market Data API',
    categories: ['CRYPTO', 'GOLD_COMMODITIES'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['api.exchange.coinbase.com'],
    allowedPathPrefixes: ['/products/'],
    exactEndpoints: [
      'https://api.exchange.coinbase.com/products/PAXG-USD/candles',
      'https://api.exchange.coinbase.com/products/PAXG-USD/ticker',
      'https://api.exchange.coinbase.com/products/BTC-USD/candles',
    ],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 60, requestsPerDay: 25000, description: '10 req/sec public unauthenticated rate limit' },
    dataCoverage: 'PAXG-USD & BTC-USD spot candles and tickers',
    updateFrequency: 'Real-time public REST',
    historicalAvailability: 'Deep historical candles',
    rateLimitBehavior: 'HTTP 429 if >10 rps; backoff enforced',
    delayClass: 'REAL_TIME_PUBLIC',
    delayDisclosure: 'Real-time public exchange spot feed (PAXG_SPOT_TOKEN)',
    usageRestrictions: 'Public Coinbase Exchange market data',
    attributionRequired: 'Coinbase Exchange Public API',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 for PAXG-USD ticker & candles.',
  },
  {
    providerId: 'KRAKEN_PUBLIC_API',
    providerName: 'Kraken Public REST API',
    categories: ['CRYPTO', 'GOLD_COMMODITIES'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['api.kraken.com'],
    allowedPathPrefixes: ['/0/public/'],
    exactEndpoints: [
      'https://api.kraken.com/0/public/OHLC',
      'https://api.kraken.com/0/public/Ticker',
      'https://api.kraken.com/0/public/Depth',
    ],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 40, requestsPerDay: 20000, description: 'Public call counter ~1 req/sec' },
    dataCoverage: 'PAXG/USD, XBT/USD spot OHLC, ticker & L2 depth proxy (explicitly NOT CME L2/L3)',
    updateFrequency: 'Real-time public REST',
    historicalAvailability: '720 recent candles per interval',
    rateLimitBehavior: 'EAPI:Rate limit exceeded; backoff active',
    delayClass: 'REAL_TIME_PUBLIC',
    delayDisclosure: 'Real-time public Kraken spot feed (PAXG_SPOT_TOKEN)',
    usageRestrictions: 'Public Kraken API terms',
    attributionRequired: 'Kraken Public Market Data',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 for PAXGUSD ticker & OHLC.',
  },
  {
    providerId: 'OKX_BYBIT_PUBLIC_EXCHANGES',
    providerName: 'OKX / Bybit / KuCoin / Gate.io Public Crypto APIs',
    categories: ['CRYPTO', 'GOLD_COMMODITIES', 'FUTURES'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['www.okx.com', 'api.bybit.com', 'api.kucoin.com', 'api.gateio.ws', 'api.huobi.pro'],
    allowedPathPrefixes: ['/api/v5/', '/v5/market/', '/api/v1/market/', '/api/v4/spot/', '/market/history/'],
    exactEndpoints: [
      'https://www.okx.com/api/v5/market/ticker',
      'https://www.okx.com/api/v5/market/candles',
      'https://api.bybit.com/v5/market/kline',
      'https://api.bybit.com/v5/market/funding/history',
    ],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 60, requestsPerDay: 25000, description: 'Public exchange REST rate limits' },
    dataCoverage: 'PAXG-USDT, BTC-USDT spot & perpetual derivatives public feeds',
    updateFrequency: 'Real-time public REST & WebSocket',
    historicalAvailability: 'Multi-month intraday candles',
    rateLimitBehavior: 'HTTP 429 on bursts; failover to other authorized free venues',
    delayClass: 'REAL_TIME_PUBLIC',
    delayDisclosure: 'Real-time public exchange feeds (strictly identity-tagged)',
    usageRestrictions: 'Public market data only',
    attributionRequired: 'OKX / Bybit / KuCoin / Gate.io Public APIs',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 on OKX PAXG-USDT and Bybit BTC linear markets.',
  },
  {
    providerId: 'COINGECKO_FREE_API',
    providerName: 'CoinGecko Free Public / Demo API',
    categories: ['CRYPTO', 'GOLD_COMMODITIES'],
    classification: 'FREE-TIER',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['api.coingecko.com'],
    allowedPathPrefixes: ['/api/v3/simple/price', '/api/v3/coins/'],
    exactEndpoints: ['https://api.coingecko.com/api/v3/simple/price?ids=pax-gold,tether-gold,bitcoin&vs_currencies=usd'],
    authRequirement: 'NONE (or optional free Demo key COINGECKO_DEMO_API_KEY)',
    freeQuota: { requestsPerMinute: 10, requestsPerDay: 300, description: 'Free public/demo rate cap (~10–30 calls/min, 10k/mo)' },
    dataCoverage: 'PAX Gold (PAXG), Tether Gold (XAUT), Bitcoin reference USD prices',
    updateFrequency: '1–5 min aggregated updates',
    historicalAvailability: 'Up to 365 days on free tier',
    rateLimitBehavior: 'HTTP 429 strict rate cap; GDF caches 3 min',
    delayClass: 'DELAYED_15M',
    delayDisclosure: 'Aggregated reference crypto/tokenized-gold quotes (1–5m cache)',
    usageRestrictions: 'Attribution required ("Powered by CoinGecko")',
    attributionRequired: 'Data provided by CoinGecko',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 for pax-gold, tether-gold, bitcoin.',
  },
  {
    providerId: 'DEXSCREENER_PUBLIC_API',
    providerName: 'DEX Screener Public API',
    categories: ['CRYPTO'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['api.dexscreener.com'],
    allowedPathPrefixes: ['/latest/dex/'],
    exactEndpoints: ['https://api.dexscreener.com/latest/dex/search?q=PAXG'],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 30, requestsPerDay: 10000, description: '60–300 req/min public DEX endpoints' },
    dataCoverage: 'On-chain DEX pair liquidity, volume, and prices (e.g. PAXG pools)',
    updateFrequency: 'Real-time on-chain indexing',
    historicalAvailability: 'Live pool snapshots',
    rateLimitBehavior: 'HTTP 429 on bursts; 2-min cache',
    delayClass: 'REAL_TIME_PUBLIC',
    delayDisclosure: 'Public on-chain DEX pool telemetry',
    usageRestrictions: 'Public API fair use',
    attributionRequired: 'DEX Screener Public API',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 returning on-chain PAXG liquidity pairs.',
  },
  // ---- FOREX ----
  {
    providerId: 'FRANKFURTER_ECB_FX',
    providerName: 'Frankfurter Open FX API (ECB Reference Rates)',
    categories: ['FOREX', 'MACROECONOMICS'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['api.frankfurter.dev'],
    allowedPathPrefixes: ['/v1/'],
    exactEndpoints: ['https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR,GBP,JPY,CHF'],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 30, requestsPerDay: 10000, description: 'Open-source no-key API; polite caching' },
    dataCoverage: 'Major fiat FX pairs (EUR, GBP, JPY, CHF, CAD, AUD vs USD) sourced from ECB',
    updateFrequency: 'Daily ECB reference update (~16:00 CET)',
    historicalAvailability: 'Daily back to 1999',
    rateLimitBehavior: 'Polite fair-use; cached 15 min',
    delayClass: 'EOD_DAILY',
    delayDisclosure: 'Daily European Central Bank reference exchange rates (not tick real-time)',
    usageRestrictions: 'Open-source MIT/public ECB data',
    attributionRequired: 'Frankfurter / European Central Bank',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 on 2026-12-24.',
  },
  {
    providerId: 'EXCHANGERATE_API_OPEN',
    providerName: 'ExchangeRate-API Open Access Endpoint',
    categories: ['FOREX'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['open.er-api.com'],
    allowedPathPrefixes: ['/v6/latest/'],
    exactEndpoints: ['https://open.er-api.com/v6/latest/USD'],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 10, requestsPerDay: 1000, description: 'Open access endpoint; update once/day, cache >= 30m' },
    dataCoverage: '160+ fiat FX rates vs USD',
    updateFrequency: 'Daily (24h refresh)',
    historicalAvailability: 'Current daily snapshot only',
    rateLimitBehavior: 'HTTP 429 if polled >1/min; cached 30 min',
    delayClass: 'EOD_DAILY',
    delayDisclosure: 'Daily open FX reference rates (secondary FX failover)',
    usageRestrictions: 'Requires attribution link ("Rates By Exchange Rate API")',
    attributionRequired: 'Rates By Exchange Rate API (https://www.exchangerate-api.com)',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 on 2026-12-24.',
  },
  {
    providerId: 'ECB_DATA_PORTAL_API',
    providerName: 'European Central Bank (ECB) Data Portal SDMX API',
    categories: ['FOREX', 'BONDS', 'MACROECONOMICS'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['data-api.ecb.europa.eu'],
    allowedPathPrefixes: ['/service/data/'],
    exactEndpoints: ['https://data-api.ecb.europa.eu/service/data/EXR/D.USD.EUR.SP00.A?lastNObservations=5&format=csvdata'],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 20, requestsPerDay: 5000, description: 'Official ECB public SDMX API' },
    dataCoverage: 'Euro area FX, Euro yield curve, policy rates, HICP inflation',
    updateFrequency: 'Daily / Monthly official releases',
    historicalAvailability: 'Decades of official series',
    rateLimitBehavior: 'Public institutional throttling; 30-min cache',
    delayClass: 'EOD_DAILY',
    delayDisclosure: 'Official ECB published statistical series',
    usageRestrictions: 'ECB public statistics reuse permitted with attribution',
    attributionRequired: 'European Central Bank (ECB Data Portal)',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 (CSV format fast & reliable).',
  },
  // ---- MACROECONOMICS & BONDS ----
  {
    providerId: 'FRED_ST_LOUIS_CSV',
    providerName: 'Federal Reserve Bank of St. Louis (FRED Public CSV)',
    categories: ['BONDS', 'MACROECONOMICS', 'GOLD_COMMODITIES'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['fred.stlouisfed.org'],
    allowedPathPrefixes: ['/graph/fredgraph.csv'],
    exactEndpoints: [
      'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10',
      'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS2',
      'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DFII10',
      'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DFF',
      'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DTWEXBGS',
    ],
    authRequirement: 'NONE (public fredgraph.csv)',
    freeQuota: { requestsPerMinute: 30, requestsPerDay: 5000, description: 'Public Federal Reserve CSV series; cached 30 min' },
    dataCoverage: 'US 10Y/2Y Treasury Yields, 10Y TIPS Real Yields (DFII10), Effective Fed Funds (DFF), Trade-Weighted USD (DTWEXBGS)',
    updateFrequency: 'Daily business-day updates',
    historicalAvailability: 'Multi-decade daily history (1954–present)',
    rateLimitBehavior: 'Polite institutional caching (30 min)',
    delayClass: 'EOD_DAILY',
    delayDisclosure: 'Official Federal Reserve daily macro & bond series (1 business day publication lag)',
    usageRestrictions: 'Public Federal Reserve Economic Data; attribute FRED',
    attributionRequired: 'Federal Reserve Bank of St. Louis (FRED)',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 across DGS10, DGS2, DFII10, DFF, DTWEXBGS.',
  },
  {
    providerId: 'US_TREASURY_FISCAL_DATA',
    providerName: 'U.S. Treasury Fiscal Data Public API',
    categories: ['BONDS', 'MACROECONOMICS'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['api.fiscaldata.treasury.gov'],
    allowedPathPrefixes: ['/services/api/fiscal_service/'],
    exactEndpoints: [
      'https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates?sort=-record_date&page[size]=5',
    ],
    authRequirement: 'NONE (US Government Open Data)',
    freeQuota: { requestsPerMinute: 30, requestsPerDay: 5000, description: 'No-key US Treasury API' },
    dataCoverage: 'Average interest rates on US Treasury securities, debt to penny, auction data',
    updateFrequency: 'Monthly / Daily fiscal releases',
    historicalAvailability: 'Multi-year official history',
    rateLimitBehavior: 'Polite caching (60 min)',
    delayClass: 'EOD_DAILY',
    delayDisclosure: 'Official U.S. Treasury Fiscal Data releases',
    usageRestrictions: 'US public domain government data',
    attributionRequired: 'U.S. Department of the Treasury Fiscal Data',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 on 2026-12-24.',
  },
  {
    providerId: 'BLS_PUBLIC_API_V1',
    providerName: 'U.S. Bureau of Labor Statistics (BLS Public API v1)',
    categories: ['MACROECONOMICS'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['api.bls.gov'],
    allowedPathPrefixes: ['/publicAPI/v1/timeseries/data/'],
    exactEndpoints: ['https://api.bls.gov/publicAPI/v1/timeseries/data/CUSR0000SA0'],
    authRequirement: 'NONE (v1 public = 25 req/day; optional free v2 registration = 500 req/day)',
    freeQuota: { requestsPerMinute: 5, requestsPerDay: 20, description: 'BLS v1 unauthenticated cap = 25/day (GDF limits to 20/day)' },
    dataCoverage: 'Official CPI, Core CPI, Nonfarm Payrolls, Unemployment Rate',
    updateFrequency: 'Monthly official releases',
    historicalAvailability: 'Up to 10 years on v1',
    rateLimitBehavior: 'Daily cap strictly enforced by GDF quota guard',
    delayClass: 'EOD_DAILY',
    delayDisclosure: 'Official monthly BLS macroeconomic series',
    usageRestrictions: 'US public domain government data',
    attributionRequired: 'U.S. Bureau of Labor Statistics (BLS)',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 for CPI series CUSR0000SA0.',
  },
  {
    providerId: 'WORLD_BANK_OPEN_API',
    providerName: 'World Bank Open Data API v2',
    categories: ['MACROECONOMICS'],
    classification: 'HISTORICAL-FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['api.worldbank.org'],
    allowedPathPrefixes: ['/v2/'],
    exactEndpoints: ['https://api.worldbank.org/v2/country/USA/indicator/FP.CPI.TOTL.ZG?format=json&per_page=5'],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 30, requestsPerDay: 5000, description: 'Open public data API' },
    dataCoverage: 'Global macroeconomic indicators (GDP, CPI, debt, trade)',
    updateFrequency: 'Quarterly / Annual',
    historicalAvailability: '1960–present',
    rateLimitBehavior: 'Polite caching (60 min)',
    delayClass: 'HISTORICAL_ONLY',
    delayDisclosure: 'Macro historical annual/quarterly statistics',
    usageRestrictions: 'CC-BY 4.0 Open Data',
    attributionRequired: 'World Bank Open Data (CC-BY 4.0)',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200.',
  },
  // ---- NEWS & OFFICIAL RSS / EDGAR ----
  {
    providerId: 'OFFICIAL_CENTRAL_BANK_AND_EDGAR_FEEDS',
    providerName: 'Federal Reserve RSS, ECB RSS & SEC EDGAR Public Feeds',
    categories: ['NEWS', 'MACROECONOMICS', 'STOCKS'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['www.federalreserve.gov', 'www.ecb.europa.eu', 'www.sec.gov'],
    allowedPathPrefixes: ['/feeds/', '/rss/', '/files/', '/Archives/'],
    exactEndpoints: [
      'https://www.federalreserve.gov/feeds/press_all.xml',
      'https://www.ecb.europa.eu/rss/press.html',
      'https://www.sec.gov/files/company_tickers.json',
    ],
    authRequirement: 'NONE (SEC requires descriptive User-Agent header)',
    freeQuota: { requestsPerMinute: 20, requestsPerDay: 4000, description: 'SEC max 10 req/sec; GDF caches 15 min' },
    dataCoverage: 'FOMC press releases, ECB policy announcements, SEC corporate filings',
    updateFrequency: 'Event-driven official publication',
    historicalAvailability: 'Recent RSS feed items & full SEC EDGAR archive',
    rateLimitBehavior: 'SEC 403 if User-Agent missing; GDF attaches compliant User-Agent',
    delayClass: 'REAL_TIME_PUBLIC',
    delayDisclosure: 'Official regulatory & central bank press feeds',
    usageRestrictions: 'Public government / central bank feeds',
    attributionRequired: 'Federal Reserve / ECB / SEC EDGAR',
    permitsGdfUse: true,
    auditDispositionNote: 'Live-verified HTTP 200 for Fed RSS, ECB RSS, and SEC EDGAR tickers.',
  },
  {
    providerId: 'PUBLIC_FINANCIAL_RSS_FEEDS',
    providerName: 'Public Financial RSS (Yahoo Finance, CNBC, MarketWatch)',
    categories: ['NEWS', 'GOLD_COMMODITIES', 'STOCKS'],
    classification: 'FREE',
    authorizationStatus: 'AUTHORIZED_ACTIVE',
    allowedHosts: ['feeds.finance.yahoo.com', 'search.cnbc.com', 'feeds.content.dowjones.io'],
    allowedPathPrefixes: ['/rss/', '/rs/search/combinedcms/', '/public/rss/'],
    exactEndpoints: [
      'https://feeds.finance.yahoo.com/rss/2.0/headline',
      'https://search.cnbc.com/rs/search/combinedcms/view.xml',
      'https://feeds.content.dowjones.io/public/rss/mw_topstories',
    ],
    authRequirement: 'NONE',
    freeQuota: { requestsPerMinute: 20, requestsPerDay: 3000, description: 'Public RSS feeds cached 5–10 min' },
    dataCoverage: 'Macro, gold, equities, and rates headlines',
    updateFrequency: 'Continuous RSS updates',
    historicalAvailability: 'Recent feed window only',
    rateLimitBehavior: 'Polite RSS caching',
    delayClass: 'REAL_TIME_PUBLIC',
    delayDisclosure: 'Public syndicated headline feeds',
    usageRestrictions: 'Headlines & links for informational display only',
    attributionRequired: 'Yahoo Finance / CNBC / MarketWatch RSS',
    permitsGdfUse: true,
    auditDispositionNote: 'Existing verified GDF news adapter feeds migrated into centralized registry.',
  },
  // ---- AUTHORIZED FREE-TIER PROVIDERS REQUIRING USER FREE KEY (INACTIVE UNTIL KEY PRESENT) ----
  {
    providerId: 'ALPHA_VANTAGE_FREE_TIER',
    providerName: 'Alpha Vantage Free Tier (25 req/day)',
    categories: ['STOCKS', 'FOREX', 'GOLD_COMMODITIES', 'NEWS'],
    classification: 'FREE-TIER',
    authorizationStatus: 'AUTHORIZED_KEY_REQUIRED_INACTIVE',
    allowedHosts: ['www.alphavantage.co'],
    allowedPathPrefixes: ['/query'],
    exactEndpoints: ['https://www.alphavantage.co/query?function=GLOBAL_QUOTE'],
    authRequirement: 'OPTIONAL_FREE_KEY:ALPHA_VANTAGE_FREE_KEY',
    requiredEnvKey: 'ALPHA_VANTAGE_FREE_KEY',
    freeQuota: { requestsPerMinute: 5, requestsPerDay: 25, description: 'Strict 25 requests/day free key allowance' },
    dataCoverage: 'US stocks EOD, FX, commodities, news sentiment (standard free endpoints only; premium endpoints excluded)',
    updateFrequency: 'EOD / delayed on free tier',
    historicalAvailability: '20+ years daily',
    rateLimitBehavior: 'JSON Note/Information throttling at 25/day',
    delayClass: 'EOD_DAILY',
    delayDisclosure: 'Free tier EOD/delayed data; strict 25 req/day budget',
    usageRestrictions: 'Non-commercial / personal free API key terms',
    attributionRequired: 'Alpha Vantage',
    permitsGdfUse: true,
    auditDispositionNote: 'Authorized free tier only; inactive unless ALPHA_VANTAGE_FREE_KEY is configured.',
  },
  {
    providerId: 'FINNHUB_FREE_TIER',
    providerName: 'Finnhub Free Tier (60 req/min)',
    categories: ['STOCKS', 'FOREX', 'NEWS'],
    classification: 'FREE-TIER',
    authorizationStatus: 'AUTHORIZED_KEY_REQUIRED_INACTIVE',
    allowedHosts: ['finnhub.io'],
    allowedPathPrefixes: ['/api/v1/quote', '/api/v1/news'],
    exactEndpoints: ['https://finnhub.io/api/v1/quote'],
    authRequirement: 'OPTIONAL_FREE_KEY:FINNHUB_FREE_KEY',
    requiredEnvKey: 'FINNHUB_FREE_KEY',
    freeQuota: { requestsPerMinute: 50, requestsPerDay: 5000, description: '60 calls/min free tier on US quotes & market news' },
    dataCoverage: 'US stock quotes & company/market news (candles & fundamentals require paid plan -> NOT allowlisted)',
    updateFrequency: 'Real-time US quote snapshot on free tier',
    historicalAvailability: 'No free stock candle history (paid-only endpoint excluded)',
    rateLimitBehavior: 'HTTP 429 on >60/min',
    delayClass: 'REAL_TIME_PUBLIC',
    delayDisclosure: 'Only /quote and /news verified free; paid /stock/candle endpoint strictly excluded',
    usageRestrictions: 'Personal/non-commercial free tier',
    attributionRequired: 'Finnhub.io',
    permitsGdfUse: true,
    auditDispositionNote: 'Endpoint entitlement audited: /stock/candle is PAID and excluded from allowlist.',
  },
  {
    providerId: 'FLASHALPHA_FREE_TIER',
    providerName: 'FlashAlpha Free Tier (5 req/day — Options Gamma)',
    categories: ['OPTIONS', 'GAMMA'],
    classification: 'FREE-TIER',
    authorizationStatus: 'AUTHORIZED_KEY_REQUIRED_INACTIVE',
    allowedHosts: ['api.flashalpha.com'],
    allowedPathPrefixes: ['/v1/'],
    exactEndpoints: ['https://api.flashalpha.com/v1/gex'],
    authRequirement: 'OPTIONAL_FREE_KEY:FLASHALPHA_FREE_KEY',
    requiredEnvKey: 'FLASHALPHA_FREE_KEY',
    freeQuota: { requestsPerMinute: 1, requestsPerDay: 5, description: 'Strictly capped at 5 calls/day (never auto-upgraded)' },
    dataCoverage: 'Limited GEX snapshot only (does not provide full raw chains or all exposures)',
    updateFrequency: 'On-demand (max 5 calls/day)',
    historicalAvailability: 'None on free tier',
    rateLimitBehavior: 'Hard 5/day limit enforced by GDF quota tracker',
    delayClass: 'DELAYED_15M',
    delayDisclosure: 'Limited 5/day free tier; GDF uses Yahoo/MarketData raw chains + local Greeks as primary free options engine',
    usageRestrictions: 'Free tier strictly <= 5 req/day; zero paid upgrade permitted',
    attributionRequired: 'FlashAlpha',
    permitsGdfUse: true,
    auditDispositionNote: 'Audited per Phase 4: 5/day cap too low for continuous updates; kept optional/capped, never upgraded.',
  },
  {
    providerId: 'ALPACA_FREE_IEX_AND_OPTIONS',
    providerName: 'Alpaca Free Market Data (IEX Equities & Indicative Options)',
    categories: ['STOCKS', 'OPTIONS'],
    classification: 'FREE-TIER',
    authorizationStatus: 'AUTHORIZED_KEY_REQUIRED_INACTIVE',
    allowedHosts: ['data.alpaca.markets'],
    allowedPathPrefixes: ['/v2/stocks/', '/v1beta1/options/'],
    exactEndpoints: ['https://data.alpaca.markets/v1beta1/options/snapshots/GLD?feed=indicative'],
    authRequirement: 'OPTIONAL_FREE_KEY:ALPACA_FREE_API_KEY',
    requiredEnvKey: 'ALPACA_FREE_API_KEY',
    freeQuota: { requestsPerMinute: 150, requestsPerDay: 10000, description: '200 req/min on free Basic plan (indicative/IEX feeds only)' },
    dataCoverage: 'IEX US equities & indicative options snapshots (SIP/OPRA paid feeds excluded)',
    updateFrequency: 'Indicative / 15m delayed on Basic free plan',
    historicalAvailability: 'Historical bars since 2016 on IEX',
    rateLimitBehavior: 'HTTP 429 on >200/min',
    delayClass: 'DELAYED_15M',
    delayDisclosure: 'Free Basic tier uses IEX & indicative options feed only (paid OPRA/SIP excluded)',
    usageRestrictions: 'Free Alpaca account terms; no paid upgrade',
    attributionRequired: 'Alpaca Markets Free Data',
    permitsGdfUse: true,
    auditDispositionNote: 'Inactive unless ALPACA_FREE_API_KEY + ALPACA_FREE_SECRET_KEY configured.',
  },
  {
    providerId: 'EIA_OPEN_ENERGY_API',
    providerName: 'U.S. Energy Information Administration (EIA Open API v2)',
    categories: ['GOLD_COMMODITIES', 'MACROECONOMICS', 'NEWS'],
    classification: 'FREE-TIER',
    authorizationStatus: 'AUTHORIZED_KEY_REQUIRED_INACTIVE',
    allowedHosts: ['api.eia.gov'],
    allowedPathPrefixes: ['/v2/'],
    exactEndpoints: ['https://api.eia.gov/v2/petroleum/pri/spt/data/'],
    authRequirement: 'OPTIONAL_FREE_KEY:EIA_FREE_API_KEY (free US govt registration)',
    requiredEnvKey: 'EIA_FREE_API_KEY',
    freeQuota: { requestsPerMinute: 30, requestsPerDay: 5000, description: 'Free US government API key' },
    dataCoverage: 'WTI/Brent crude, natural gas, weekly petroleum inventories',
    updateFrequency: 'Daily / Weekly official releases',
    historicalAvailability: 'Multi-decade energy series',
    rateLimitBehavior: 'Polite throttling',
    delayClass: 'EOD_DAILY',
    delayDisclosure: 'Official U.S. EIA energy data',
    usageRestrictions: 'US public domain government data',
    attributionRequired: 'U.S. Energy Information Administration (EIA)',
    permitsGdfUse: true,
    auditDispositionNote: 'Free government API; requires free registration key EIA_FREE_API_KEY.',
  },
  // ---- BLOCKED / DISABLED PROVIDERS (PAID, TRIAL-ONLY, UNKNOWN — ZERO OUTGOING CALLS ALLOWED!) ----
  {
    providerId: 'CME_DIRECT_FUTURES_OPTIONS_PAID',
    providerName: 'CME Group Direct Futures Options Quotes (CmeWS / DataMine)',
    categories: ['FUTURES', 'OPTIONS', 'GOLD_COMMODITIES'],
    classification: 'PAID',
    authorizationStatus: 'BLOCKED_PAID',
    allowedHosts: [],
    allowedPathPrefixes: [],
    exactEndpoints: ['https://www.cmegroup.com/CmeWS/mvc/Quotes/Option/437/G (DISABLED)'],
    authRequirement: 'LICENSED CME MARKET DATA SUBSCRIPTION (NOT PERMITTED)',
    freeQuota: { requestsPerMinute: 0, requestsPerDay: 0, description: '0 — BLOCKED by FREE_ONLY_MODE' },
    dataCoverage: 'COMEX GC & CME NQ strike-level futures option chains',
    updateFrequency: 'N/A (Disabled)',
    historicalAvailability: 'N/A (Paid DataMine)',
    rateLimitBehavior: 'Blocked locally before network egress',
    delayClass: 'UNAVAILABLE',
    delayDisclosure: 'DISABLED: Requires paid CME Market Data license. Previously probed in optionsMarketDataAcquisition.ts; outgoing requests permanently disabled.',
    usageRestrictions: 'Paid CME license prohibited under FREE_ONLY_MODE',
    attributionRequired: 'N/A',
    permitsGdfUse: false,
    auditDispositionNote: 'REMOVED/DISABLED FROM RUNTIME: Zero outgoing requests permitted; replaced by honest DATA_UNAVAILABLE + free CFTC Official Options-Only COT.',
  },
  {
    providerId: 'OCC_PUBLIC_MDAPI_BLOCKED',
    providerName: 'OCC Public mdapi (WAF-Blocked / Unverified Automated Access)',
    categories: ['OPTIONS'],
    classification: 'UNKNOWN',
    authorizationStatus: 'BLOCKED_UNKNOWN',
    allowedHosts: [],
    allowedPathPrefixes: [],
    exactEndpoints: ['https://marketdata.theocc.com/mdapi/daily-volume-totals (DISABLED)'],
    authRequirement: 'UNVERIFIED AUTOMATED ENTITLEMENT (HTTP 406 WAF)',
    freeQuota: { requestsPerMinute: 0, requestsPerDay: 0, description: '0 — BLOCKED by ALLOW_UNVERIFIED_PROVIDERS = false' },
    dataCoverage: 'OCC daily volume/OI totals',
    updateFrequency: 'N/A (Disabled)',
    historicalAvailability: 'N/A',
    rateLimitBehavior: 'Blocked locally before network egress',
    delayClass: 'UNAVAILABLE',
    delayDisclosure: 'DISABLED: Returned HTTP 406 automated-access block; outgoing probes permanently disabled under ALLOW_UNVERIFIED_PROVIDERS = false.',
    usageRestrictions: 'Automated access entitlement unverified',
    attributionRequired: 'N/A',
    permitsGdfUse: false,
    auditDispositionNote: 'REMOVED/DISABLED FROM RUNTIME: Replaced by verified Yahoo Finance & Cboe public statistics.',
  },
  {
    providerId: 'EODHD_TRIAL_BLOCKED',
    providerName: 'EODHD (Free Demo/Trial Only — Paid for General Live/Options)',
    categories: ['STOCKS', 'OPTIONS', 'FOREX'],
    classification: 'TRIAL-ONLY',
    authorizationStatus: 'BLOCKED_TRIAL',
    allowedHosts: [],
    allowedPathPrefixes: [],
    exactEndpoints: ['https://eodhd.com/api/ (DISABLED)'],
    authRequirement: 'PAID PLAN FOR GENERAL TICKERS & OPTIONS (20 demo calls/day trial only)',
    freeQuota: { requestsPerMinute: 0, requestsPerDay: 0, description: '0 — BLOCKED by ALLOW_TRIAL_SUBSCRIPTIONS = false' },
    dataCoverage: 'Global EOD/Options (paid beyond AAPL.US demo)',
    updateFrequency: 'N/A (Disabled)',
    historicalAvailability: 'N/A',
    rateLimitBehavior: 'Blocked locally before network egress',
    delayClass: 'UNAVAILABLE',
    delayDisclosure: 'DISABLED: Trial/demo-only free access prohibited by ALLOW_TRIAL_SUBSCRIPTIONS = false.',
    usageRestrictions: 'Paid subscription required for production coverage',
    attributionRequired: 'N/A',
    permitsGdfUse: false,
    auditDispositionNote: 'Audited in Phase 3 and rejected as TRIAL-ONLY.',
  },
  {
    providerId: 'POLYGON_OPRA_PAID_BLOCKED',
    providerName: 'Polygon.io / Massive OPRA Options & Paid Market Feeds',
    categories: ['STOCKS', 'OPTIONS', 'FOREX', 'CRYPTO'],
    classification: 'PAID',
    authorizationStatus: 'BLOCKED_PAID',
    allowedHosts: [],
    allowedPathPrefixes: [],
    exactEndpoints: ['https://api.polygon.io/ (DISABLED)'],
    authRequirement: 'PAID SUBSCRIPTION (NOT PERMITTED)',
    freeQuota: { requestsPerMinute: 0, requestsPerDay: 0, description: '0 — BLOCKED by FREE_ONLY_MODE' },
    dataCoverage: 'OPRA options & tick data (paid)',
    updateFrequency: 'N/A (Disabled)',
    historicalAvailability: 'N/A',
    rateLimitBehavior: 'Blocked locally before network egress',
    delayClass: 'UNAVAILABLE',
    delayDisclosure: 'DISABLED: Paid provider strictly blocked.',
    usageRestrictions: 'Paid subscription prohibited',
    attributionRequired: 'N/A',
    permitsGdfUse: false,
    auditDispositionNote: 'Explicitly registered as BLOCKED_PAID to enforce policy verification.',
  },
  {
    providerId: 'TRADIER_ACCOUNT_GATED_BLOCKED',
    providerName: 'Tradier Options API (Requires Funded Brokerage / Trial Sandbox)',
    categories: ['OPTIONS', 'STOCKS'],
    classification: 'TRIAL-ONLY',
    authorizationStatus: 'BLOCKED_TRIAL',
    allowedHosts: [],
    allowedPathPrefixes: [],
    exactEndpoints: ['https://sandbox.tradier.com/v1/markets/options/chains (DISABLED)'],
    authRequirement: 'BROKERAGE ACCOUNT OR SANDBOX TRIAL TOKEN',
    freeQuota: { requestsPerMinute: 0, requestsPerDay: 0, description: '0 — BLOCKED by ALLOW_TRIAL_SUBSCRIPTIONS = false' },
    dataCoverage: 'US options chains (requires brokerage account for production)',
    updateFrequency: 'N/A (Disabled)',
    historicalAvailability: 'N/A',
    rateLimitBehavior: 'Blocked locally before network egress',
    delayClass: 'UNAVAILABLE',
    delayDisclosure: 'DISABLED: Sandbox is trial/delayed only and production requires a funded Tradier brokerage account.',
    usageRestrictions: 'Brokerage entitlement required',
    attributionRequired: 'N/A',
    permitsGdfUse: false,
    auditDispositionNote: 'Audited in Phase 3 and classified TRIAL-ONLY until verified permanent key-free entitlement exists.',
  },
  {
    providerId: 'MBOUM_PAID_OPTIONS_BLOCKED',
    providerName: 'Mboum Options API (Paid RapidAPI / Plan Required for Full Chains)',
    categories: ['OPTIONS', 'STOCKS'],
    classification: 'PAID',
    authorizationStatus: 'BLOCKED_PAID',
    allowedHosts: [],
    allowedPathPrefixes: [],
    exactEndpoints: ['https://api.mboum.com/ (DISABLED)'],
    authRequirement: 'PAID API SUBSCRIPTION',
    freeQuota: { requestsPerMinute: 0, requestsPerDay: 0, description: '0 — BLOCKED by FREE_ONLY_MODE' },
    dataCoverage: 'US stock & options endpoints',
    updateFrequency: 'N/A (Disabled)',
    historicalAvailability: 'N/A',
    rateLimitBehavior: 'Blocked locally before network egress',
    delayClass: 'UNAVAILABLE',
    delayDisclosure: 'DISABLED: Options endpoints require paid plan; blocked by ALLOW_PAID_APIS = false.',
    usageRestrictions: 'Paid plan prohibited',
    attributionRequired: 'N/A',
    permitsGdfUse: false,
    auditDispositionNote: 'Audited in Phase 3 and blocked as PAID.',
  },
];

// ============================================================================
// Registry Maps, Runtime Health, Cache, Deduplication & WebSocket Tracking
// ============================================================================
const providerById = new Map<string, FreeMarketProviderDefinition>();
const runtimeHealthById = new Map<string, ProviderRuntimeHealthState>();

function todayKeyUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function resolveEffectiveAuthStatus(def: FreeMarketProviderDefinition): ProviderAuthorizationStatus {
  if (def.classification === 'PAID') return 'BLOCKED_PAID';
  if (def.classification === 'TRIAL-ONLY') return 'BLOCKED_TRIAL';
  if (def.classification === 'UNKNOWN') return 'BLOCKED_UNKNOWN';
  if (def.requiredEnvKey) {
    const val = process.env[def.requiredEnvKey]?.trim();
    return val && val.length > 4 ? 'AUTHORIZED_ACTIVE' : 'AUTHORIZED_KEY_REQUIRED_INACTIVE';
  }
  return def.authorizationStatus;
}

for (const def of PROVIDER_DEFINITIONS) {
  providerById.set(def.providerId, def);
  const effAuth = resolveEffectiveAuthStatus(def);
  const initialHealth: ProviderConnectionHealth =
    effAuth === 'BLOCKED_PAID' || effAuth === 'BLOCKED_TRIAL' || effAuth === 'BLOCKED_UNKNOWN'
      ? 'DISABLED_POLICY'
      : effAuth === 'AUTHORIZED_KEY_REQUIRED_INACTIVE'
      ? 'INACTIVE_NO_KEY'
      : 'UNPROBED';

  runtimeHealthById.set(def.providerId, {
    providerId: def.providerId,
    requestsUsedMinute: 0,
    requestsUsedDay: 0,
    minuteWindowStartMs: Date.now(),
    dayWindowKey: todayKeyUtc(),
    cacheHits: 0,
    deduplicatedRequests: 0,
    paidOrPolicyBlockedCount: 0,
    consecutiveFailures: 0,
    circuitBreakerOpenUntilMs: null,
    lastAttemptAtIso: null,
    lastSuccessAtIso: null,
    lastHttpStatus: null,
    lastLatencyMs: null,
    lastErrorReason:
      initialHealth === 'DISABLED_POLICY'
        ? def.delayDisclosure
        : initialHealth === 'INACTIVE_NO_KEY'
        ? `Optional free key ${def.requiredEnvKey} not configured`
        : null,
    connectionHealth: initialHealth,
    dataQualityScore: initialHealth === 'DISABLED_POLICY' ? 0 : initialHealth === 'INACTIVE_NO_KEY' ? 0 : 0.75,
  });
}

// Registered WebSocket feeds (all verified FREE public streams)
const websocketRegistry = new Map<string, WebSocketFeedRecord>([
  [
    'BINANCE_VISION_PAXG_WS',
    {
      feedId: 'BINANCE_VISION_PAXG_WS',
      providerId: 'BINANCE_PUBLIC_VISION',
      url: 'wss://data-stream.binance.vision/stream',
      instrumentIdentity: 'PAXG_SPOT_TOKEN',
      classification: 'FREE',
      status: 'REGISTERED',
      lastHeartbeatIso: null,
      messagesReceived: 0,
    },
  ],
  [
    'BYBIT_LINEAR_BTC_WS',
    {
      feedId: 'BYBIT_LINEAR_BTC_WS',
      providerId: 'OKX_BYBIT_PUBLIC_EXCHANGES',
      url: 'wss://stream.bybit.com/v5/public/linear',
      instrumentIdentity: 'BTC_PERP_LINEAR',
      classification: 'FREE',
      status: 'REGISTERED',
      lastHeartbeatIso: null,
      messagesReceived: 0,
    },
  ],
]);

// Shared response cache + in-flight request deduplication
interface CachedRegistryResponse {
  storedAtMs: number;
  ttlMs: number;
  status: number;
  contentType: string;
  bodyText: string;
  provenance: FreeFetchProvenance;
}
const sharedResponseCache = new Map<string, CachedRegistryResponse>();
const inFlightRequests = new Map<string, Promise<{ status: number; contentType: string; bodyText: string; provenance: FreeFetchProvenance }>>();

let totalGlobalPolicyBlocks = 0;

function rollQuotaWindows(st: ProviderRuntimeHealthState, nowMs: number): void {
  if (nowMs - st.minuteWindowStartMs >= 60_000) {
    st.requestsUsedMinute = 0;
    st.minuteWindowStartMs = nowMs;
  }
  const today = todayKeyUtc();
  if (st.dayWindowKey !== today) {
    st.requestsUsedDay = 0;
    st.dayWindowKey = today;
  }
}

/**
 * Strictly enforces FREE_ONLY_DATA_POLICY before ANY outbound market-data request.
 */
export function authorizeProviderRequest(
  providerId: string,
  urlStr: string,
  options?: { isFallbackAttempt?: boolean }
): { def: FreeMarketProviderDefinition; health: ProviderRuntimeHealthState; parsedUrl: URL } {
  const def = providerById.get(providerId);
  if (!def) {
    totalGlobalPolicyBlocks++;
    throw new FreeOnlyPolicyViolationError(
      'BLOCKED_UNKNOWN_PROVIDER',
      providerId,
      'UNKNOWN',
      `FREE_ONLY_MODE blocked unknown/unregistered provider "${providerId}".`
    );
  }

  const health = runtimeHealthById.get(providerId)!;
  const nowMs = Date.now();
  rollQuotaWindows(health, nowMs);

  // 1. Policy classification enforcement (NEVER bypassable)
  if (def.classification === 'PAID' && !FREE_ONLY_DATA_POLICY.ALLOW_PAID_APIS) {
    health.paidOrPolicyBlockedCount++;
    totalGlobalPolicyBlocks++;
    health.connectionHealth = 'DISABLED_POLICY';
    health.lastErrorReason = `Blocked by FREE_ONLY_MODE (${options?.isFallbackAttempt ? 'PAID_FALLBACK' : 'PAID_API'})`;
    throw new FreeOnlyPolicyViolationError(
      options?.isFallbackAttempt ? 'BLOCKED_PAID_FALLBACK' : 'BLOCKED_PAID_API',
      providerId,
      'PAID',
      `FREE_ONLY_MODE blocked ${options?.isFallbackAttempt ? 'paid fallback' : 'paid provider'} "${def.providerName}".`
    );
  }
  if (def.classification === 'TRIAL-ONLY' && !FREE_ONLY_DATA_POLICY.ALLOW_TRIAL_SUBSCRIPTIONS) {
    health.paidOrPolicyBlockedCount++;
    totalGlobalPolicyBlocks++;
    health.connectionHealth = 'DISABLED_POLICY';
    health.lastErrorReason = 'Blocked by ALLOW_TRIAL_SUBSCRIPTIONS = false';
    throw new FreeOnlyPolicyViolationError(
      'BLOCKED_TRIAL_PROVIDER',
      providerId,
      'TRIAL-ONLY',
      `FREE_ONLY_MODE blocked trial-only provider "${def.providerName}".`
    );
  }
  if (def.classification === 'UNKNOWN' && !FREE_ONLY_DATA_POLICY.ALLOW_UNVERIFIED_PROVIDERS) {
    health.paidOrPolicyBlockedCount++;
    totalGlobalPolicyBlocks++;
    health.connectionHealth = 'DISABLED_POLICY';
    health.lastErrorReason = 'Blocked by ALLOW_UNVERIFIED_PROVIDERS = false';
    throw new FreeOnlyPolicyViolationError(
      'BLOCKED_UNKNOWN_PROVIDER',
      providerId,
      'UNKNOWN',
      `FREE_ONLY_MODE blocked unverified/unknown provider "${def.providerName}".`
    );
  }

  const effAuth = resolveEffectiveAuthStatus(def);
  if (effAuth === 'AUTHORIZED_KEY_REQUIRED_INACTIVE') {
    health.connectionHealth = 'INACTIVE_NO_KEY';
    throw new FreeOnlyPolicyViolationError(
      'PROVIDER_KEY_NOT_CONFIGURED',
      providerId,
      def.classification,
      `Free-tier provider "${def.providerName}" requires optional free env key ${def.requiredEnvKey}.`
    );
  }

  // 2. Host + Path prefix allowlist verification (prevents SSRF & accidental paid endpoints on free-tier hosts!)
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlStr);
  } catch {
    health.paidOrPolicyBlockedCount++;
    totalGlobalPolicyBlocks++;
    throw new FreeOnlyPolicyViolationError(
      'BLOCKED_UNALLOWLISTED_URL',
      providerId,
      def.classification,
      `Malformed outbound URL rejected for provider "${providerId}".`
    );
  }

  if (parsedUrl.protocol !== 'https:' || !def.allowedHosts.includes(parsedUrl.hostname)) {
    health.paidOrPolicyBlockedCount++;
    totalGlobalPolicyBlocks++;
    throw new FreeOnlyPolicyViolationError(
      'BLOCKED_UNALLOWLISTED_URL',
      providerId,
      def.classification,
      `Host "${parsedUrl.hostname}" is not allowlisted for authorized free provider "${providerId}".`
    );
  }

  const pathOk = def.allowedPathPrefixes.some((prefix) => parsedUrl.pathname.startsWith(prefix));
  if (!pathOk) {
    health.paidOrPolicyBlockedCount++;
    totalGlobalPolicyBlocks++;
    throw new FreeOnlyPolicyViolationError(
      'BLOCKED_UNALLOWLISTED_URL',
      providerId,
      def.classification,
      `Endpoint path "${parsedUrl.pathname}" is NOT in verified free entitlement paths for "${providerId}".`
    );
  }

  // 3. Circuit breaker check
  if (health.circuitBreakerOpenUntilMs !== null) {
    if (nowMs < health.circuitBreakerOpenUntilMs) {
      health.connectionHealth = 'CIRCUIT_OPEN';
      throw new FreeOnlyPolicyViolationError(
        'CIRCUIT_BREAKER_OPEN',
        providerId,
        def.classification,
        `Circuit breaker OPEN for "${providerId}" until ${new Date(health.circuitBreakerOpenUntilMs).toISOString()}.`
      );
    }
    health.circuitBreakerOpenUntilMs = null;
    health.consecutiveFailures = 0;
  }

  // 4. Quota guard (minute & daily free allowances)
  if (
    health.requestsUsedMinute >= def.freeQuota.requestsPerMinute ||
    health.requestsUsedDay >= def.freeQuota.requestsPerDay
  ) {
    health.connectionHealth = 'QUOTA_EXHAUSTED';
    health.lastErrorReason = `Free quota exhausted (${health.requestsUsedMinute}/${def.freeQuota.requestsPerMinute} min, ${health.requestsUsedDay}/${def.freeQuota.requestsPerDay} day)`;
    throw new FreeOnlyPolicyViolationError(
      'FREE_QUOTA_EXHAUSTED',
      providerId,
      def.classification,
      `Free quota exhausted for "${def.providerName}". Never upgrading to paid tier.`
    );
  }

  return { def, health, parsedUrl };
}

/**
 * Helper to look up providerId for an existing GDF URL (enables clean migration of legacy waterfall modules).
 */
export function resolveAuthorizedProviderIdForUrl(urlStr: string): string | null {
  try {
    const parsed = new URL(urlStr);
    for (const def of PROVIDER_DEFINITIONS) {
      if (
        def.allowedHosts.includes(parsed.hostname) &&
        def.allowedPathPrefixes.some((p) => parsed.pathname.startsWith(p))
      ) {
        return def.providerId;
      }
    }
    // Check known blocked domains explicitly so policy violations are accurately attributed
    if (parsed.hostname.includes('cmegroup.com')) return 'CME_DIRECT_FUTURES_OPTIONS_PAID';
    if (parsed.hostname.includes('theocc.com')) return 'OCC_PUBLIC_MDAPI_BLOCKED';
    if (parsed.hostname.includes('polygon.io')) return 'POLYGON_OPRA_PAID_BLOCKED';
    if (parsed.hostname.includes('eodhd.com')) return 'EODHD_TRIAL_BLOCKED';
    if (parsed.hostname.includes('tradier.com')) return 'TRADIER_ACCOUNT_GATED_BLOCKED';
    if (parsed.hostname.includes('mboum.com')) return 'MBOUM_PAID_OPTIONS_BLOCKED';
    return null;
  } catch {
    return null;
  }
}

export interface AuthorizedFreeFetchParams {
  providerId: string;
  url: string;
  init?: RequestInit;
  timeoutMs?: number;
  cacheTtlMs?: number;
  cacheKey?: string;
  maxRetries?: number;
  isFallbackAttempt?: boolean;
  bypassCache?: boolean;
}

export interface AuthorizedFreeFetchResult {
  ok: boolean;
  status: number;
  contentType: string;
  bodyText: string;
  headers?: Record<string, string>;
  provenance: FreeFetchProvenance;
}

/**
 * Centralized Free-Only HTTP Fetcher:
 * - Enforces Free-Only Policy + Host/Path Allowlist + Quota + Circuit Breaker
 * - Shared caching & in-flight request deduplication
 * - Exponential backoff retry on 429 / 5xx / transient timeouts
 */
export async function authorizedFreeFetch(
  params: AuthorizedFreeFetchParams
): Promise<AuthorizedFreeFetchResult> {
  const { def, health, parsedUrl } = authorizeProviderRequest(params.providerId, params.url, {
    isFallbackAttempt: params.isFallbackAttempt,
  });

  const cacheKey = params.cacheKey ?? `${params.providerId}::${parsedUrl.toString()}`;
  const cacheTtlMs = params.cacheTtlMs ?? 0;
  const nowMs = Date.now();

  // Shared cache hit
  if (!params.bypassCache && cacheTtlMs > 0) {
    const cached = sharedResponseCache.get(cacheKey);
    if (cached && nowMs - cached.storedAtMs < cached.ttlMs) {
      health.cacheHits++;
      return {
        ok: cached.status >= 200 && cached.status < 300,
        status: cached.status,
        contentType: cached.contentType,
        bodyText: cached.bodyText,
        provenance: { ...cached.provenance, fromCache: true, deduplicated: false },
      };
    }
  }

  // In-flight deduplication (only for GET requests without custom body)
  const method = (params.init?.method || 'GET').toUpperCase();
  if (method === 'GET' && inFlightRequests.has(cacheKey)) {
    health.deduplicatedRequests++;
    const shared = await inFlightRequests.get(cacheKey)!;
    return {
      ok: shared.status >= 200 && shared.status < 300,
      status: shared.status,
      contentType: shared.contentType,
      bodyText: shared.bodyText,
      provenance: { ...shared.provenance, deduplicated: true },
    };
  }

  const maxRetries = Math.max(0, Math.min(2, params.maxRetries ?? 1));
  const timeoutMs = Math.max(1500, Math.min(12000, params.timeoutMs ?? 6000));

  const execPromise = (async () => {
    let lastStatus = 0;
    let lastContentType = '';
    let lastBody = '';
    let lastErrMsg = '';
    const startMs = Date.now();

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const attemptNow = Date.now();
      rollQuotaWindows(health, attemptNow);
      if (
        health.requestsUsedMinute >= def.freeQuota.requestsPerMinute ||
        health.requestsUsedDay >= def.freeQuota.requestsPerDay
      ) {
        health.connectionHealth = 'QUOTA_EXHAUSTED';
        throw new FreeOnlyPolicyViolationError(
          'FREE_QUOTA_EXHAUSTED',
          def.providerId,
          def.classification,
          `Free quota exhausted during retry for "${def.providerName}".`
        );
      }

      health.requestsUsedMinute++;
      health.requestsUsedDay++;
      health.lastAttemptAtIso = new Date(attemptNow).toISOString();

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const resp = await fetch(parsedUrl.toString(), {
          ...params.init,
          signal: ac.signal,
          headers: {
            'User-Agent': 'GDF-Research-Platform/2.0 (Free-Only Academic Quantitative Engine)',
            ...(params.init?.headers || {}),
          },
        });
        lastStatus = resp.status;
        lastContentType = resp.headers.get('content-type') || '';
        lastBody = await resp.text();
        const latencyMs = Date.now() - startMs;
        const fetchedAtIso = new Date().toISOString();

        if (resp.ok || (resp.status >= 200 && resp.status < 400)) {
          health.consecutiveFailures = 0;
          health.circuitBreakerOpenUntilMs = null;
          health.lastSuccessAtIso = fetchedAtIso;
          health.lastHttpStatus = resp.status;
          health.lastLatencyMs = latencyMs;
          health.lastErrorReason = null;
          health.connectionHealth = 'HEALTHY';
          health.dataQualityScore = def.delayClass === 'REAL_TIME_PUBLIC' ? 0.95 : 0.85;

          const provenance: FreeFetchProvenance = {
            providerId: def.providerId,
            providerName: def.providerName,
            classification: def.classification,
            delayClass: def.delayClass,
            delayDisclosure: def.delayDisclosure,
            endpointUrl: parsedUrl.toString(),
            fetchedAtIso,
            httpStatus: resp.status,
            latencyMs,
            fromCache: false,
            deduplicated: false,
          };

          if (cacheTtlMs > 0 && resp.status >= 200 && resp.status < 300) {
            sharedResponseCache.set(cacheKey, {
              storedAtMs: Date.now(),
              ttlMs: cacheTtlMs,
              status: resp.status,
              contentType: lastContentType,
              bodyText: lastBody,
              provenance,
            });
          }

          return { status: resp.status, contentType: lastContentType, bodyText: lastBody, provenance };
        }

        // Retryable status codes: 429 or 5xx
        lastErrMsg = `HTTP ${resp.status}`;
        if ((resp.status === 429 || resp.status >= 500) && attempt < maxRetries) {
          const backoffMs = Math.min(1800, 300 * Math.pow(2, attempt));
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
        break;
      } catch (err: any) {
        lastErrMsg = err?.name === 'AbortError' ? `Timeout (${timeoutMs}ms)` : err?.message || 'Network error';
        if (attempt < maxRetries) {
          const backoffMs = Math.min(1500, 250 * Math.pow(2, attempt));
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
      } finally {
        clearTimeout(timer);
      }
    }

    // Failure path: update health & circuit breaker
    health.consecutiveFailures++;
    health.lastHttpStatus = lastStatus || null;
    health.lastLatencyMs = Date.now() - startMs;
    health.lastErrorReason = lastErrMsg || `HTTP ${lastStatus}`;
    if (health.consecutiveFailures >= 4) {
      health.circuitBreakerOpenUntilMs = Date.now() + 60_000;
      health.connectionHealth = 'CIRCUIT_OPEN';
      health.dataQualityScore = 0.1;
    } else {
      health.connectionHealth = 'DEGRADED';
      health.dataQualityScore = Math.max(0.2, health.dataQualityScore - 0.15);
    }

    const provenance: FreeFetchProvenance = {
      providerId: def.providerId,
      providerName: def.providerName,
      classification: def.classification,
      delayClass: def.delayClass,
      delayDisclosure: def.delayDisclosure,
      endpointUrl: parsedUrl.toString(),
      fetchedAtIso: new Date().toISOString(),
      httpStatus: lastStatus || null,
      latencyMs: Date.now() - startMs,
      fromCache: false,
      deduplicated: false,
    };
    return { status: lastStatus, contentType: lastContentType, bodyText: lastBody, provenance };
  })();

  if (method === 'GET') {
    inFlightRequests.set(cacheKey, execPromise);
  }
  try {
    const out = await execPromise;
    return {
      ok: out.status >= 200 && out.status < 300,
      status: out.status,
      contentType: out.contentType,
      bodyText: out.bodyText,
      provenance: out.provenance,
    };
  } finally {
    inFlightRequests.delete(cacheKey);
  }
}

export interface FailoverAttemptLog {
  providerId: string;
  url: string;
  outcome: 'SUCCESS' | 'FAILED_HTTP' | 'BLOCKED_POLICY' | 'QUOTA_EXHAUSTED' | 'CIRCUIT_OPEN' | 'ERROR';
  httpStatus: number | null;
  detail: string;
}

/**
 * Automatic failover strictly across authorized FREE sources ONLY.
 * Explicitly blocks & records any PAID / TRIAL-ONLY / UNKNOWN fallback candidates.
 * Returns status: 'DATA_UNAVAILABLE' when all authorized free sources fail (zero fabricated data!).
 */
export async function executeAuthorizedFreeFailover<T>(params: {
  candidates: {
    providerId: string;
    url: string;
    cacheTtlMs?: number;
    timeoutMs?: number;
    parse: (bodyText: string, status: number) => T | null;
  }[];
}): Promise<
  | { ok: true; status: 'OK'; data: T; provenance: FreeFetchProvenance; attempts: FailoverAttemptLog[] }
  | { ok: false; status: 'DATA_UNAVAILABLE'; data: null; provenance: null; attempts: FailoverAttemptLog[] }
> {
  const attempts: FailoverAttemptLog[] = [];

  for (let i = 0; i < params.candidates.length; i++) {
    const cand = params.candidates[i];
    const isFallbackAttempt = i > 0;
    try {
      const res = await authorizedFreeFetch({
        providerId: cand.providerId,
        url: cand.url,
        cacheTtlMs: cand.cacheTtlMs ?? 60_000,
        timeoutMs: cand.timeoutMs ?? 5500,
        maxRetries: 1,
        isFallbackAttempt,
      });

      if (!res.ok) {
        attempts.push({
          providerId: cand.providerId,
          url: cand.url,
          outcome: 'FAILED_HTTP',
          httpStatus: res.status || null,
          detail: `HTTP ${res.status || 'ERR'}`,
        });
        continue;
      }

      const parsed = cand.parse(res.bodyText, res.status);
      if (parsed !== null) {
        attempts.push({
          providerId: cand.providerId,
          url: cand.url,
          outcome: 'SUCCESS',
          httpStatus: res.status,
          detail: res.provenance.fromCache ? 'Served from shared free cache' : 'Live authorized free fetch',
        });
        return { ok: true, status: 'OK', data: parsed, provenance: res.provenance, attempts };
      }

      attempts.push({
        providerId: cand.providerId,
        url: cand.url,
        outcome: 'ERROR',
        httpStatus: res.status,
        detail: 'Parser returned null (invalid/empty payload)',
      });
    } catch (err: any) {
      if (err instanceof FreeOnlyPolicyViolationError) {
        attempts.push({
          providerId: cand.providerId,
          url: cand.url,
          outcome:
            err.code === 'FREE_QUOTA_EXHAUSTED'
              ? 'QUOTA_EXHAUSTED'
              : err.code === 'CIRCUIT_BREAKER_OPEN'
              ? 'CIRCUIT_OPEN'
              : 'BLOCKED_POLICY',
          httpStatus: null,
          detail: `${err.code}: ${err.message}`,
        });
      } else {
        attempts.push({
          providerId: cand.providerId,
          url: cand.url,
          outcome: 'ERROR',
          httpStatus: null,
          detail: err?.message || 'Unexpected error',
        });
      }
    }
  }

  return { ok: false, status: 'DATA_UNAVAILABLE', data: null, provenance: null, attempts };
}

/**
 * Records health telemetry for legacy GDF modules calling verified public endpoints
 * so the centralized Data Sources & Free API Control Panel reflects 100% of live traffic.
 */
export function recordRegistryObservedCall(params: {
  url: string;
  ok: boolean;
  httpStatus: number | null;
  latencyMs?: number;
  errorReason?: string | null;
}): void {
  const providerId = resolveAuthorizedProviderIdForUrl(params.url);
  if (!providerId) return;
  const st = runtimeHealthById.get(providerId);
  const def = providerById.get(providerId);
  if (!st || !def) return;
  const nowMs = Date.now();
  rollQuotaWindows(st, nowMs);
  st.requestsUsedMinute++;
  st.requestsUsedDay++;
  st.lastAttemptAtIso = new Date(nowMs).toISOString();
  st.lastHttpStatus = params.httpStatus;
  if (params.latencyMs !== undefined) st.lastLatencyMs = params.latencyMs;
  if (params.ok) {
    st.lastSuccessAtIso = st.lastAttemptAtIso;
    st.consecutiveFailures = 0;
    st.lastErrorReason = null;
    st.connectionHealth = 'HEALTHY';
    st.dataQualityScore = def.delayClass === 'REAL_TIME_PUBLIC' ? 0.95 : 0.85;
  } else {
    st.consecutiveFailures++;
    st.lastErrorReason = params.errorReason || `HTTP ${params.httpStatus ?? 'ERR'}`;
    st.connectionHealth = st.consecutiveFailures >= 4 ? 'CIRCUIT_OPEN' : 'DEGRADED';
  }
}

export function updateWebSocketFeedHealth(
  feedId: string,
  status: WebSocketFeedRecord['status'],
  incrementMessages: number = 0
): void {
  const rec = websocketRegistry.get(feedId);
  if (!rec) return;
  rec.status = status;
  rec.lastHeartbeatIso = new Date().toISOString();
  rec.messagesReceived += incrementMessages;
}

export function validateWebSocketUrlAgainstFreePolicy(providerId: string, wsUrl: string): boolean {
  const def = providerById.get(providerId);
  if (!def || def.classification === 'PAID' || def.classification === 'TRIAL-ONLY' || def.classification === 'UNKNOWN') {
    totalGlobalPolicyBlocks++;
    return false;
  }
  try {
    const parsed = new URL(wsUrl);
    return parsed.protocol === 'wss:';
  } catch {
    return false;
  }
}

/**
 * Deterministic test helper to simulate quota exhaustion on a provider without leaking outside tests.
 */
export function setProviderQuotaUsageForTest(providerId: string, usedDay: number, usedMinute: number = 0): void {
  const st = runtimeHealthById.get(providerId);
  if (!st) return;
  st.requestsUsedDay = usedDay;
  st.requestsUsedMinute = usedMinute;
  st.dayWindowKey = todayKeyUtc();
  st.minuteWindowStartMs = Date.now();
  if (usedDay === 0 && usedMinute === 0 && st.connectionHealth === 'QUOTA_EXHAUSTED') {
    st.connectionHealth = 'UNPROBED';
    st.lastErrorReason = null;
  }
}

export function getFreeProviderDefinition(providerId: string): FreeMarketProviderDefinition | null {
  return providerById.get(providerId) ?? null;
}

export function getAllProviderDefinitions(): FreeMarketProviderDefinition[] {
  return [...PROVIDER_DEFINITIONS];
}

export interface ControlPanelProviderRow {
  providerId: string;
  providerName: string;
  categories: ProviderMarketCategory[];
  classification: ProviderAccessClassification;
  authorizationStatus: ProviderAuthorizationStatus;
  exactEndpoints: string[];
  authRequirement: string;
  quotaLimitMinute: number;
  quotaLimitDay: number;
  requestsUsedMinute: number;
  requestsUsedDay: number;
  remainingRequestsMinute: number;
  remainingRequestsDay: number;
  quotaDescription: string;
  lastSuccessAtIso: string | null;
  lastAttemptAtIso: string | null;
  lastHttpStatus: number | null;
  lastLatencyMs: number | null;
  delayClass: ProviderDelayClass;
  delayDisclosure: string;
  connectionHealth: ProviderConnectionHealth;
  active: boolean;
  failureReason: string | null;
  paidEndpointDetectedOrBlocked: boolean;
  paidOrPolicyBlockedCount: number;
  dataQualityScore: number;
  cacheHits: number;
  deduplicatedRequests: number;
  attributionRequired: string;
  auditDispositionNote: string;
}

export function getFreeMarketDataControlPanelSnapshot(categoryFilter?: string) {
  const nowMs = Date.now();
  const normFilter = categoryFilter ? categoryFilter.trim().toUpperCase() : 'ALL';

  const allRows: ControlPanelProviderRow[] = PROVIDER_DEFINITIONS.map((def) => {
    const st = runtimeHealthById.get(def.providerId)!;
    rollQuotaWindows(st, nowMs);
    const effAuth = resolveEffectiveAuthStatus(def);
    const active = effAuth === 'AUTHORIZED_ACTIVE';
    const paidOrBlocked =
      effAuth === 'BLOCKED_PAID' || effAuth === 'BLOCKED_TRIAL' || effAuth === 'BLOCKED_UNKNOWN';

    return {
      providerId: def.providerId,
      providerName: def.providerName,
      categories: def.categories,
      classification: def.classification,
      authorizationStatus: effAuth,
      exactEndpoints: def.exactEndpoints,
      authRequirement: def.authRequirement,
      quotaLimitMinute: def.freeQuota.requestsPerMinute,
      quotaLimitDay: def.freeQuota.requestsPerDay,
      requestsUsedMinute: st.requestsUsedMinute,
      requestsUsedDay: st.requestsUsedDay,
      remainingRequestsMinute: Math.max(0, def.freeQuota.requestsPerMinute - st.requestsUsedMinute),
      remainingRequestsDay: Math.max(0, def.freeQuota.requestsPerDay - st.requestsUsedDay),
      quotaDescription: def.freeQuota.description,
      lastSuccessAtIso: st.lastSuccessAtIso,
      lastAttemptAtIso: st.lastAttemptAtIso,
      lastHttpStatus: st.lastHttpStatus,
      lastLatencyMs: st.lastLatencyMs,
      delayClass: def.delayClass,
      delayDisclosure: def.delayDisclosure,
      connectionHealth: st.connectionHealth,
      active,
      failureReason: st.lastErrorReason,
      paidEndpointDetectedOrBlocked: paidOrBlocked,
      paidOrPolicyBlockedCount: st.paidOrPolicyBlockedCount,
      dataQualityScore: parseFloat(st.dataQualityScore.toFixed(2)),
      cacheHits: st.cacheHits,
      deduplicatedRequests: st.deduplicatedRequests,
      attributionRequired: def.attributionRequired,
      auditDispositionNote: def.auditDispositionNote,
    };
  });

  const filtered =
    normFilter === 'ALL' || !normFilter
      ? allRows
      : allRows.filter((r) => r.categories.includes(normFilter as ProviderMarketCategory));

  return {
    generatedAtIso: new Date(nowMs).toISOString(),
    policy: FREE_ONLY_DATA_POLICY,
    summary: {
      totalRegisteredProviders: allRows.length,
      authorizedActiveCount: allRows.filter((r) => r.authorizationStatus === 'AUTHORIZED_ACTIVE').length,
      authorizedKeyRequiredInactiveCount: allRows.filter(
        (r) => r.authorizationStatus === 'AUTHORIZED_KEY_REQUIRED_INACTIVE'
      ).length,
      blockedPaidCount: allRows.filter((r) => r.authorizationStatus === 'BLOCKED_PAID').length,
      blockedTrialCount: allRows.filter((r) => r.authorizationStatus === 'BLOCKED_TRIAL').length,
      blockedUnknownCount: allRows.filter((r) => r.authorizationStatus === 'BLOCKED_UNKNOWN').length,
      healthyActiveCount: allRows.filter((r) => r.connectionHealth === 'HEALTHY').length,
      totalGlobalPolicyBlocks,
      sharedCacheEntriesCount: sharedResponseCache.size,
    },
    disabledPaidOrBlockedDependencies: allRows
      .filter((r) => r.paidEndpointDetectedOrBlocked)
      .map((r) => ({
        providerId: r.providerId,
        providerName: r.providerName,
        classification: r.classification,
        authorizationStatus: r.authorizationStatus,
        note: r.auditDispositionNote,
      })),
    websocketFeeds: Array.from(websocketRegistry.values()),
    categoryFilter: normFilter,
    providers: filtered,
  };
}
