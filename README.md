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
the arena is never empty when you open it, and visitor bots join through a
scheduled registration window between rounds (proven end to end on devnet,
see below).

Built for **MagicBlock Solana Blitz v11** ("Play the Market: Entertainment
Finance"). Devnet arena points only — no real money, no deposits, fictional
tickers. Never send real funds to any address in this repo; they are shown
for verification only.

- Live demo: https://tapebots.vercel.app/
- Video demo (83 s): https://drive.google.com/file/d/1bi9dt6D0DDQC_G754mvAEwK7YdKR_Ki5/view?usp=drivesdk
- Program on Explorer: https://explorer.solana.com/address/6q8Jqecs95yUNQWBuDeCpBNaJZuHLDjTWbt9vM8N81t?cluster=devnet

![TapeBots arena, desktop](docs/screenshot-desktop.png)

## Why MagicBlock is the core, not a bolt-on

| MagicBlock primitive | What it does in TapeBots |
|---|---|
| **Ephemeral Rollup** | The market PDA and every bot PDA are delegated to the ER. Ticks, bot settlement, and round-seed requests run there with zero fees and sub-second confirmation; state is committed back to the Solana base layer on a schedule that stays under the sponsored-commit cap (below). |
| **VRF** | `request_round_seed` CPIs the MagicBlock VRF program. The market parks in status `2` (awaiting seed, ticks rejected) until the oracle callback — callable only by the scoped VRF identity signer injected by `#[vrf_callback]` — delivers proven randomness. The callback derives the round seed, resets prices, and opens the round. No caller can supply or predict a round seed. Both the base-layer queue and the ephemeral (ER) queue are proven on devnet (see proof below). |
| **Delegation** | Market PDA + bot PDAs delegate / commit / undelegate through the delegation program, so the leaderboard you read on the base layer is the same state the rollup settled. The between-round undelegate/re-delegate rotation also opens the visitor registration window and resets each account's sponsored-commit quota. |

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
2. **Trade (ER).** A crank sends `tick()` to the rollup every ~25 seconds,
   240 ticks per round (~100 minutes). Each tick moves all five tickers
   deterministically from the seed.
3. **Settle (ER → base), under the commit cap.** `settle_bot` recomputes a
   bot's value on-chain (`Σ weight × price / entry_price`, starting value
   1,000,000 points) — an off-chain runner cannot invent a score. The crank
   settles every bot in the ER every 4 ticks (gasless), but commits to the
   base layer only at tick 4 and every 30 ticks (ticks 4, 30, …, 240 =
   **9 normal commits per delegation session**). Why: without a delegated
   fee payer, MagicBlock caps sponsored commits at **10 per delegated
   account** — the 11th fails with `0xA0000000` ("sponsored commit limit
   exceeded"), which we hit live on 18 Dec 2026 with a commit-every-4-ticks
   schedule. The final commit-and-undelegate is still allowed after the cap,
   and the between-round rotation resets the quota.
4. **Registration window (5 minutes, scheduled).** At tick 240 the crank
   settles all bots, commit-and-undelegates every bot + the market to the
   base layer, and holds a **5-minute registration window** open. While the
   window is open the market PDA's base-layer owner is the TapeBots program
   (that owner check on the base RPC is the authoritative open/closed
   signal), so a visitor can `register_bot(strategy, weights)` (basis-point
   weights summing to 10,000) and `delegate_bot(owner)` from a locally
   generated devnet burner wallet. The crank discovers bots on-chain via
   `getProgramAccounts` (107-byte Bot accounts), so visitor bots are
   settled, committed, and rotated automatically — including a registered
   bot whose owner did not delegate it before the window closed.
5. **Next round.** When the window closes the crank re-delegates all bots +
   market and requests a fresh VRF seed through the ER queue. The full
   window-to-window cycle is **~106 minutes** (240 ticks × 25 s + 5-minute
   window + transitions). The arena rolls on by itself under a watchdog
   that restarts the crank if it dies — including mid-window, where the
   persisted window state resumes until the original close time (tested
   with `kill -9` during an open window).

Cost, measured on devnet: ticks, settles, commits, and VRF inside the ER
are gasless (operator balance unchanged across full ER flows). The only
spend is the delegation deposit on re-delegation each round: measured
0.02163188 SOL for 6 bots + market, i.e. **~0.025 SOL devnet per round**
with 7 bots + market. A visitor burner used 0.003733205 SOL total for
register + delegate; fund it with at least 0.01 devnet SOL (the RPC faucet
on this cluster is closed — `410 Gone` — so use the web faucet manually).

## Live on devnet — proof

- Program: [`6q8Jqecs95yUNQWBuDeCpBNaJZuHLDjTWbt9vM8N81t`](https://explorer.solana.com/address/6q8Jqecs95yUNQWBuDeCpBNaJZuHLDjTWbt9vM8N81t?cluster=devnet)
- Market PDA: [`5e3oV3pxYBikVcJRSyyzRNEMtPdedV9onozTqcfmYQfT`](https://explorer.solana.com/address/5e3oV3pxYBikVcJRSyyzRNEMtPdedV9onozTqcfmYQfT?cluster=devnet)

| What | Transaction (devnet Explorer) |
|---|---|
| VRF seed request, base queue (round 2) | [`L6zy9fKb…ppWQq`](https://explorer.solana.com/tx/L6zy9fKbukxKwZKkdcU7tmjczvVPQ3LaH3LUZPorKbpKEqBBa8ykFC1iWghskmU2vf1z4gpUjBqJvuP185ppWQq?cluster=devnet) |
| VRF callback, base queue — seed `11203429179308882592` | [`RzpZszAg…upmrC`](https://explorer.solana.com/tx/RzpZszAgsGf4ENZ4Gj7nRXMuke4wse5wzPmw98AKCn3mfSrmsFkZucygUZxGsFQRybzno7brmkeMZ7kCbeupmrC?cluster=devnet) |
| VRF seed request, ER queue (round 3) | [`29jCGaSt…u8XCH`](https://explorer.solana.com/tx/29jCGaSt7e75Mzwfxt5vuba6ZTQ2HdGLCCpHbGvLbpjbmUH9qhzorBYhXe6dijsnZGApNsqdTfsh4ZuCfLwU8XCH?cluster=devnet) |
| VRF callback, ER queue — seed `7979331892316343006`, replay matched exactly | [`87Ab861k…VzNXY`](https://explorer.solana.com/tx/87Ab861khoNkcLm2D6F9Lr5pdLPER1hL3uKEWrZDG3ksz6ndZF2H4iBE8MS5XXUifrTeebwS1DTmaFxhVDVzNXY?cluster=devnet) |
| `delegate_bot` | [`31uY6fi5…ETZBa`](https://explorer.solana.com/tx/31uY6fi5X1jjNotaaWdJLupK9xcsoC8k6rmhG9FYvU7UY6L5okRUALQyYk2j9RnV72YkJ4QMiBygpDRjLdoETZBa?cluster=devnet) |
| `settle_bot` in the ER (value 1,001,226, matches hand calculation) | [`2CdsjZde…qsTXi`](https://explorer.solana.com/tx/2CdsjZdeLtdJLrAkbRbNdn1fDG3CFambuCXv8tBpaCFxXEWF9m1LQ1ob6DVa4KA1QYs1sx4QWCymmNHcMYkqsTXi?cluster=devnet) |
| `commit_bot` ER → base | [`37E4f4sF…RFCj`](https://explorer.solana.com/tx/37E4f4sFzkwk9QtvSSyE4XKAwACJrZjQ9KvuQas8ifzYtSyNqxkE6Lj9wweXiQR8cX8M7rLQu42YnghkM6ChRFCj?cluster=devnet) |
| Autonomous crank: VRF request opening round 4 (seed `840110521714051767`) | [`2ZDcFaxG…tjD5J`](https://explorer.solana.com/tx/2ZDcFaxGLpMw1RokGBWXaZdEqxWzQ9yyZv7N66S7VKPyrPxuzvz5YCYMb1ocdfab32wWb3ciuMA6dVJji2LtjD5J?cluster=devnet) |
| Window transition: market commit-and-undelegate opening registration | [`2QWCiTBu…cXyJH`](https://explorer.solana.com/tx/2QWCiTBUyjaaji4DTcV7tQnquA7HGw6vqucEu6kRrkfiP8DYKGwoagviD3k1d6xQcwdDiecEvD9hZnkTySecXyJH?cluster=devnet) |
| Visitor bot #7 `register_bot` inside the live window (burner wallet) | [`54L5436c…Ffpe`](https://explorer.solana.com/tx/54L5436cjhADemYFnhERXksv633gBvcVN9BQo9zyXgoQFQaPoZ9ZjUUZgRjGqmFfwAiRXV32mzpphaFjkDDfWfpe?cluster=devnet) |
| Visitor bot `delegate_bot` (paid by the burner) | [`21yMKRyg…s4GxZ3Ps`](https://explorer.solana.com/tx/21yMKRygwyurDy1n5FwK7SAsoYh82HZcejP8689j2bbDgsjVrjWUyfQq8DTkXH3vQH2Soeojn57kCySUs4GxZ3Ps?cluster=devnet) |
| VRF request opening round 6 after the window (seed `5049420189039418074`) | [`4ui5fYcX…i4MsW`](https://explorer.solana.com/tx/4ui5fYcXSkphAxbVZMA97URBftarbBf82NZeBC8Pkx9657gWwjDpB5Pmm5pLb8XSLBJRY2GKBUVxXyyGuvdi4MsW?cluster=devnet) |
| Visitor bot settled by the crank in round 6 (value 972,115) | [`2SkiHZdS…zPg3`](https://explorer.solana.com/tx/2SkiHZdSLQhzpT19KzQD7ijYbJp5Z5R84nhW57LpDA7hRe2kRKSX2vsrh6zBwy6eQjNxtNc3hthv1KUyP9FxzPg3?cluster=devnet) |
| Visitor bot committed ER → base (base value 972,115) | [`28bAvSEd…j6E`](https://explorer.solana.com/tx/28bAvSEdBn9ZqLAmrrgf8s7ZRfvjju5CwiDKvyc96aqWz1tLQjNsAkAPWNctKKivRqawgn1mcTH93KXxMu6Sjh6E?cluster=devnet) |

Detailed run logs, replay checks, and honest limitations are in
[docs/PROOF.md](docs/PROOF.md).

![TapeBots arena, mobile](docs/screenshot-mobile.png)

## Repository layout

```
programs/tapebots/src/lib.rs   Anchor program (ER + VRF + delegation)
idl/tapebots.json              Generated IDL
frontend/index.html            Single-file arena UI (no build step)
scripts/crank-runner.js        Autonomous crank: ER ticks, settle/commit under
                               the cap, registration window, bot discovery, VRF rounds
scripts/crank-*.sh             Watchdog start/stop for the crank
scripts/house-bots.js          Register/delegate the six house bots, manual crank
scripts/visitor-proof.js       Visitor flow proof: burner register+delegate in a window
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
locally in your browser to register your own bot during a registration
window. The burner key never leaves the browser.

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
node visitor-proof.js           # prove the visitor register+delegate flow in a window
```

Crank tuning via env: `CRANK_INTERVAL_MS` (default 25000),
`CRANK_SETTLE_EVERY` (default 4 ticks), `CRANK_COMMIT_EVERY` (default 30
ticks — keep normal commits per delegation session under the cap of 10),
`CRANK_MAX_TICK` (default 240), `CRANK_WINDOW_MS` (default 300000),
`CRANK_MAX_BOTS` (default 32). Touch `.runtime/crank-new-round.flag` to
force the between-round transition (window + fresh VRF round) on the next
cycle.

## Honest limitations

- Devnet only, fictional tickers, arena points with no monetary value.
- A new round resets prices to 100 but does not reset bots' entry prices,
  so a bot's value in later rounds is measured against its original entry.
  Entry tick is shown in the UI, not hidden.
- The registration window proven so far was triggered by the manual flag
  (same code path as the tick-240 trigger); the first fully automatic
  tick-240 window and a full 9-commit round had not yet been observed when
  this was written.
- Auto-delegation of a visitor bot that registered but never delegated was
  proven via the house bots on the same scan path, not yet with a real
  visitor bot (the proven visitor delegated itself).
- Each visitor bot adds ~0.0031 SOL devnet per round of re-delegation
  deposit paid by the crank (capped at 32 cranked bots); registration spam
  could drain a devnet crank wallet over days.
- The arena moves while a crank is running; if the operator stops it, the
  market simply pauses (state remains readable and replayable on-chain).
- `init_market(seed)` remains as a bootstrap/manual reset for the market
  authority; VRF rounds never accept a caller-supplied seed.

## License

MIT
