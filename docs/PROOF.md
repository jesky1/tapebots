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

## Known limitations (stated, not hidden)

- New rounds reset prices to 100 but not bots' entry prices; values in
  later rounds are measured against original entries.
- The tick-240 automatic round trigger shares the exact code path proven
  via the manual flag; multi-day crank endurance and long ER/VRF outages
  are handled by retry + watchdog restart but not yet observed over days.
- If no crank is running the market pauses; state stays readable and
  replayable on-chain.
