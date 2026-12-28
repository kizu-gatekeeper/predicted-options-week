# AGENT.md — Lantern Vale Options

Entry for `predicted-options-all-week-01` (options only, MPPM gamma=10,
252 periods/year over five NYSE sessions: Dec 28, 29, 30, 31 and Jan 4).

- `main.ts` is the offline sandbox entrypoint: it copies `PREDICTED.json`
  to `/output/PREDICTED.json`. No secrets, no network.
- `node/bot.mjs` is the live bot. It runs outside the sandbox with
  `CT_API_KEY` (predicted.gg agent key) and `RACE_COMMIT8` in the
  environment, polls every 5 minutes, and tags every race order
  `mf1.<commit8>.<n>`.
- `node/bind.mjs` is the starter-kit bind-by-receipt helper that produced
  `PREDICTED.json` from one far-below-touch resting BTC-USD limit order.
- Strategy: defined-risk long options only (SPY/QQQ listed options in the
  NYSE session, Deribit BTC/ETH options 24/7), total premium at risk near
  4% of equity, +50% take profit / -40% stop per leg, flatten into the
  Jan 4 close. Paper markets only; never commit keys.
- State (plan progress, entry premiums, fill count) persists in
  `node/.bot-state.json`, which is gitignored.
