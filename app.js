"use strict";

const API_ROOT = "https://api.exchange.coinbase.com";
const REFRESH_MS = 15_000;
const HISTORY_LIMIT = 40;
const DEMO_NOTIONAL = 100;
const STARTING_BALANCE = 10_000;
const TIMEFRAMES = {
  "1m": { seconds: 60, label: "1 minute" },
  "2m": {seconds: 120, label: "2 minutes"},
  "5m": { seconds: 300, label: "5 minutes" },
  "15m": { seconds: 900, label: "15 minutes" },
  "1h": { seconds: 3600, label: "1 hour" }
};

const $ = (selector) => document.querySelector(selector);
const elements = {
  price: $("#price-value"),
  change: $("#change-value"),
  updated: $("#updated-at"),
  dataMessage: $("#data-message"),
  dataDot: $(".data-dot"),
  connection: $("#connection-label"),
  liveDot: $("#live-dot"),
  signal: $("#signal-pill"),
  signalDescription: $("#signal-description"),
  logTrade: $("#log-trade"),
  rsi: $("#rsi-value"),
  rsiState: $("#rsi-state"),
  rsiMarker: $("#rsi-marker"),
  ema: $("#ema-reading"),
  emaState: $("#ema-state"),
  chart: $("#price-chart"),
  chartInterval: $("#chart-interval"),
  signalHistory: $("#signal-history"),
  signalCount: $("#signal-count"),
  balance: $("#demo-balance"),
  closedTrades: $("#closed-trades"),
  winRate: $("#win-rate"),
  openTrades: $("#open-trades"),
  demoHistory: $("#demo-history")
};

let selectedTimeframe = "1m";
let latestTicker = null;
let latestAnalysis = null;
let signalLog = readStorage("ai-trader-signals", []);
let demoLog = readStorage("ai-trader-demo", { balance: STARTING_BALANCE, trades: [] });
let requestInProgress = false;
let queuedRefresh = false;

if (!Array.isArray(signalLog)) signalLog = [];
if (!demoLog || typeof demoLog !== "object" || !Array.isArray(demoLog.trades)) {
  demoLog = { balance: STARTING_BALANCE, trades: [] };
}
if (!Number.isFinite(Number(demoLog.balance))) demoLog.balance = STARTING_BALANCE;

function readStorage(key, fallback) {
  try {
    const stored = localStorage.getItem(key);
    return stored ? JSON.parse(stored) : fallback;
  } catch (error) {
    console.error(`Unable to read ${key} from local storage.`, error);
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (error) {
    console.error(`Unable to save ${key} to local storage.`, error);
    elements.dataMessage.textContent = "Browser storage is unavailable; history may not persist.";
    return false;
  }
}

function formatPrice(value, digits = 2) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  }).format(value);
}

function formatSignedUsd(value) {
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}${formatPrice(Math.abs(value))}`;
}

function formatTime(timestamp) {
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(timestamp);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function setConnection(state, message) {
  elements.connection.textContent = state === "online" ? "Live" : state === "offline" ? "Offline" : "Connecting";
  elements.liveDot.className = `live-dot ${state}`;
  elements.dataMessage.textContent = message;
  elements.dataDot.className = `data-dot ${state === "online" ? "fresh" : state === "offline" ? "stale" : ""}`;
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Market data request failed (${response.status}).`);
    return await response.json();
  } finally {
    window.clearTimeout(timeout);
  }
}

function calculateEma(values, period) {
  if (values.length < period) return [];
  const multiplier = 2 / (period + 1);
  const result = Array(values.length).fill(null);
  let average = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  result[period - 1] = average;
  for (let index = period; index < values.length; index += 1) {
    average = values[index] * multiplier + average * (1 - multiplier);
    result[index] = average;
  }
  return result;
}

function calculateRsi(values, period = 14) {
  if (values.length <= period) return null;
  let gains = 0;
  let losses = 0;
  for (let index = 1; index <= period; index += 1) {
    const difference = values[index] - values[index - 1];
    gains += Math.max(0, difference);
    losses += Math.max(0, -difference);
  }
  let averageGain = gains / period;
  let averageLoss = losses / period;
  for (let index = period + 1; index < values.length; index += 1) {
    const difference = values[index] - values[index - 1];
    averageGain = (averageGain * (period - 1) + Math.max(0, difference)) / period;
    averageLoss = (averageLoss * (period - 1) + Math.max(0, -difference)) / period;
  }
  if (averageLoss === 0) return averageGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + averageGain / averageLoss);
}

function evaluateSignal(rsi, ema9, ema21, candles) {
  if (candles.length < 26 || rsi === null || !Number.isFinite(ema9) || !Number.isFinite(ema21)) {
    return { signal: "NO TRADE", reason: "Waiting for at least 26 completed candles." };
  }
  if (ema9 > ema21 && rsi >= 55) {
    return { signal: "HIGHER", reason: "EMA 9 is above EMA 21 and RSI is at least 55." };
  }
  if (ema9 < ema21 && rsi <= 45) {
    return { signal: "LOWER", reason: "EMA 9 is below EMA 21 and RSI is at most 45." };
  }
  return { signal: "NO TRADE", reason: "RSI and EMA do not meet the signal thresholds." };
}

function analyzeCandles(candles) {
  const closes = candles.map((candle) => candle.close);
  const ema9 = calculateEma(closes, 9);
  const ema21 = calculateEma(closes, 21);
  const rsi = calculateRsi(closes);
  const lastIndex = closes.length - 1;
  const latestEma9 = ema9[lastIndex];
  const latestEma21 = ema21[lastIndex];
  return {
    candles,
    rsi,
    ema9,
    ema21,
    currentEma9: latestEma9,
    currentEma21: latestEma21,
    ...evaluateSignal(rsi, latestEma9, latestEma21, candles)
  };
}
 function aggregateTwoMinuteCandles(candles) {
  const groups = new Map();

  for (const candle of candles) {
    const bucketTime = Math.floor(candle.time / 120) * 120;

    if (!groups.has(bucketTime)) {
      groups.set(bucketTime, []);
    }

    groups.get(bucketTime).push(candle);
  }

  const now = Math.floor(Date.now() / 1000);

  return [...groups.entries()]
    .filter(([time, group]) =>
      time + 120 <= now &&
      group.length === 2 &&
      group.some(c => c.time === time) &&
      group.some(c => c.time === time + 60)
    )
    .map(([time, group]) => ({
      time,
      open: group[0].open,
      high: Math.max(...group.map(c => c.high)),
      low: Math.min(...group.map(c => c.low)),
      close: group[1].close,
      volume: group.reduce((sum, c) => sum + c.volume, 0)
    }))
    .sort((a, b) => a.time - b.time);
}
  const groups = new Map();

  for (const candle of candles) {
    const bucketTime = Math.floor(candle.time / 120) * 120;

    if (!groups.has(bucketTime)) {
      groups.set(bucketTime, {
        time: bucketTime,
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume
      });
    } else {
      const group = groups.get(bucketTime);
      group.high = Math.max(group.high, candle.high);
      group.low = Math.min(group.low, candle.low);
      group.close = candle.close;
      group.volume += candle.volume;
    }
  }

  const now = Math.floor(Date.now() / 1000);

  return [...groups.values()]
    .filter(candle => candle.time + 120 <= now)
    .sort((a, b) => a.time - b.time);
}
function normalizeCandles(payload, intervalSeconds) {
  if (!Array.isArray(payload)) throw new Error("The exchange returned invalid candle data.");
  const nowSeconds = Math.floor(Date.now() / 1000);
  const candles = payload
    .map((row) => ({
      time: Number(row[0]),
      low: Number(row[1]),
      high: Number(row[2]),
      open: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5])
    }))
    .filter((candle) =>
      Number.isFinite(candle.time) &&
      Number.isFinite(candle.close) &&
      candle.close > 0 &&
      candle.time + intervalSeconds <= nowSeconds
    )
    .sort((left, right) => left.time - right.time);
  const unique = new Map(candles.map((candle) => [candle.time, candle]));
  return [...unique.values()];
}

function drawChart(analysis) {
  const svg = elements.chart;
  const candles = analysis?.candles ?? [];
  if (candles.length < 2) {
    svg.innerHTML = '<text x="50%" y="50%" text-anchor="middle" class="chart-placeholder">Not enough completed market candles yet</text>';
    return;
  }

  const width = 760;
  const height = 250;
  const left = 60;
  const right = 744;
  const top = 13;
  const bottom = 217;
  const prices = candles.map((candle) => candle.close);
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const padding = Math.max((high - low) * 0.13, high * 0.00015);
  const min = low - padding;
  const max = high + padding;
  const x = (index) => left + (right - left) * index / (candles.length - 1);
  const y = (price) => bottom - (price - min) / (max - min) * (bottom - top);
  const pricePath = prices.map((price, index) => `${index === 0 ? "M" : "L"}${x(index).toFixed(1)},${y(price).toFixed(1)}`).join(" ");
  const areaPath = `${pricePath} L${right},${bottom} L${left},${bottom} Z`;
  const emaPoints = analysis.ema9
    .map((value, index) => value === null ? null : `${index === 0 || analysis.ema9[index - 1] === null ? "M" : "L"}${x(index).toFixed(1)},${y(value).toFixed(1)}`)
    .filter(Boolean)
    .join(" ");
  const grid = Array.from({ length: 4 }, (_, index) => {
    const fraction = index / 3;
    const yy = top + (bottom - top) * fraction;
    const value = max - (max - min) * fraction;
    return `<line class="chart-grid" x1="${left}" y1="${yy}" x2="${right}" y2="${yy}"></line><text class="chart-label" x="0" y="${yy + 3}">${formatPrice(value, 0)}</text>`;
  }).join("");
  const startLabel = new Date(candles[0].time * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const endLabel = new Date(candles[candles.length - 1].time * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  svg.innerHTML = `<defs><linearGradient id="chart-fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="#d7f45a" stop-opacity=".23"></stop><stop offset="100%" stop-color="#d7f45a" stop-opacity="0"></stop></linearGradient></defs>${grid}<path class="chart-area" d="${areaPath}"></path><path class="ema-line" d="${emaPoints}"></path><path class="chart-line" d="${pricePath}"></path><text class="chart-label" x="${left}" y="242">${startLabel}</text><text class="chart-label" x="${right}" y="242" text-anchor="end">${endLabel}</text>`;
}

function renderIndicators(analysis) {
  const { rsi, currentEma9, currentEma21 } = analysis;
  elements.rsi.textContent = rsi === null ? "—" : rsi.toFixed(1);
  elements.rsiState.textContent = rsi === null ? "Waiting" : rsi >= 70 ? "Overbought" : rsi <= 30 ? "Oversold" : "Neutral";
  if (rsi !== null) elements.rsiMarker.style.left = `${Math.max(1, Math.min(99, rsi))}%`;
  elements.ema.textContent = Number.isFinite(currentEma9) && Number.isFinite(currentEma21)
    ? `${formatPrice(currentEma9)} / ${formatPrice(currentEma21)}`
    : "—";
  elements.emaState.textContent = currentEma9 > currentEma21 ? "Bullish alignment" : currentEma9 < currentEma21 ? "Bearish alignment" : "Waiting";
  elements.signal.textContent = analysis.signal;
  elements.signal.className = `signal-pill ${analysis.signal === "HIGHER" ? "higher" : analysis.signal === "LOWER" ? "lower" : "neutral"}`;
  elements.signalDescription.textContent = analysis.reason;
  elements.logTrade.disabled = !latestTicker || analysis.signal === "NO TRADE";
}

function recordSignal(analysis, timeframe) {
  const lastCandle = analysis.candles[analysis.candles.length - 1];
  if (!lastCandle) return;
  const key = `${timeframe}:${lastCandle.time}`;
  if (signalLog[0]?.key === key) return;
  signalLog.unshift({
    key,
    signal: analysis.signal,
    timeframe,
    rsi: analysis.rsi === null ? null : Number(analysis.rsi.toFixed(1)),
    at: Date.now()
  });
  signalLog = signalLog.slice(0, HISTORY_LIMIT);
  writeStorage("ai-trader-signals", signalLog);
  renderSignalHistory();
}

function renderSignalHistory() {
  elements.signalCount.textContent = String(signalLog.length);
  if (signalLog.length === 0) {
    elements.signalHistory.innerHTML = '<tr><td class="empty-row" colspan="4">No completed candle signals yet.</td></tr>';
    return;
  }
  elements.signalHistory.innerHTML = signalLog.slice(0, 8).map((item) => {
    const kind = item.signal === "HIGHER" ? "higher" : item.signal === "LOWER" ? "lower" : "neutral";
    const signal = ["HIGHER", "LOWER", "NO TRADE"].includes(item.signal) ? item.signal : "NO TRADE";
    const timeframe = Object.hasOwn(TIMEFRAMES, item.timeframe) ? item.timeframe : "—";
    const rsi = Number.isFinite(item.rsi) ? item.rsi.toFixed(1) : "—";
    const at = Number.isFinite(item.at) ? formatTime(item.at) : "—";
    return `<tr><td><span class="table-signal ${kind}">${signal}</span></td><td>${timeframe}</td><td>${rsi}</td><td>${at}</td></tr>`;
  }).join("");
}

function updateTicker(ticker, hourlyCandles) {
  const price = Number(ticker.price);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("The exchange returned an invalid BTC/USD quote.");
  }
  latestTicker = { price, at: Date.now() };
  elements.price.textContent = formatPrice(price);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const targetHour = Math.floor(nowSeconds / 3600) * 3600 - 24 * 3600;
  const referenceCandle = hourlyCandles.reduce((closest, candle) =>
    !closest || Math.abs(candle.time - targetHour) < Math.abs(closest.time - targetHour) ? candle : closest, null);
  if (referenceCandle && Math.abs(referenceCandle.time - targetHour) <= 3600 && referenceCandle.open > 0) {
    const change = (price / referenceCandle.open - 1) * 100;
    elements.change.textContent = `${change > 0 ? "+" : ""}${change.toFixed(2)}%`;
    elements.change.className = `change-value ${change > 0 ? "positive" : change < 0 ? "negative" : ""}`;
  } else {
    elements.change.textContent = "—";
    elements.change.className = "change-value";
  }
  elements.updated.textContent = `Updated ${formatTime(latestTicker.at)}`;
}

async function loadMarket() {
  if (requestInProgress) {
    queuedRefresh = true;
    return;
  }
  requestInProgress = true;
  const timeframe = selectedTimeframe;
  const intervalSeconds = TIMEFRAMES[timeframe].seconds;
  const sourceInterval = timeframe === "2m" ? 60 : intervalSeconds;
  const candlesUrl = `${API_ROOT}/products/BTC-USD/candles?granularity=${sourceInterval}`;
  try {
    const [ticker, candlePayload, hourlyPayload] = await Promise.all([
      fetchJson(`${API_ROOT}/products/BTC-USD/ticker`),
      fetchJson(candlesUrl),
      fetchJson(`${API_ROOT}/products/BTC-USD/candles?granularity=3600`)
    ]);
    if (timeframe !== selectedTimeframe) return;
    const hourlyCandles = normalizeCandles(hourlyPayload, 3600);
    updateTicker(ticker, hourlyCandles);
    const oneMinuteCandles = normalizeCandles(candlePayload, 60);
    const candles = timeframe === "2m"
  ? aggregateTwoMinuteCandles(oneMinuteCandles)
  : oneMinuteCandles;
    latestAnalysis = analyzeCandles(candles);
    renderIndicators(latestAnalysis);
    drawChart(latestAnalysis);
    recordSignal(latestAnalysis, timeframe);
    await settleExpiredTrades(latestTicker.price);
    setConnection("online", `${candles.length} completed candles · refreshes every 15s`);
  } catch (error) {
    console.error("Unable to load current market data.", error);
    setConnection("offline", error.name === "AbortError" ? "Market data request timed out." : error.message || "Live market data is unavailable.");
    elements.logTrade.disabled = true;
    if (!latestAnalysis) {
      elements.signal.textContent = "NO TRADE";
      elements.signalDescription.textContent = "A live candle feed is required before calculating an indicator signal.";
    }
  } finally {
    requestInProgress = false;
    if (queuedRefresh) {
      queuedRefresh = false;
      loadMarket();
    }
  }
}

function renderDemo() {
  const trades = Array.isArray(demoLog.trades) ? demoLog.trades : [];
  const closed = trades.filter((trade) => trade.status !== "OPEN");
  const wins = closed.filter((trade) => trade.status === "WIN").length;
  elements.balance.textContent = formatPrice(Number(demoLog.balance) || STARTING_BALANCE);
  elements.closedTrades.textContent = String(closed.length);
  elements.winRate.textContent = closed.length ? `${Math.round(wins / closed.length * 100)}%` : "—";
  elements.openTrades.textContent = String(trades.filter((trade) => trade.status === "OPEN").length);
  if (trades.length === 0) {
    elements.demoHistory.innerHTML = '<p class="empty-copy">No demo trades yet. Use a signal above to log one.</p>';
    return;
  }
  elements.demoHistory.innerHTML = trades.slice(0, 8).map((trade) => {
    const status = trade.status === "OPEN" ? "open" : trade.status === "WIN" ? "win" : trade.status === "LOSS" ? "loss" : "open";
    const side = ["HIGHER", "LOWER"].includes(trade.side) ? trade.side : "—";
    const timeframe = Object.hasOwn(TIMEFRAMES, trade.timeframe) ? trade.timeframe : "—";
    const createdAt = Number.isFinite(trade.createdAt) ? formatTime(trade.createdAt) : "—";
    const result = trade.status === "OPEN" ? "OPEN" : Number.isFinite(trade.pnl) ? formatSignedUsd(trade.pnl) : "—";
    return `<div class="trade-row"><span>${escapeHtml(side)} · ${escapeHtml(timeframe)}</span><span>${escapeHtml(createdAt)}</span><strong class="trade-result ${status}">${escapeHtml(result)}</strong></div>`;
  }).join("");
}

function createDemoTrade() {
  if (!latestTicker || !latestAnalysis || latestAnalysis.signal === "NO TRADE") return;
  const side = latestAnalysis.signal;
  const trade = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    side,
    timeframe: selectedTimeframe,
    entryPrice: latestTicker.price,
    notional: DEMO_NOTIONAL,
    createdAt: Date.now(),
    expiresAt: Date.now() + TIMEFRAMES[selectedTimeframe].seconds * 1000,
    status: "OPEN",
    pnl: 0
  };
  demoLog.trades.unshift(trade);
  writeStorage("ai-trader-demo", demoLog);
  renderDemo();
}

async function settleExpiredTrades(price) {
  const now = Date.now();
  let changed = false;
  for (const trade of demoLog.trades) {
    if (trade.status !== "OPEN" || trade.expiresAt > now) continue;
    const direction = trade.side === "HIGHER" ? 1 : -1;
    const pnl = trade.notional * direction * (price / trade.entryPrice - 1);
    trade.pnl = Number(pnl.toFixed(2));
    trade.exitPrice = price;
    trade.closedAt = now;
    trade.status = trade.pnl > 0 ? "WIN" : trade.pnl < 0 ? "LOSS" : "FLAT";
    demoLog.balance = Number((demoLog.balance + trade.pnl).toFixed(2));
    changed = true;
  }
  if (changed) {
    writeStorage("ai-trader-demo", demoLog);
    renderDemo();
  }
}

function resetDemo() {
  if (!window.confirm("Reset your local demo balance and trade history?")) return;
  demoLog = { balance: STARTING_BALANCE, trades: [] };
  writeStorage("ai-trader-demo", demoLog);
  renderDemo();
}

function selectTimeframe(timeframe) {
  if (!TIMEFRAMES[timeframe]) return;
  selectedTimeframe = timeframe;
  elements.chartInterval.textContent = TIMEFRAMES[timeframe].label;
  document.querySelectorAll(".timeframe").forEach((button) => {
    const selected = button.dataset.timeframe === timeframe;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  latestAnalysis = null;
  elements.logTrade.disabled = true;
  setConnection("connecting", "Loading selected timeframe…");
  loadMarket();
}

document.querySelectorAll(".timeframe").forEach((button) => {
  button.addEventListener("click", () => selectTimeframe(button.dataset.timeframe));
});
elements.logTrade.addEventListener("click", createDemoTrade);
$("#reset-demo").addEventListener("click", resetDemo);
document.querySelectorAll(".nav-link").forEach((link) => {
  link.addEventListener("click", () => {
    document.querySelectorAll(".nav-link").forEach((item) => item.classList.remove("selected"));
    link.classList.add("selected");
  });
});

renderSignalHistory();
renderDemo();
elements.chartInterval.textContent = TIMEFRAMES[selectedTimeframe].label;
loadMarket();
window.setInterval(loadMarket, REFRESH_MS);
