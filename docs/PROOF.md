# TapeBots — on-chain proof (Solana devnet)

All evidence below was produced on Solana devnet against the live program
`6q8Jqecs95yUNQWBuDeCpBNaJZuHLDjTWbt9vM8N81t` and market PDA
`5e3oV3pxYBikVcJRSyyzRNEMtPdedV9onozTqcfmYQfT`. Arena points only, no real
money. Addresses are for verification — never send funds to them.

## 1. VRF round seed, base queue (17 Dec 2026)

`node scripts/tapebots-vrf-devnet.js` exited `VRF_ROUND_OK`:

- Request: `L6zy9fKbukxKwZKkdcU7tmjczvVPQ3LaH3LUZPorKbpKEqBBa8ykFC1iWghskmU2vf1z4gpUjBqJvuP185ppWQq`
- Callback: `RzpZszAgsGf4ENZ4Gj7nRXMuke4wse5wzPmw98AKCn3mfSrmsFkZucygUZxGsFQRybzno7brmkeMZ7kCbeupmrC`
  — log carries the full 32-byte randomness and
  `round 2 live, VRF seed 11203429179308882592`
- 3 ER ticks, then local replay of prices from the VRF seed matched the
  ER prices exactly (`replayMatch: true`):
  `[101.0051, 104.3220, 99.7324, 91.7851, 103.9525]`
- `tick_and_commit`: `3onSLvDdiyJ88DEwJobL5K8fvpoRGvzFwEoM375TxjkyxiVbeVNk1PrcL4vqRDZDgUuEKiKLTA7NzmUcXsUG3Hzw`
  — base layer then showed round 2, tick 4.

## 2. VRF round seed, ER queue + bot settlement (18 Dec 2026)

`node scripts/tapebots-vrf-devnet.js --queue er` exited `VRF_ROUND_OK`
with the market delegated the whole time:

- Request (ER): `29jCGaSt7e75Mzwfxt5vuba6ZTQ2HdGLCCpHbGvLbpjbmUH9qhzorBYhXe6dijsnZGApNsqdTfsh4ZuCfLwU8XCH`
- Callback (ER): `87Ab861khoNkcLm2D6F9Lr5pdLPER1hL3uKEWrZDG3ksz6ndZF2H4iBE8MS5XXUifrTeebwS1DTmaFxhVDVzNXY`
  — `round 3 live, VRF seed 7979331892316343006`, replay matched exactly
- `tick_and_commit`: `5MCFYR48Bc1PJ8eZK7rpZZD8VwyMJVMdbMLA7t1SS4duQHKw8aDfj3n8NYLau5VS9mxubh9mmmkzaSi7xYw7f42G`
- Operator devnet balance unchanged across the whole ER flow (gasless).

Bot settlement in the rollup, same day:

- `delegate_bot`: `31uY6fi5X1jjNotaaWdJLupK9xcsoC8k6rmhG9FYvU7UY6L5okRUALQyYk2j9RnV72YkJ4QMiBygpDRjLdoETZBa`
- `settle_bot` (ER): `2CdsjZdeLtdJLrAkbRbNdn1fDG3CFambuCXv8tBpaCFxXEWF9m1LQ1ob6DVa4KA1QYs1sx4QWCymmNHcMYkqsTXi`
  — log `value 1001226`, matching a hand calculation from weights ×
  price/entry (round 2, tick 4)
- `commit_bot` (ER → base): `37E4f4sFzkwk9QtvSSyE4XKAwACJrZjQ9KvuQas8ifzYtSyNqxkE6Lj9wweXiQR8cX8M7rLQu42YnghkM6ChRFCj`
  — base-layer bot value after commit: 1,001,226.

Six bots (five house bots — Momentum Max, Mean-Revert Mia, Degen Dario,
Steady Sinta, Ember Hunter — plus the operator bot) were delegated,
settled, and committed; the base-layer leaderboard at round 3 tick 24 read:
Ember Hunter 1,010,326 · Mean-Revert Mia 968,886 · Steady Sinta 967,125 ·
operator bot 966,780 · Degen Dario 952,602 · Momentum Max 952,210.
House bots entered at tick 4 of round 3, the operator bot at tick 0 of
round 1; entry ticks are displayed in the UI.

## 3. Autonomous crank (18 Dec 2026)

`scripts/crank-runner.js` under `scripts/crank-watchdog.sh` ran the arena
unattended: ER tick every ~25 s, settle + commit all bots and the market
every 4 ticks, fresh VRF round via the ER queue on demand or at tick 240.

- Round 4 opened by the crank itself: settle/commit round 3, market commit
  `4avGkYfR466iS4S59CWs6a7BBgAFwfD499RH8Az64SXSTjUQXc4n7CCfoCFBLt5hcPRCsK3KZ7RiySZjMoQnj9Mf`,
  VRF request `2ZDcFaxGLpMw1RokGBWXaZdEqxWzQ9yyZv7N66S7VKPyrPxuzvz5YCYMb1ocdfab32wWb3ciuMA6dVJji2LtjD5J`,
  callback delivered seed `840110521714051767`.
- Ticks advanced on schedule (tick 1 → 4 → settle/commit → tick 8 →
  settle/commit → tick 10) with base layer trailing by one commit cycle,
  exactly as designed; independent probe confirmed ER round 4 tick 10
  prices `[94.7081, 112.9587, 101.1219, 102.0755, 97.0849]`.
- Watchdog recovery tested by killing the runner: restarted within 5 s and
  ticking resumed.
- Operator devnet balance identical before and after the run — every tick,
  settle, commit, and the VRF round in the ER cost zero SOL.

## 4. Local tests

`cargo test -p tapebots --lib`: 6 passed, including VRF seed derivation
(deterministic, last randomness byte matters, never zero) and exact price
replay from a VRF seed. Program built with `cargo build-sbf --arch v3`.

## 5. Registration window, sponsored-commit cap, visitor bot (18 Dec 2026)

Two gaps were found and fixed live. First, while a round is live the market
is delegated, so `register_bot` cannot run (base layer: Anchor rejects an
account owned by the delegation program; ER: a new bot PDA is "Account is
immutable" — both proven by simulation). Second, from round 5 tick 12
`commit_bot` failed repeatedly with `0xA0000000` and took the whole
settle+commit down with it (base layer stuck at tick 8). Simulation gave
the exact message: "sponsored commit limit exceeded … reserved commit ID
11 exceeds the limit of 10. Undelegate and re-delegate the account or use
a delegated account as the payer" — matching MagicBlock's official
fees-and-commit-economics docs: without a delegated fee payer, a delegated
account may commit 10 times, the 11th fails, and a final
commit-and-undelegate remains allowed after the cap. The old
commit-every-4-ticks schedule (60 commits per 240-tick round) was
guaranteed to hit the cap mid-round.

The crank now: settles all bots in the ER every 4 ticks (gasless), commits
to base only at tick 4 and every 30 ticks (ticks 4, 30, …, 240 = 9 normal
commits per delegation session, cap 10, margin 1), never retries a cap
error, and isolates per-bot failures. At tick 240 (or a manual flag) it
settles everything, commit-and-undelegates all bots + market, holds a
**5-minute registration window** open (market PDA base-layer owner = the
TapeBots program while open — the authoritative signal; the ER owner is
always the program), then re-delegates everything — including visitor
bots discovered via `getProgramAccounts` on base (107-byte Bot accounts,
capped at 32 cranked bots) — and requests a fresh VRF seed via the ER
queue. The rotation also resets every account's 10-commit quota. Cycle:
240 ticks × 25 s + 5-minute window + transitions ≈ **106 minutes**
window-to-window. Measured rotation cost: re-delegating 6 bots + market
spent 0.02163188 SOL devnet (~0.003 SOL/account delegation deposit, no
undelegate refund once commits ≥ 2, per the docs), i.e. ~0.025 SOL devnet
per round with 7 bots + market. ER ticks/settles/commits/VRF remain
gasless.

Live window + visitor flow, end to end (18 Dec 2026, WIB):

- 04:36:20 transition: settle 6 bots, undelegate 6 bots + market (market
  tx `2QWCiTBUyjaaji4DTcV7tQnquA7HGw6vqucEu6kRrkfiP8DYKGwoagviD3k1d6xQcwdDiecEvD9hZnkTySecXyJH`),
  base owner of the market = program.
- **WINDOW_OPEN 04:36:30–04:41:30** (exactly 300 s). Window state is
  persisted, so a runner killed mid-window resumes until the original
  close time (proven below).
- Visitor proof (`scripts/visitor-proof.js`): fresh burner
  `4S6tKJKi7Zb9QdyvhoLDb4mK8XrQuhY64MgfMTqpdzDS`. The cluster RPC faucet
  rejected the airdrop (`410 Gone … The RPC faucet is closed on this
  cluster`), so the burner was funded with 0.01 devnet SOL from the crank
  wallet (tx
  `3YktVVNQbPAyYLP3yPWZy8Cwb8D8UQ8f2UFp7bK6BgTCuiZ5aXADLqQhRuAZiogsgGhjLpeYSRG3TLV7kkntLvqd`)
  — stated honestly; a real visitor funds a burner via the web faucet.
- `register_bot` (strategy 6, weights [3000, 2000, 2000, 1500, 1500])
  inside the live window: tx
  `54L5436cjhADemYFnhERXksv633gBvcVN9BQo9zyXgoQFQaPoZ9ZjUUZgRjGqmFfwAiRXV32mzpphaFjkDDfWfpe`,
  bot PDA `3Gj4rwbgKCKTMgw3GSadvSd3LrSpa96Cg19fux4iPV1A`. `delegate_bot`
  paid by the burner: tx
  `21yMKRygwyurDy1n5FwK7SAsoYh82HZcejP8689j2bbDgsjVrjWUyfQq8DTkXH3vQH2Soeojn57kCySUs4GxZ3Ps`.
  Burner spent 0.003733205 SOL total (register rent + delegation deposit +
  fees).
- 04:41:30 window closed → re-delegate 6 house bots + market (Visitor
  Proof already delegated) → `request_round_seed` ER tx
  `4ui5fYcXSkphAxbVZMA97URBftarbBf82NZeBC8Pkx9657gWwjDpB5Pmm5pLb8XSLBJRY2GKBUVxXyyGuvdi4MsW`
  → VRF callback opened **round 6, tick 0, seed 5049420189039418074**.
- Round 6 tick 4: the crank settled + committed **7 bots including Visitor
  Proof** (value 972,115; settle tx
  `2SkiHZdSLQhzpT19KzQD7ijYbJp5Z5R84nhW57LpDA7hRe2kRKSX2vsrh6zBwy6eQjNxtNc3hthv1KUyP9FxzPg3`,
  commit tx
  `28bAvSEdBn9ZqLAmrrgf8s7ZRfvjju5CwiDKvyc96aqWz1tLQjNsAkAPWNctKKivRqawgn1mcTH93KXxMu6Sjh6E`).
  Independent probe: ER leaderboard 7 bots, Visitor Proof #6 at 972,115,
  base-layer PDA value identical (commit snapshot landed), and a simulated
  `commit_bot` for the previously capped bot passed again — the rotation
  reset the quota.

Resilience, tested live: `kill -9` on the runner at 04:37:01, mid-window →
watchdog restarted it within 5 s → the new runner read the persisted
window state and held the window until the original 04:41:30 close (no
early close, no stuck undelegated market) → round 6 opened on schedule.
A failed balance read no longer kills the loop (previously a watchdog
restart loop when an RPC fetch failed).

Honest notes: entry prices are not reset between rounds, so Visitor
Proof's round-6 value is measured against its entry at round 5's final
prices (entry tick shown in the UI). Not yet observed when this was
written: the fully automatic tick-240 window trigger (the proven window
used the manual flag, same code path), a full 9-commit round, auto-
delegation of a visitor bot that never delegated itself (proven via house
bots on the same base-scan path), and multi-day endurance. Each visitor
bot adds ~0.0031 SOL devnet/round of re-delegation deposit paid by the
crank, so registration spam could drain a devnet crank wallet over days.

## Known limitations (stated, not hidden)

- New rounds reset prices to 100 but not bots' entry prices; values in
  later rounds are measured against original entries.
- The tick-240 automatic round trigger shares the exact code path proven
  via the manual flag; multi-day crank endurance and long ER/VRF outages
  are handled by retry + watchdog restart but not yet observed over days.
- If no crank is running the market pauses; state stays readable and
  replayable on-chain.
