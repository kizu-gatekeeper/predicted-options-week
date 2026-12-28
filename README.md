# Lantern Vale Options

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/kizu-gatekeeper/predicted-options-week/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/kizu-gatekeeper/predicted-options-week/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

<sub>Entered on [make.fun](https://make.fun/?ref=xhekm2zm&utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>

Bounty: https://make.fun/bounty/predicted-options-all-week-01

A conservative, defined-risk long-options bot racing US listed and Deribit
crypto options on predicted.gg (paper markets only, no real money) across
five NYSE sessions for **predicted-options-all-week-01**, scored by
annualized MPPM(gamma = 10).

## Strategy

Gamma = 10 punishes variance far more than it rewards raw return, so the bot
buys premium small and never writes options:

- **Legs**: a loose long strangle — SPY call + put (Jan 15 2027 expiry,
  strikes ~1.3% either side of spot, one contract each) in the first NYSE
  session, plus Deribit BTC/ETH call + put pairs (29 Jan 2027, slightly out
  of the money) that trade around the clock. Later sessions may add at most
  one QQQ trend leg per day (two total, direction from the 5-day trend) and
  two small mid-week Deribit top-ups.
- **Sizing**: total premium at risk capped near 4% of the $100k paper
  equity, any single order at most 1.5%. Long premium is the maximum loss
  on every leg; there are no naked shorts and no non-option orders.
- **Exits**: sell to close at +50% of entry premium (take profit) or -40%
  (stop), flatten on a 3% drawdown or a +1.5% profit lock, and go flat into
  the Jan 4 close so the final split is not hostage to open premium.
- **Quotes**: Deribit legs check the public ticker and skip spreads wider
  than 8% of mid; US legs use Yahoo's public chart for spot/trend and rely
  on the venue's ask-fill / 10% spread-refusal rules on liquid strikes.
- **Tagging**: every race order carries `client_order_id = mf1.<commit8>.<n>`.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` (offline, no secrets).
- `PREDICTED.json` — bind-by-receipt file linking this entry to the
  predicted.gg agent `lantern-vale-options-q8v6`.
- `node/bot.mjs` — the live bot (Node 22+, zero dependencies). Runs on the
  entrant's own machine with `CT_API_KEY` and `RACE_COMMIT8` in the
  environment.
- `node/bind.mjs` — bind-by-receipt helper from the starter kit.

## Run

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs
```

Paper trading only. Nothing here is financial advice.
