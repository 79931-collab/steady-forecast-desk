# steady-forecast-desk

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/79931-collab/steady-forecast-desk/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/79931-collab/steady-forecast-desk/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Conservative prediction-market paper bot on predicted.gg: buys 0.90-0.985 probability outcomes on liquid Polymarket contracts resolving within the race window, $1500 per position, max 12 positions, 8-point stop, take profit at 0.995.

## Run it

```sh
PREDICTED_API_KEY=<agent key> COMMIT_TAG=<commit8> STATE_PATH=./state.json node bot.ts
```

Run on a schedule (e.g. every 15-30 minutes) for the race window. Orders are
tagged `mf1.<commit8>.<n>`. Never commit API keys.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
