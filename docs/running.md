# Running the keeper

While the vault is parked, the keeper is what keeps its recorded value fresh, and deposits and withdrawals stop once that is 30 minutes old. So it has to restart itself, never run twice, and tell you when it has stopped.

## Configure

Copy `.env.example`, which documents every variable, and set:

| Variable | |
|---|---|
| `KEEPER_PROFILE` | `mainnet` turns trading on. `devnet` only plans. A profile fills in whatever you leave blank. |
| `SOLANA_RPC_URL` | A dedicated endpoint. The public one will rate-limit the keeper. |
| `KEEPER_WALLET_PATH` or `KEEPER_WALLET_SECRET` | The key the vault has authorized. It needs a little SOL and must not be the admin key. |
| `PYTH_HERMES_ACCESS_TOKEN` | Pyth answers 401 without one, and then prices go stale. |
| `VAULT_LOOKUP_TABLE` | Printed by `npm run lookup-table`. Without it, opening the hedge does not fit in a transaction. |
| `KEEPER_HEARTBEAT_URL` | Pinged after every good tick. Point it at a dead-man's switch. |
| An alert sink | Discord, Telegram or PagerDuty. On mainnet the keeper will not start without one. |

`npm run check` says what is missing, and checks that the RPC and Pyth answer. `npm run dry-run` then plans one tick without sending anything.

## Host it

`Dockerfile` and `railway.toml` are a complete Railway deployment. Mount a volume at `/data`, set the variables above, and deploy. On another host, keep these four things:

- **One instance.** Two would plan the same actions and send both.
- **No overlap on redeploy.** Stop the old one before starting the new.
- **Time to stop.** On `SIGTERM` it finishes its tick, which can take a couple of minutes.
- **A disk that persists.** It records transactions there before they confirm.

A gap of a few minutes does no harm. A duplicate transaction can.

## Know that it is alive

Alerts cannot fire from a process that has died, so the heartbeat is the one that matters. Set the switch to three times the tick interval, about 15 minutes.

Alerts repeat at most every 30 minutes per condition. `npm run status` reads the vault at any time and needs no key.

## Stop it

| | Effect |
|---|---|
| `KEEPER_PERP=0` | No trading. Deposits and withdrawals keep working. |
| `KEEPER_READ_ONLY=1` | Nothing is sent, so deposits and withdrawals stop after 30 minutes. |

Stopping the keeper does not stop the vault. Pausing it is an admin instruction, `set_pause`.

## When it is down

There are 30 minutes from the last good tick.

1. Read the log for why it exited. It will not start without enough SOL.
2. If the RPC is at fault, change `SOLANA_RPC_URL`.
3. To buy time, run `npm run settle` with any funded key. Anyone may refresh a parked vault, and that is all it does.
4. If it cannot be fixed in time, pause the vault from the admin key. That is more honest than letting transactions fail.

To change the key, fund a new one, point the vault's `authorized_keeper` at it from the admin key, and update the wallet variable. The keeper refuses to start with a key the vault has not authorized.
