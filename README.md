# AI TRADER

A free, mobile-first BTC/USD market dashboard powered by live public Coinbase Exchange data. It calculates RSI (14) and EMA (9/21) from completed market candles and applies a disclosed, deterministic rule to display HIGHER, LOWER, or NO TRADE. Signals are technical-indicator summaries, not predictions or financial advice.

## Run locally

Open `index.html` in a modern browser, or serve this directory with any static HTTP server. The app has no build step, dependencies, API key, or paid service requirement. A network connection is required for live prices and indicators.

## Data and signal rules

- Live quote: Coinbase Exchange `BTC-USD` ticker; candles: public `BTC-USD` candle endpoint.
- Available candle intervals: 1m, 5m, 15m, and 1h.
- Indicators use completed candles only; the live quote remains current between candle closes.
- HIGHER: EMA(9) is above EMA(21) and RSI(14) is at least 55.
- LOWER: EMA(9) is below EMA(21) and RSI(14) is at most 45.
- Otherwise, or when there is insufficient fresh data, the result is NO TRADE.

This rule describes current indicator alignment. It does not estimate the probability or direction of future prices.

## Demo tracking

Demo trades are created only when you tap **Log demo trade**. They are virtual $100 positions, use the selected timeframe as the holding period, and are settled against the next live BTC/USD quote observed after expiry. Results exclude fees and slippage. History and demo results are stored in this browser using local storage; they are not sent to an account or exchange.

Coinbase API availability, connectivity, rate limits, and market conditions may affect the displayed data. When fresh data is unavailable, the app reports the error and does not invent a quote or signal.
