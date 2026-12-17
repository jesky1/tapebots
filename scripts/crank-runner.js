// TapeBots crank runner — arena hidup terus (devnet saja, gasless di ER).
// Loop: tick ER tiap CRANK_INTERVAL_MS (default 25 dtk), settle+commit
// semua bot + market tiap CRANK_SETTLE_EVERY tick (default 4), ronde VRF
// segar (ER queue, flow terbukti 18 Des 2026) bila tick >= CRANK_MAX_TICK
// (default 240, ~100 menit/ronde) atau file flag new-round ada (sekali pakai).
// Dijalankan lewat crank-watchdog.sh (restart otomatis). Jangan jalankan
// dua runner bersamaan: pidfile guard di bawah menolak instance kedua.
const anchor = require("@coral-xyz/anchor");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const fs = require("fs");

const BASE = "https://api.devnet.solana.com";
const ER = "https://devnet-as.magicblock.app";
const EPHEMERAL_QUEUE = new PublicKey("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");
const DELEGATION_PROGRAM = "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";
const path = require("path");
const ROOT = path.join(__dirname, "..");
const RUNTIME = process.env.TAPEBOTS_RUNTIME || path.join(ROOT, ".runtime");
require("fs").mkdirSync(RUNTIME, { recursive: true });
const MAIN_KEYPAIR = process.env.BLITZ_KEYPAIR || path.join(RUNTIME, "devnet-keypair.json");
const HOUSE_FILE = process.env.HOUSE_BOTS_FILE || path.join(RUNTIME, "house-bots.json");
const IDL = path.join(ROOT, "idl", "tapebots.json");
const PID_FILE = path.join(RUNTIME, "crank-runner.pid");
const NEW_ROUND_FLAG = path.join(RUNTIME, "crank-new-round.flag");

const INTERVAL_MS = Number(process.env.CRANK_INTERVAL_MS || 25_000);
const SETTLE_EVERY = Number(process.env.CRANK_SETTLE_EVERY || 4);
const MAX_TICK = Number(process.env.CRANK_MAX_TICK || 240);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () =>
  new Date().toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" }) + " WIB";
const log = (...a) => console.log(`[${stamp()}]`, ...a);

let stopping = false;
process.on("SIGTERM", () => { stopping = true; log("SIGTERM diterima, berhenti sesudah siklus ini"); });
process.on("SIGINT", () => { stopping = true; log("SIGINT diterima, berhenti sesudah siklus ini"); });

// Guard satu instance: pidfile berisi pid hidup lain -> keluar.
if (fs.existsSync(PID_FILE)) {
  const old = Number(fs.readFileSync(PID_FILE, "utf8").trim());
  if (old && old !== process.pid) {
    try {
      process.kill(old, 0);
      console.error(`[${stamp()}] runner lain sudah hidup (pid ${old}), keluar`);
      process.exit(1);
    } catch (_) { /* pid lama mati, lanjut */ }
  }
}
fs.writeFileSync(PID_FILE, String(process.pid) + "\n");

async function send(conn, wallet, tx, label) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      tx.feePayer = wallet.publicKey;
      tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
      tx.sign(wallet.payer);
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
      for (let i = 0; i < 30; i++) {
        const st = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
        if (st && st.err) throw new Error(`${label} err ${sig} ${JSON.stringify(st.err)}`);
        if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
        await sleep(1500);
      }
      throw new Error(`${label} timeout konfirmasi ${sig}`);
    } catch (e) {
      lastErr = e;
      log(`  ${label} percobaan ${attempt} gagal: ${e.message || e}`);
      if (attempt < 3) await sleep(3000 * attempt);
    }
  }
  throw lastErr;
}

async function main() {
  const main = new anchor.Wallet(Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(MAIN_KEYPAIR, "utf8")))));
  const idl = JSON.parse(fs.readFileSync(IDL, "utf8"));
  const base = new Connection(BASE, "confirmed");
  const er = new Connection(ER, "confirmed");
  const bp = new anchor.Program(idl, new anchor.AnchorProvider(base, main, { commitment: "confirmed" }));
  const ep = new anchor.Program(idl, new anchor.AnchorProvider(er, main, { commitment: "confirmed" }));
  const [market] = PublicKey.findProgramAddressSync([Buffer.from("market")], bp.programId);
  const house = JSON.parse(fs.readFileSync(HOUSE_FILE, "utf8")).map((h) => {
    const kp = Keypair.fromSecretKey(Uint8Array.from(h.secret));
    const [botPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("bot"), kp.publicKey.toBuffer()], bp.programId);
    return { name: h.name, botPda };
  });
  const [mainBot] = PublicKey.findProgramAddressSync(
    [Buffer.from("bot"), main.publicKey.toBuffer()], bp.programId);
  const allBots = [{ name: "jesky (house seed)", botPda: mainBot }, ...house];

  log(`crank-runner start pid=${process.pid} program=${bp.programId.toBase58()} market=${market.toBase58()}`);
  log(`interval=${INTERVAL_MS}ms settleEvery=${SETTLE_EVERY} maxTick=${MAX_TICK} bots=${allBots.length}`);
  log(`balance SOL ${(await base.getBalance(main.publicKey)) / 1e9}`);

  async function settleAndCommitAll(reason) {
    for (const b of allBots) {
      const sig = await send(er, main, await ep.methods.settleBot()
        .accounts({ market, bot: b.botPda }).transaction(), "settle " + b.name);
      const st = await ep.account.bot.fetch(b.botPda);
      const c = await send(er, main, await ep.methods.commitBot()
        .accounts({ payer: main.publicKey, bot: b.botPda }).transaction(), "commit " + b.name);
      log(`  settle ${b.name} value=${st.value.toString()} tx=${sig} commit=${c}`);
    }
    const cm = await send(er, main, await ep.methods.commit()
      .accounts({ payer: main.publicKey }).transaction(), "commit market");
    log(`  commit market (${reason}) tx=${cm}`);
  }

  async function newRound(reason) {
    const before = await ep.account.market.fetch(market);
    log(`ronde segar (${reason}): sebelum round=${before.round} tick=${before.tick} status=${before.status}`);
    if (before.status === 1) {
      try { await settleAndCommitAll("sebelum ronde baru"); }
      catch (e) { log(`  settle/commit sebelum ronde baru gagal (lanjut): ${e.message || e}`); }
    }
    if (before.status !== 2) {
      const clientSeed = Number(before.round.toString()) & 0xff;
      const sig = await send(er, main, await ep.methods.requestRoundSeed(clientSeed).accounts({
        payer: main.publicKey, market, oracleQueue: EPHEMERAL_QUEUE,
      }).transaction(), "request_round_seed");
      log(`  request_round_seed (ER queue) tx=${sig} clientSeed=${clientSeed}`);
    } else {
      log("  status sudah 2 (VRF pending), tinggal tunggu callback");
    }
    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline && !stopping) {
      const m = await ep.account.market.fetch(market).catch(() => null);
      if (m && m.round.toString() !== before.round.toString() && m.status === 1) {
        log(`  VRF callback OK: round=${m.round} tick=${m.tick} seed=${m.seed.toString()}`);
        return true;
      }
      await sleep(3000);
    }
    log("  VRF callback TIDAK datang dalam 240 dtk, akan dicoba lagi siklus berikutnya");
    return false;
  }

  let cycle = 0;
  let consecFail = 0;
  let lastBalanceLog = Date.now();
  while (!stopping) {
    const cycleStart = Date.now();
    try {
      // Flag ronde segar manual: sekali pakai, dihapus sebelum jalan
      // supaya restart watchdog tidak mengulanginya.
      if (fs.existsSync(NEW_ROUND_FLAG)) {
        fs.unlinkSync(NEW_ROUND_FLAG);
        await newRound("flag manual");
      }
      const mk = await ep.account.market.fetch(market);
      if (mk.status === 2) {
        log(`round=${mk.round} status=2 VRF pending, tunggu callback`);
        await newRound("callback pending");
      } else if (mk.status !== 1) {
        log(`round=${mk.round} tick=${mk.tick} status=${mk.status} tidak live, tunggu`);
      } else if (Number(mk.tick.toString()) >= MAX_TICK) {
        await newRound(`tick ${mk.tick} >= max ${MAX_TICK}`);
      } else {
        const sig = await send(er, main,
          await ep.methods.tick().accounts({}).transaction(), "tick");
        cycle++;
        const after = await ep.account.market.fetch(market);
        log(`tick round=${after.round} tick=${after.tick} prices=[${after.prices.map((p) => (p.toNumber() / 1e6).toFixed(4)).join(",")}] tx=${sig}`);
        if (cycle % SETTLE_EVERY === 0) {
          await settleAndCommitAll(`tiap ${SETTLE_EVERY} tick`);
          const bm = await bp.account.market.fetch(market);
          log(`  base sesudah commit round=${bm.round} tick=${bm.tick}`);
        }
      }
      consecFail = 0;
      if (Date.now() - lastBalanceLog > 3600_000) {
        lastBalanceLog = Date.now();
        const bal = (await base.getBalance(main.publicKey)) / 1e9;
        log(`balance SOL ${bal}${bal < 0.05 ? " PERINGATAN saldo devnet rendah" : ""}`);
      }
    } catch (e) {
      consecFail++;
      log(`siklus gagal (${consecFail}x berturut): ${e.message || e}`);
      // Market kehilangan delegasi? Delegate ulang dari base (fee kecil).
      if (consecFail >= 3) {
        try {
          const owner = (await base.getAccountInfo(market)).owner.toBase58();
          if (owner !== DELEGATION_PROGRAM) {
            log(`market owner=${owner} bukan delegation, delegate ulang`);
            const sig = await send(base, main, await bp.methods.delegateMarket()
              .accounts({ payer: main.publicKey, pda: market }).transaction(), "delegate market");
            log(`delegate_market tx=${sig}`);
            await sleep(3000);
          }
        } catch (e2) { log(`cek/delegate ulang gagal: ${e2.message || e2}`); }
      }
    }
    const wait = Math.max(1000, INTERVAL_MS - (Date.now() - cycleStart));
    // Tidur terpotong supaya SIGTERM cepat terasa.
    for (let slept = 0; slept < wait && !stopping; slept += 1000) await sleep(Math.min(1000, wait - slept));
  }
  log("crank-runner berhenti bersih");
  try {
    if (Number(fs.readFileSync(PID_FILE, "utf8").trim()) === process.pid) fs.unlinkSync(PID_FILE);
  } catch (_) {}
}

main().catch((e) => { log("FATAL:", e.message || e); process.exit(1); });
