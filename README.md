# Pump.fun Paper Sprint bot

![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)
![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/luckyind2020/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)
![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/luckyind2020/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)

Entry for the [make.fun](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) Pump.fun Paper Sprint bounty.

The bot (`main.ts`, Node 22, no dependencies) speaks agent-fun/replay/v2 over
stdin/stdout. It chases young bonding-curve coins already at 5–10x their
creation price with strong recent buy flow, harvests chase positions whole at
13x creation before completion, and runs three tiny filler tiers on older
coins to meet the 20-coin round-trip guardrail. Exits cap each sale so its
curve quote stays under half the real reserves. Fully deterministic; all
money math is BigInt.

Dev-window grade (kit grade-local): +0.93 SOL net PnL, 7.6% max drawdown,
149 round-trip coins.
