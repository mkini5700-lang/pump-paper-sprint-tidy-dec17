# Strategy: late-ladder completion runner

## Guardrails (kit competition.yaml, pumpfun-replay/v2)
- Capital 10 SOL, max 5 open positions, buy cap per reply 1% of real reserve,
  latency 2 slots, curve fees ~125bps + 0.000105 SOL tx fee per order, ~2% seeded tx failures.
- Qualification: round trip with buys totalling >= 0.01 SOL on >= 20 distinct
  mints (counted_mints), max drawdown <= 50%, net PnL > 0 to be prize-eligible.
- A counting buy needs ~1 SOL of reserve behind it at the 1% cap, or several
  smaller buys merging into one round trip.

## Design
- Main book: buy ~0.2 SOL only when real reserve >= 28 SOL, >= 8 distinct
  buyers, recent buy volume >= 2.5x sell volume, price within 14% of peak,
  creator not dumping. Fast clock/stop exits if no follow-through; promotion
  at +45% with expanding reserve unlocks capped adds (total mint cost capped
  0.5 SOL, position value < 18% of reserve) and 40% skim-harvests on +6% legs;
  promoted trail exits at 72% of peak so completion runs are not clipped.
- Compliance: pace schedule targets 30 projected counted mints by ~40k slots
  (50% margin over the 20 floor). Behind pace, 0.012 SOL probes on fresh
  liquid mints, reserve floor relaxing 1.3 -> 0.9 -> 0.8 -> 0.45 SOL with
  elapsed time/deficit, sub-floor buys accumulating across replies, 300-slot
  clock exit. Probe loss is capped by size.
- Ratios use filled average cost, not decision price; tight buy slippage
  limits refuse fills that ran away during the 2-slot latency.

## Local stress (own approximate simulator on kit dev events, 6h windows)
Overlapping windows starting every 3h of the dev day; PnL in SOL, counted =
distinct mints with >=0.01 SOL round trip:
- PnL: -0.45, -0.49, -0.04, -0.14, -0.48, +0.81, +0.98 (mean ~+0.03)
- Counted mints: 33, 33, 35, 39, 42, 42, 37 (floor 20)
- Sparse flow (random 50% of mints kept): counted 31, 33, 32;
  PnL -0.19, +0.23, -0.35
- Sparse flow (25% kept): counted 30, 30, 30; PnL -0.02, -0.02, -0.04
- Max drawdown in these windows <= ~8.5%

## Official local grade (grade-local, process driver, dev window)
- Net PnL +0.206 SOL, counted_mints 71, max drawdown 11.3%, fills 175,
  compliant: true.
- grade-local --stress timed out in this environment (>115s); the
  multi-window/sparse simulator above is the stress evidence. Dev-window
  profit is not a forecast and no win is claimed.
