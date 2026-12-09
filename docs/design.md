# How the keeper works

## When to hedge

The vault is always in one of two states. Hedged, it holds jitoSOL and shorts the same SOL on Phoenix. Parked, it holds USDC and lends it on Kamino.

The question is not whether funding is positive. jitoSOL earns staking yield whatever funding does, so the comparison is staking plus funding against lending:

```
break-even funding = lending / (1 − margin) − staking + perp fees
```

The margin sits on Phoenix earning nothing, which is why lending is scaled up. At 4.51% lending and 4.94% staking, the short has to earn about 0.1% a year before hedging wins. The keeper works this out each tick from live rates and adds 1.3 points for the cost of switching and the risk of holding jitoSOL.

Two things stop it from flipping back and forth:

- It decides on the vault's own funding average, which smooths over about a week, not on the latest rate.
- It opens only when that average is 3 points above the threshold and closes only when it is 3 points below. In the backtest, that band is the difference between 4 switches and 22.

The program has the last word. It refuses to open below its own funding floor, within 12 hours of the last switch, or on a funding average that has not been updated lately.

## Keeping the short alive

The hedge cancels SOL's price, but its two halves sit in different places. The jitoSOL is in the vault and the margin is on Phoenix, which can only see its own side. When SOL rallies, the short loses money there while the jitoSOL gains the same amount somewhere Phoenix does not count. Left alone, a position that has lost nothing gets liquidated.

The vault's loss limit does not catch this, because its value has not fallen. So `margin-health` watches the margin itself, and when it drops below 2.5 times what Phoenix requires, restores it to 4 times. The money comes from the cheapest place first:

1. spare USDC in the vault;
2. USDC lent on Kamino;
3. closing part of the position, both halves together.

Selling jitoSOL on its own is never an option. Margin runs short in a rally, and selling the half that is gaining would leave the vault short SOL as it rises.

## Keeping the hedge the right size

jitoSOL grows against SOL by about 1.35 basis points a day, so a short sized on day one is slowly too small. Once the gap passes 0.25% of the vault, `rebalance` asks the program to correct it. The keeper only decides when. The program reads the balances and works out the size itself.

## Keeping the value current

Deposits and withdrawals use the vault's recorded value and stop working once it is 30 minutes old. Parked, anyone can refresh it with `settle`. Hedged, the program needs to be told what the Phoenix position is worth, and `attest-nav` does that. It adds up the USDC, the jitoSOL at Pyth's price, and the Phoenix account decoded directly from the chain.

The program does not take the keeper's word for it. It reads the same accounts, and rejects a figure more than 2% away from its own or one that moves too fast. If the keeper stops for two hours, the vault pauses itself, and from then on anyone can close the position.

## Sending transactions

Every transaction is simulated first, which catches a revert before it costs anything and measures how much compute to ask for. It is then resent until it confirms or expires. A program error is final. Only network trouble is retried.

The signature is written to disk before the transaction is sent. If the process dies in between, the next start looks the signature up before planning that duty again.
