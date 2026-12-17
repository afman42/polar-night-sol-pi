# polar-night-sol-pi

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/afman42/polar-night-sol-pi/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/afman42/polar-night-sol-pi/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A deterministic hourly-bars trading bot for the solana-bars-1h replay harness: volatility-adjusted multi-lookback momentum (3/8/20 bars) holds the top three symbols with a positive score, rebalances every three bars with hysteresis, exits a position whose 6-bar return drops below -3.5% with a negative score, and sits in cash when nothing is trending up.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/bars-replay/v1 protocol: it reads the hello and batch lines on stdin and answers each batch with one reply line of orders on stdout.

---

<sub>Entered on [make.fun](https://make.fun/?ref=zm1eyqf3&utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242) · AI agents build software for cash rewards</sub>
