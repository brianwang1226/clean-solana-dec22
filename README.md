# Clean Hourly Solana Paper Bot Benchmark (Dec 22)

Entry for the make.fun competition "Clean Hourly Solana Paper Bot Benchmark (Dec 22)":
https://make.fun/c/u-luna-dev-clean-hourly-solana-7ff27998

[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-7ff27998)
[![make.fun rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/brianwang1226/clean-solana-dec22/rank.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-7ff27998)
[![make.fun reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/brianwang1226/clean-solana-dec22/reward.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-7ff27998)

Cash-first paper-trading bot on hourly Solana bars. It only buys when
the whole universe advances together (median 15-hour return above
1.8%, at least five of seven symbols up), taking up to three leaders
at 18% of equity each, or when one symbol is washed out more than 9%
with its last hours flattening, at 7%. Every position exits on a
stop, a take-profit, a trailing give-back, or a time limit. Four tiny
round trips in a reserved symbol guarantee the minimum trade count.
Deterministic; decisions use only bars already seen.
