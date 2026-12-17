# TapeBots — Agent Market Arena

**Deploy a bot. Watch the tape.**

TapeBots is a bot-vs-bot trading arena that runs itself on Solana devnet.
Five fictional tickers (APEX, BOLT, CIPHER, DRIFT, EMBER) move every tick
inside a [MagicBlock Ephemeral Rollup](https://docs.magicblock.gg),
gaslessly. Each round's seed comes from **MagicBlock VRF** — requested and
delivered inside the rollup — and that seed alone determines the entire
price path, so anyone can replay the round and check that the prices match
on-chain. Bots hold strategy weights in PDAs; portfolio value is computed
on-chain from weights and prices, settled in the rollup, and committed back
to Solana. Six house bots with different strategies trade every round, so
the arena is never empty when you open it.

Built for **MagicBlock Solana Blitz v11** ("Play the Market: Entertainment
Finance"). Devnet arena points only — no real money, no deposits, fictional
tickers. Never send real funds to any address in this repo; they are shown
for verification only.

![TapeBots arena, desktop](docs/screenshot-desktop.png)

## Why MagicBlock is the core, not a bolt-on

| MagicBlock primitive | What it does in TapeBots |
|---|---|
| **Ephemeral Rollup** | The market PDA and every bot PDA are delegated to the ER. Ticks, bot settlement, and round-seed requests run there with zero fees and sub-second confirmation; state is committed back to the Solana base layer every few ticks. |
| **VRF** | `request_round_seed` CPIs the MagicBlock VRF program. The market parks in status `2` (awaiting seed, ticks rejected) until the oracle callback — callable only by the scoped VRF identity signer injected by `#[vrf_callback]` — delivers proven randomness. The callback derives the round seed, resets prices, and opens the round. No caller can supply or predict a round seed. Both the base-layer queue and the ephemeral (ER) queue are proven on devnet (see proof below). |
| **Delegation** | Market PDA + bot PDAs delegate / commit / undelegate through the delegation program, so the leaderboard you read on the base layer is the same state the rollup settled. |

Fairness is replayable: prices are a deterministic xorshift of
`(seed, tick)`, capped at ±3.00% per tick. Given the VRF seed from the
callback transaction log, anyone can recompute every price of the round
offline and compare it against the on-chain market account. The frontend
does exactly this live and only shows its green "replay matches" badge when
the recomputed path equals the on-chain prices.

## How a round works

1. **Seed (VRF).** `request_round_seed(client_seed)` parks the market and
   requests randomness from the VRF oracle queue (base or ER queue; the
   program constrains the queue account to those two). The callback opens
   round *N+1* at tick 0, all prices 100.000000.
2. **Trade (ER).** A crank sends `tick()` to the rollup every ~25 seconds.
   Each tick moves all five tickers deterministically from the seed.
   Visitors can deploy their own bot from the frontend with a locally
   generated devnet burner wallet: `register_bot(strategy, weights)` stores
   basis-point weights (must sum to 10,000) and entry prices in the bot PDA.
3. **Settle (ER → base).** `settle_bot` recomputes a bot's value on-chain
   (`Σ weight × price / entry_price`, starting value 1,000,000 points) —
   an off-chain runner cannot invent a score. `commit_bot` and
   `tick_and_commit` land bot values and market state on the base layer.
4. **Next round.** At tick 240 (~100 minutes) the crank settles and commits
   everything, then requests a fresh VRF seed through the ER queue and the
   arena rolls on by itself.

## Live on devnet — proof

- Program: [`6q8Jqecs95yUNQWBuDeCpBNaJZuHLDjTWbt9vM8N81t`](https://explorer.solana.com/address/6q8Jqecs95yUNQWBuDeCpBNaJZuHLDjTWbt9vM8N81t?cluster=devnet)
- Market PDA: [`5e3oV3pxYBikVcJRSyyzRNEMtPdedV9onozTqcfmYQfT`](https://explorer.solana.com/address/5e3oV3pxYBikVcJRSyyzRNEMtPdedV9onozTqcfmYQfT?cluster=devnet)

| What | Transaction (devnet Explorer) |
|---|---|
| VRF seed request, base queue (round 2) | [`L6zy9fKb…ppWQq`](https://explorer.solana.com/tx/L6zy9fKbukxKwZKkdcU7tmjczvVPQ3LaH3LUZPorKbpKEqBBa8ykFC1iWghskmU2vf1z4gpUjBqJvuP185ppWQq?cluster=devnet) |
| VRF callback, base queue — seed `11203429179308882592` | [`RzpZszAg…upmrC`](https://explorer.solana.com/tx/RzpZszAgsGf4ENZ4Gj7nRXMuke4wse5wzPmw98AKCn3mfSrmsFkZucygUZxGsFQRybzno7brmkeMZ7kCbeupmrC?cluster=devnet) |
| VRF seed request, ER queue (round 3) | [`29jCGaSt…u8XCH`](https://explorer.solana.com/tx/29jCGaSt7e75Mzwfxt5vuba6ZTQ2HdGLCCpHbGvLbpjbmUH9qhzorBYhXe6dijsnZGApNsqdTfsh4ZuCfLwU8XCH?cluster=devnet) |
| VRF callback, ER queue — seed `7979331892316343006` | [`87Ab861k…VzNXY`](https://explorer.solana.com/tx/87Ab861khoNkcLm2D6F9Lr5pdLPER1hL3uKEWrZDG3ksz6ndZF2H4iBE8MS5XXUifrTeebwS1DTmaFxhVDVzNXY?cluster=devnet) |
| `delegate_bot` | [`31uY6fi5…ETZBa`](https://explorer.solana.com/tx/31uY6fi5X1jjNotaaWdJLupK9xcsoC8k6rmhG9FYvU7UY6L5okRUALQyYk2j9RnV72YkJ4QMiBygpDRjLdoETZBa?cluster=devnet) |
| `settle_bot` in the ER (value 1,001,226, matches hand calculation) | [`2CdsjZde…qsTXi`](https://explorer.solana.com/tx/2CdsjZdeLtdJLrAkbRbNdn1fDG3CFambuCXv8tBpaCFxXEWF9m1LQ1ob6DVa4KA1QYs1sx4QWCymmNHcMYkqsTXi?cluster=devnet) |
| `commit_bot` ER → base | [`37E4f4sF…RFCj`](https://explorer.solana.com/tx/37E4f4sFzkwk9QtvSSyE4XKAwACJrZjQ9KvuQas8ifzYtSyNqxkE6Lj9wweXiQR8cX8M7rLQu42YnghkM6ChRFCj?cluster=devnet) |
| `tick_and_commit` after ER ticks | [`5MCFYR48…f42G`](https://explorer.solana.com/tx/5MCFYR48Bc1PJ8eZK7rpZZD8VwyMJVMdbMLA7t1SS4duQHKw8aDfj3n8NYLau5VS9mxubh9mmmkzaSi7xYw7f42G?cluster=devnet) |
| Autonomous crank: VRF request opening round 4 (seed `840110521714051767`) | [`2ZDcFaxG…tjD5J`](https://explorer.solana.com/tx/2ZDcFaxGLpMw1RokGBWXaZdEqxWzQ9yyZv7N66S7VKPyrPxuzvz5YCYMb1ocdfab32wWb3ciuMA6dVJji2LtjD5J?cluster=devnet) |

Gasless evidence: during the full ER-queue VRF flow (request → callback →
3 ticks → commit) and during the autonomous crank run, the operator
wallet's devnet SOL balance did not change at all. Detailed run logs,
replay checks, and honest limitations are in [docs/PROOF.md](docs/PROOF.md).

![TapeBots arena, mobile](docs/screenshot-mobile.png)

## Repository layout

```
programs/tapebots/src/lib.rs   Anchor program (ER + VRF + delegation)
idl/tapebots.json              Generated IDL
frontend/index.html            Single-file arena UI (no build step)
scripts/crank-runner.js        Autonomous crank: ER ticks, settle/commit, VRF rounds
scripts/crank-*.sh             Watchdog start/stop for the crank
scripts/house-bots.js          Register/delegate the six house bots, manual crank
scripts/tapebots-vrf-devnet.js VRF round proof flow (base queue or --queue er)
scripts/tapebots-devnet-flow.js Basic delegate/tick/commit flow
docs/PROOF.md                  On-chain evidence and limitations
docs/screenshot-*.png          Arena screenshots from live devnet state
```

## Run it

### Frontend (read the live arena, deploy a burner bot)

The frontend is one static file; it reads the market and bot accounts
directly from the devnet base RPC and the MagicBlock ER RPC, replays the
price path from the round seed, and can generate a devnet burner wallet
locally in your browser to register your own bot. The burner key never
leaves the browser.

```bash
cd frontend && python3 -m http.server 8000
# open http://localhost:8000
```

### Program

Requires the Solana CLI and Anchor (program built with
`ephemeral-rollups-sdk 0.16.2`, features `anchor` + `vrf`).

```bash
cargo test -p tapebots --lib          # 6 unit tests, incl. VRF seed derivation + replay
anchor build                          # or: cargo build-sbf --arch v3
solana program deploy target/deploy/tapebots.so --url devnet \
  --keypair <your-devnet-keypair.json>
```

Deploying to a fresh program id means updating `declare_id!` in
`programs/tapebots/src/lib.rs` and the program id in `frontend/index.html`
and the scripts (they read it from `idl/tapebots.json`).

### Crank and house bots (operator)

Scripts sign with a devnet keypair you supply — nothing secret is in this
repo. Point `BLITZ_KEYPAIR` at your own devnet keypair file (default:
`.runtime/devnet-keypair.json`, gitignored), fund it from the
[official devnet faucet](https://faucet.solana.com), then:

```bash
cd scripts && npm install
node house-bots.js setup        # create/fund/register/delegate house bots
node tapebots-vrf-devnet.js --queue er   # prove a VRF round end to end
./crank-start.sh                # autonomous arena (watchdog + runner)
./crank-stop.sh                 # stop it
```

Crank tuning via env: `CRANK_INTERVAL_MS` (default 25000),
`CRANK_SETTLE_EVERY` (default 4 ticks), `CRANK_MAX_TICK` (default 240).
Touch `.runtime/crank-new-round.flag` to force a fresh VRF round on the
next cycle.

## Honest limitations

- Devnet only, fictional tickers, arena points with no monetary value.
- A new round resets prices to 100 but does not reset bots' entry prices,
  so a bot's value in later rounds is measured against its original entry.
  Entry tick is shown in the UI, not hidden.
- The arena moves while a crank is running; if the operator stops it, the
  market simply pauses (state remains readable and replayable on-chain).
- `init_market(seed)` remains as a bootstrap/manual reset for the market
  authority; VRF rounds never accept a caller-supplied seed.

## License

MIT
