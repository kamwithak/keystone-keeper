# keystone-keeper

The bot that runs the ksUSD vault on Solana, in TypeScript.

The vault holds jitoSOL for its staking yield and shorts the same amount of SOL on Phoenix, so depositors earn the yield without SOL's price. When the short costs more than the position earns, the vault closes it and lends its USDC on Kamino. The vault itself is an Anchor program, in [keystone-vault](https://github.com/kamwithak/keystone-vault). The keeper is what opens, resizes and closes the position, and keeps the vault's value up to date.

**Keystone was shut down.** It never launched and never held user funds. The keeper ran on devnet and against a fork of mainnet.

## What it does

Every five minutes it runs these duties, in this order:

| Duty | What it does |
|---|---|
| `preflight` | Stops the tick if the key is wrong, or low on SOL |
| `oracle-refresh` | Refreshes the Pyth prices the vault reads |
| `settle` | Updates the vault's value and its funding average |
| `attest-nav` | Values the open position and posts the result on-chain |
| `margin-health` | Adds margin before the short gets near liquidation |
| `emergency` | Closes the position once the vault's loss limit has tripped |
| `rebalance` | Resizes the short to match the jitoSOL, which grows as it earns |
| `harvest` | Books the interest earned on Kamino |
| `queue-drain` | Pays queued withdrawals, oldest first |
| `kamino-idle` | Lends spare USDC, and brings it back when it is needed |
| `queue-unwind` | Closes part of the position when a withdrawal needs more than that |
| `regime` | Opens, adds to or closes the hedge |
| `watchdog` | Raises alerts |

A few decisions shape the code:

- **Duties plan and never send.** Each returns the transactions it wants, and one runner simulates, prices, sends and confirms them. `dry-run` and `simulate` work for every duty because of that.
- **The decisions are pure functions.** What to lend, when to hedge and how much margin to add all live in [`policy.ts`](src/lib/policy.ts), with no network and no clock, so they can be tested directly.
- **The program checks everything again.** The keeper's key can trade for the vault within the program's limits. It cannot withdraw or change settings, and the program works out the size of the hedge itself.
- **A crash cannot send twice.** Every signature is saved before it is sent, and a duty with an unresolved one is not planned again.

[docs/design.md](docs/design.md) covers how it decides to hedge, how it protects the margin, and how it values the vault.

## Test it

```bash
npm ci
npm test                                  # 227 unit tests, no network
KEEPER_PROFILE=devnet npm run status      # reads the vault still on devnet; needs no key
```

The fork suite runs the real duties against the real Phoenix, Kamino, Jupiter and Pyth programs, cloned from mainnet into a local validator. It deposits, opens the hedge, resizes it, adds to it, pays withdrawals, closes, and winds the vault down, without touching real funds.

It needs [Agave](https://github.com/anza-xyz/agave/releases) 4 and the built vault program:

```bash
git clone https://github.com/kamwithak/keystone-vault ../keystone-vault
(cd ../keystone-vault && anchor build)

npm run fork          # leave this running
npm run test:fork     # 39 tests, in another terminal
```

One boot of the fork is good for one run, because the last test shuts the vault down for good.

## Backtest

```bash
npm run backtest
```

On every complete month Phoenix had quoted a SOL perp (19 November 2025 to 30 September 2026, 316 days), using Phoenix's own funding:

| | |
|---|---|
| Net return | **7.19%** a year, against 4.51% for lending the USDC instead |
| Largest fall | −0.314% |
| Hedged | 57.9% of days, with 4 switches |

September 2026 was the venue's best month and it closes the window. Stop a month earlier and the net return is 5.86%. [docs/backtest.md](docs/backtest.md) has the method, the sensitivities and what the model leaves out. A unit test pins these numbers.

## Run it

```bash
cp .env.example .env     # set KEEPER_PROFILE, SOLANA_RPC_URL and a wallet
npm run check            # is this configuration able to do the job?
npm run dry-run          # plan one tick, send nothing
npm run status           # the vault's value, queue, funding signal and guards
npm start
```

Trading is off unless a profile turns it on. [docs/running.md](docs/running.md) covers hosting, alerts, the kill switch and what to do when the keeper is down.

## Known gaps

- **The live signal is not the backtest's.** The keeper reads funding from Binance and OKX, while the backtest uses Phoenix's own. The two can disagree for weeks, so the live keeper would not have made the same four switches.
- **Single-hop swaps only.** Jupiter routes are limited to one pool to keep the transaction small. In December 2026 a $5,000 jitoSOL purchase moved that pool by 1.3%, past the vault's 0.5% limit, while multi-hop routes were quoting $50,000 within 0.02%.
- **Margin top-ups are only unit tested.** They depend on Phoenix's API, which cannot see an account on a fork.

## Layout

```
src/
  index.ts       the loop
  duties/        one file per duty
  lib/           policy.ts is the decisions; the rest is Solana, the venues and state
test/unit/       policy, vault arithmetic, configuration, the backtest
test/fork/       the vault's whole life on a mainnet fork, in order
fork/            boots the fork
backtest/        the backtest and its data
idl/             the vault program's interface, copied from keystone-vault
```

## License

[MIT](LICENSE). Unaudited. Don't run it with real funds.
