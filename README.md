# Tapeline

A personal momentum scanner for small and mid cap stocks. It runs on your own computer and opens in your browser.

## What you need

- **Node.js 18 or newer.** Download the LTS version from https://nodejs.org and install it with the default options.

## First time setup

1. Unzip the `tapeline` folder somewhere easy, like your Documents folder.
2. Start it:
   - **Windows:** double-click `start-windows.bat`
   - **Mac:** double-click `start-mac.command`. If macOS blocks it, right-click it, choose Open, then Open again.
   The first start installs what it needs, which takes about a minute.
3. Open **http://localhost:8080** in your browser.

It starts in **demo mode** with made-up tickers, so you can try it straight away. Leave the black window open while you use the scanner. Closing it stops the scanner.

## Switching to live data (Alpaca)

1. Make an account at https://alpaca.markets. In the dashboard, open your **Paper** account and generate API keys.
2. In the tapeline folder, copy `.env.example` and rename the copy to `.env`. Open it in Notepad (Windows) or TextEdit (Mac).
3. Fill in:
   ```
   FEED=alpaca
   ALPACA_KEY=your key
   ALPACA_SECRET=your secret
   ALPACA_FEED=sip
   ```
   - `sip` needs the **Algo Trader Plus** data plan ($99/month). It gives real-time trades from every exchange, which the scanner needs for accurate volume, 10 second candles and alerts.
   - `iex` works on the **free** plan, but only for testing. It updates every 15 seconds and sees only a small share of the volume.
4. Optional: for the float column, get a free key from https://site.financialmodelingprep.com and add `FMP_KEY=your key`.
5. Restart the scanner (close the window and double-click the start file again).

Startup on live data takes a minute or two while it loads the stock list and 30 day average volumes.

Best time to start it: before 9:00 AM UK time, to catch premarket gappers. The US regular session runs 2:30 PM to 9:00 PM UK time. If you leave it running overnight, it resets itself at 4:00 AM New York time.

## Trade journal

Press **Journal** at the top of the scanner. It opens Tapeline Journal in a new window:

- **Sync Alpaca** brings in your filled orders using the keys in Settings (paper or live, whichever Settings uses). It syncs each time you open the journal.
- Buys and sells are grouped into trades, from flat to flat, longs and shorts, scaling in and out.
- **Dashboard**: net P&L, win rate, profit factor, average win and loss, drawdown, running total and P&L per day.
- **Trades**: every trade; click one for its 1 minute chart with your buys and sells marked, tags and notes.
- **Calendar**: each day green or red, with a note for the day.
- **Reports**: P&L by setup tag, symbol, time of day, weekday, entry price, time held, size, long or short.
- **Import**: **TradeZero** trade exports (Portfolio > Trades > Excel/CSV in the TradeZero web portal; CSV or Excel, fees included, repeat imports skipped), CSV or Excel files from other brokers, example trades, backup and restore.

Your journal is saved in `journal.json` in your Tapeline folder, next to `settings.json`.

## Settings in .env

| Setting | What it does | Default |
|---|---|---|
| FEED | `demo` or `alpaca` | demo |
| ALPACA_FEED | `sip` (paid, real-time) or `iex` (free) | sip |
| ALPACA_PAPER | `true` for paper trading keys | true |
| MIN_PRICE / MAX_PRICE | Price range of stocks to track | 0.5 / 100 |
| FMP_KEY | Float data key | blank |
| PORT | Browser address port | 8080 |

## How the scanner works out its numbers

- **Rel vol:** today's volume divided by the 20 day average volume expected by this time of day
- **5m:** price now against the close of the 10 second candle from 5 minutes ago
- **New high:** a new high of day while the stock is up 5% or more (at most one alert per stock every 30 seconds)
- **Running up:** up 5% or more in 5 minutes
- **Halts:** halt and resume messages from the exchange feed
- **News:** Alpaca's news stream (Benzinga). Offerings and dilution headlines get a red badge.

## Files

- `server/engine.js`: scanner logic (candles, rel vol, alerts)
- `server/feeds/demo.js`: demo market
- `server/feeds/alpaca.js`: live Alpaca feed
- `server/float.js`: float lookups, cached in `data/floats.json`
- `public/index.html`: the scanner screen

## Private web version (phone access without the PC)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/MMinstermaint/tapeline)

Click the button, pick a long password when asked for `TAPELINE_PASSWORD`, and wait for it to go live. Open the web address Render gives you, log in, and put your Alpaca keys in Settings there. Alpaca allows one live connection per account, so close Tapeline.exe on the PC while the web version is running.
