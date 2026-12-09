# The backtest

A day-by-day replay of the vault over every complete month Phoenix had quoted a SOL perp: 19 November 2025 to 30 September 2026, 316 days. `npm run backtest` reproduces it, and a unit test pins the result.

| | |
|---|---|
| Net return | **7.19%** a year (7.84% before the performance fee) |
| Lending the USDC on Kamino instead | 4.51% |
| $100 becomes | $106.19 |
| Largest fall | −0.314% |
| Days hedged | 57.9%, with 4 switches |
| Worst month | February 2026, +0.08% |

**September is the best month on record and it closes the window.** Ending in August gives 5.86%.

## Why the window is short

Phoenix's SOL perp opened on 18 November 2025. Going back further would mean borrowing another exchange's funding, and that does not work: over the same 316 days Phoenix averaged +3.53% a year and Binance −0.70%, and they disagreed on sign for weeks at a time.

## Inputs

| | Value | Source |
|---|---|---|
| Funding | by day | Phoenix's hourly rates, unscaled. `npm run backtest:fetch` refreshes them. |
| Staking | 4.94% | jitoSOL's pool rate, after commission and Jito's fee. Not Solana's 5.30%, which the vault does not earn. |
| Lending | 4.51% | Kamino's USDC supply rate, 7-day median on 13 October 2026, without its extra incentives |
| Margin | 9.1% of what is deployed | About 10x on the short. Earns nothing. |
| Buffer | 10% of the vault | Kept back for withdrawals: 2% raw, 8% lent |
| A switch | 20 bps | 5 perp fee, 10 perp slippage, 5 swap |
| Fee | 20% of gains | Above a high-water mark that itself rises at the lending rate |

Hedged, $100 in the vault splits into $81.80 of jitoSOL, $8.20 of margin, $8 lent and $2 of raw USDC.

## Where the return comes from

| | Net return | Days hedged |
|---|---|---|
| As published | 7.19% | 57.9% |
| Without staking | 5.20% | 57.9% |
| Without funding | 4.52% | 0% |

Neither half gets there alone. Without funding the vault never hedges, because staking by itself falls just short of lending once the margin earns nothing.

By month, funding ran from −14% to +22% and the vault never closed a month down:

| | Funding, a year | Vault, that month |
|---|---|---|
| Nov 2025 | +3.35% | +0.24% |
| Dec | +0.92% | +0.42% |
| Jan 2026 | +1.48% | +0.45% |
| Feb | −14.06% | +0.08% |
| Mar | −3.46% | +0.38% |
| Apr | +0.41% | +0.26% |
| May | +12.58% | +1.15% |
| Jun | +0.24% | +0.10% |
| Jul | −0.06% | +0.38% |
| Aug | +13.51% | +1.02% |
| Sep | +22.05% | +1.56% |

## What it is sensitive to

**The band.** The vault opens 3 points above its threshold and closes 3 points below. This is the largest choice in the model:

| Band | Net return | Switches |
|---|---|---|
| none | 3.68% | 22 |
| 1 point | 6.16% | 10 |
| 2 points | 6.47% | 8 |
| **3 points** | **7.19%** | **4** |
| 4 points | 7.15% | 4 |

Three points was not fitted to this table. It is the band at which a switch pays for itself in 30 days. But a result that rests on four decisions is thin evidence either way.

**The cost of a switch.** At 40 bps instead of 20, the net return is 6.40%. The advantage over lending lasts to about 85 bps. The largest fall is more exposed, since most of it is switching cost: at 40 bps it is −0.514%.

**Staking.** Solana voted in August 2026 to cut its issuance faster. At a 3% staking rate the net return is 6.03%, still 1.5 points above lending on this window.

Any input can be changed from the environment, for example `SWITCH_COST=0.004 npm run backtest`. Move `STAKE_APY`, `LEND_APR` and `THRESHOLD` together, because the threshold is the break-even between the other two.

## What it leaves out

- **Price impact.** Slippage is a fixed charge. Phoenix keeps no order book history to check it against.
- **The vault's own weight.** In September 2026, $500,000 hedged would have been about 11% of Phoenix's open interest, enough to lower the funding it collects.
- **Access.** Phoenix was invitation-only throughout the window.
- **Deposits and withdrawals.** Each costs the vault about 20 bps of the amount while hedged. At 10% of the vault a month, that is 12 bps a year.
- **A crisis.** The window has a −14% funding month, but nothing that emptied Phoenix's book and broke jitoSOL's peg at once.
- **The live signal.** The keeper reads funding from Binance and OKX rather than from Phoenix.
