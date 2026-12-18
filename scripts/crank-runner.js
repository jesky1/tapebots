// TapeBots crank runner — arena hidup terus (devnet saja, gasless di ER).
//
// Siklus ronde (default): tick ER tiap 25 dtk, ronde 240 tick (~100 menit),
// settle semua bot di ER tiap 4 tick, commit ke base hanya di tick 4 dan
// tiap 30 tick (9 commit normal per sesi delegasi: tick 4,30,...,240). Alasan commit dibatasi:
// sponsored commit cap MagicBlock = 10 commit per akun terdelegasi; commit
// ke-11 gagal 0xA0000000 (terbukti 18 Des 2026, jesky bot cap di ronde 5
// tick 12 dengan jadwal lama commit tiap 4 tick). Commit-and-undelegate
// final tetap boleh sesudah cap, jadi transisi antar-ronde selalu bisa
// mendaratkan nilai akhir ke base.
//
// Jendela registrasi antar-ronde: saat tick >= CRANK_MAX_TICK atau file flag
// .runtime/crank-new-round.flag ada, crank (1) settle semua bot,
// (2) commit-and-undelegate semua bot + market ke base, (3) menahan window
// terbuka CRANK_WINDOW_MS (default 5 menit) — selama window, owner market
// PDA di base = program TapeBots, dan register_bot pengunjung bisa jalan di
// base layer, (4) delegate ulang semua bot (termasuk bot pengunjung yang
// baru terdaftar tapi belum terdelegasi, ditemukan via getProgramAccounts
// base) + market, (5) minta seed VRF ronde segar via ER queue. Rotasi
// undelegate/re-delegate ini juga me-reset kuota 10 commit tiap akun.
// Biaya rotasi: deposit delegasi ~0,003 SOL devnet per akun per ronde
// (diambil MagicBlock saat undelegate bila commit >= 2; docs resmi
// fees-and-commit-economics), dibayar payer delegate (wallet crank, kecuali
// bot pengunjung yang mendelegate sendiri di window pertamanya).
//
// Ketahanan: state window persisten di .runtime/crank-window.json —
// runner mati (kill -9 / SIGTERM) saat window terbuka akan dihidupkan
// watchdog dan melanjutkan window sampai closesAt semula, bukan menutup
// lebih awal atau meninggalkan market ter-undelegate selamanya. Error
// per-bot tidak menggagalkan bot lain; error cap commit tidak di-retry.
// Bot ditemukan on-chain via getProgramAccounts ER (akun Bot 107 byte),
// jadi bot pengunjung ikut settle/commit/rotasi tanpa daftar manual.
// Dijalankan lewat crank-watchdog.sh. Pidfile guard menolak runner kedua.
const anchor = require("@coral-xyz/anchor");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const fs = require("fs");

const BASE = "https://api.devnet.solana.com";
const ER = "https://devnet-as.magicblock.app";
const EPHEMERAL_QUEUE = new PublicKey("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");
const DELEGATION_PROGRAM = "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";
const BOT_ACCOUNT_SIZE = 107;
const path = require("path");
const ROOT = path.join(__dirname, "..");
const RUNTIME = process.env.TAPEBOTS_RUNTIME || path.join(ROOT, ".runtime");
require("fs").mkdirSync(RUNTIME, { recursive: true });
const MAIN_KEYPAIR = process.env.BLITZ_KEYPAIR || path.join(RUNTIME, "devnet-keypair.json");
const HOUSE_FILE = process.env.HOUSE_BOTS_FILE || path.join(RUNTIME, "house-bots.json");
const KNOWN_BOTS_FILE = path.join(RUNTIME, "known-bots.json");
const IDL = path.join(ROOT, "idl", "tapebots.json");
const PID_FILE = path.join(RUNTIME, "crank-runner.pid");
const NEW_ROUND_FLAG = path.join(RUNTIME, "crank-new-round.flag");
const WINDOW_STATE_FILE = path.join(RUNTIME, "crank-window.json");

const INTERVAL_MS = Number(process.env.CRANK_INTERVAL_MS || 25_000);
const SETTLE_EVERY = Number(process.env.CRANK_SETTLE_EVERY || 4);
const COMMIT_EVERY = Number(process.env.CRANK_COMMIT_EVERY || 30);
const MAX_TICK = Number(process.env.CRANK_MAX_TICK || 240);
const WINDOW_MS = Number(process.env.CRANK_WINDOW_MS || 300_000);
const MAX_BOTS = Number(process.env.CRANK_MAX_BOTS || 32);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = (d = new Date()) =>
  d.toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" }) + " WIB";
const log = (...a) => console.log(`[${stamp()}]`, ...a);
const isCapError = (e) =>
  /sponsored commit limit|0xa0000000/i.test(String((e && e.message) || e));

let stopping = false;
process.on("SIGTERM", () => { stopping = true; log("SIGTERM diterima, berhenti sesudah fase ini"); });
process.on("SIGINT", () => { stopping = true; log("SIGINT diterima, berhenti sesudah fase ini"); });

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
      if (isCapError(e)) { e.cap = true; throw e; } // cap tidak sembuh dengan retry
      log(`  ${label} percobaan ${attempt} gagal: ${e.message || e}`);
      if (attempt < 3) await sleep(3000 * attempt);
    }
  }
  throw lastErr;
}

function readWindowState() {
  try { return JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, "utf8")); }
  catch (_) { return null; }
}
function writeWindowState(s) {
  fs.writeFileSync(WINDOW_STATE_FILE, JSON.stringify(s, null, 2) + "\n");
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
    return { name: h.name, owner: kp.publicKey, botPda };
  });
  const [mainBot] = PublicKey.findProgramAddressSync(
    [Buffer.from("bot"), main.publicKey.toBuffer()], bp.programId);
  const seedBots = [{ name: "jesky (house seed)", owner: main.publicKey, botPda: mainBot }, ...house];
  let knownBots = seedBots; // daftar terakhir yang diketahui (fallback discovery)
  const cappedBots = new Set(); // botPda yang kena sponsored commit cap sesi ini
  let marketCapped = false;

  log(`crank-runner start pid=${process.pid} program=${bp.programId.toBase58()} market=${market.toBase58()}`);
  log(`interval=${INTERVAL_MS}ms settleEvery=${SETTLE_EVERY} commitEvery=${COMMIT_EVERY} maxTick=${MAX_TICK} windowMs=${WINDOW_MS} seedBots=${seedBots.length}`);
  try { log(`balance SOL ${(await base.getBalance(main.publicKey)) / 1e9}`); }
  catch (e) { log(`balance awal gagal dibaca (lanjut): ${e.message || e}`); }

  const botName = (botPda, owner) => {
    const seed = seedBots.find((b) => b.botPda.equals(botPda));
    if (seed) return seed.name;
    try {
      const known = JSON.parse(fs.readFileSync(KNOWN_BOTS_FILE, "utf8"));
      if (known[botPda.toBase58()]) return known[botPda.toBase58()];
    } catch (_) {}
    return `visitor ${owner.toBase58().slice(0, 4)}…${owner.toBase58().slice(-4)}`;
  };

  // Discovery bot terdelegasi dari ER; owner ada di byte 8..40 akun Bot.
  async function refreshBots() {
    try {
      const accs = await er.getProgramAccounts(bp.programId, {
        filters: [{ dataSize: BOT_ACCOUNT_SIZE }],
      });
      let bots = accs.map((a) => {
        const owner = new PublicKey(a.account.data.slice(8, 40));
        return { name: botName(a.pubkey, owner), owner, botPda: a.pubkey };
      });
      // Seed/known dulu, lalu sisanya; cap supaya spam bot tidak membebani crank.
      bots.sort((x, y) => {
        const xs = seedBots.some((b) => b.botPda.equals(x.botPda)) ? 0 : 1;
        const ys = seedBots.some((b) => b.botPda.equals(y.botPda)) ? 0 : 1;
        return xs - ys || x.botPda.toBase58().localeCompare(y.botPda.toBase58());
      });
      if (bots.length > MAX_BOTS) {
        log(`  discovery ${bots.length} bot > MAX_BOTS ${MAX_BOTS}, hanya ${MAX_BOTS} pertama yang di-crank`);
        bots = bots.slice(0, MAX_BOTS);
      }
      if (bots.length) knownBots = bots;
      return knownBots;
    } catch (e) {
      log(`  discovery bot ER gagal (pakai daftar terakhir ${knownBots.length}): ${e.message || e}`);
      return knownBots;
    }
  }

  async function settleAll({ commit, reason }) {
    const bots = await refreshBots();
    for (const b of bots) {
      try {
        const sig = await send(er, main, await ep.methods.settleBot()
          .accounts({ market, bot: b.botPda }).transaction(), "settle " + b.name);
        const st = await ep.account.bot.fetch(b.botPda);
        let commitInfo = "";
        if (commit && !cappedBots.has(b.botPda.toBase58())) {
          try {
            const c = await send(er, main, await ep.methods.commitBot()
              .accounts({ payer: main.publicKey, bot: b.botPda }).transaction(), "commit " + b.name);
            commitInfo = ` commit=${c}`;
          } catch (e) {
            if (e.cap) {
              cappedBots.add(b.botPda.toBase58());
              log(`  commit ${b.name} kena sponsored commit cap (10/sesi), dilewati sampai rotasi window berikutnya`);
            } else throw e;
          }
        }
        log(`  settle ${b.name} value=${st.value.toString()} tx=${sig}${commitInfo}`);
      } catch (e) {
        log(`  settle ${b.name} gagal (lanjut bot lain): ${e.message || e}`);
      }
    }
    if (commit && !marketCapped) {
      try {
        const cm = await send(er, main, await ep.methods.commit()
          .accounts({ payer: main.publicKey }).transaction(), "commit market");
        log(`  commit market (${reason}) tx=${cm}`);
      } catch (e) {
        if (e.cap) {
          marketCapped = true;
          log("  commit market kena sponsored commit cap, dilewati sampai rotasi window berikutnya");
        } else log(`  commit market gagal (lanjut): ${e.message || e}`);
      }
    }
  }

  async function baseOwner(pubkey) {
    const info = await base.getAccountInfo(pubkey);
    return info ? info.owner.toBase58() : null;
  }
  async function waitBaseOwner(pubkey, delegated, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const owner = await baseOwner(pubkey).catch(() => null);
      if (owner && (owner === DELEGATION_PROGRAM) === delegated) return owner;
      await sleep(2000);
    }
    log(`  ${label}: owner base belum ${delegated ? "delegation" : "program"} sesudah ${timeoutMs}ms (owner terakhir ${await baseOwner(pubkey).catch(() => "?")})`);
    return null;
  }

  // Commit-and-undelegate semua bot + market. Boleh sesudah cap (final).
  async function undelegateAll(bots) {
    for (const b of bots) {
      try {
        const sig = await send(er, main, await ep.methods.undelegateBot()
          .accounts({ payer: main.publicKey, bot: b.botPda }).transaction(), "undelegate " + b.name);
        log(`  undelegate ${b.name} tx=${sig}`);
      } catch (e) { log(`  undelegate ${b.name} gagal (lanjut): ${e.message || e}`); }
    }
    const sig = await send(er, main, await ep.methods.undelegate()
      .accounts({ payer: main.publicKey }).transaction(), "undelegate market");
    log(`  undelegate market tx=${sig}`);
    await waitBaseOwner(market, false, 90_000, "market undelegate");
    for (const b of bots) await waitBaseOwner(b.botPda, false, 30_000, `bot ${b.name} undelegate`);
    log(`  owner base market sekarang ${await baseOwner(market)} (program=${bp.programId.toBase58()})`);
  }

  // Delegate ulang: bot transisi + seed + bot pengunjung terdaftar di base
  // yang belum terdelegasi (gPA base hanya mengembalikan akun milik program,
  // yaitu tepat bot yang belum terdelegasi) + market.
  async function delegateAll(transitionBots) {
    const byPda = new Map();
    for (const b of [...transitionBots, ...seedBots]) byPda.set(b.botPda.toBase58(), b);
    try {
      const accs = await base.getProgramAccounts(bp.programId, {
        filters: [{ dataSize: BOT_ACCOUNT_SIZE }],
      });
      for (const a of accs) {
        if (byPda.has(a.pubkey.toBase58())) continue;
        const owner = new PublicKey(a.account.data.slice(8, 40));
        byPda.set(a.pubkey.toBase58(), { name: botName(a.pubkey, owner), owner, botPda: a.pubkey });
        log(`  bot belum terdelegasi ditemukan di base: ${botName(a.pubkey, owner)} ${a.pubkey.toBase58()}`);
      }
    } catch (e) { log(`  scan bot base gagal (lanjut daftar transisi): ${e.message || e}`); }
    let bots = [...byPda.values()];
    if (bots.length > MAX_BOTS) bots = bots.slice(0, MAX_BOTS);
    const balBefore = await base.getBalance(main.publicKey).catch(() => null);
    for (const b of bots) {
      try {
        if ((await baseOwner(b.botPda)) === DELEGATION_PROGRAM) {
          log(`  delegate ${b.name}: sudah terdelegasi, lewati`);
          continue;
        }
        const sig = await send(base, main, await bp.methods.delegateBot(b.owner)
          .accounts({ payer: main.publicKey, pda: b.botPda }).transaction(), "delegate " + b.name);
        log(`  delegate ${b.name} tx=${sig}`);
      } catch (e) { log(`  delegate ${b.name} gagal (lanjut): ${e.message || e}`); }
    }
    if ((await baseOwner(market)) !== DELEGATION_PROGRAM) {
      const sig = await send(base, main, await bp.methods.delegateMarket()
        .accounts({ payer: main.publicKey, pda: market }).transaction(), "delegate market");
      log(`  delegate market tx=${sig}`);
    } else log("  delegate market: sudah terdelegasi, lewati");
    await waitBaseOwner(market, true, 90_000, "market delegate");
    for (const b of bots) await waitBaseOwner(b.botPda, true, 30_000, `bot ${b.name} delegate`);
    await sleep(3000); // beri ER waktu meng-clone akun terdelegasi
    cappedBots.clear();
    marketCapped = false;
    if (balBefore !== null) {
      const balAfter = await base.getBalance(main.publicKey).catch(() => null);
      if (balAfter !== null) {
        log(`  balance SOL sesudah delegate ${(balAfter / 1e9).toFixed(8)} (delta ${((balAfter - balBefore) / 1e9).toFixed(8)}, deposit delegasi ${bots.length} bot + market)`);
      }
    }
    return bots;
  }

  async function requestVrfAndWait(beforeRound) {
    const cur = await ep.account.market.fetch(market);
    if (cur.status !== 2) {
      const clientSeed = Number(cur.round.toString()) & 0xff;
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
      if (m && m.round.toString() !== String(beforeRound) && m.status === 1) {
        const eta = new Date(Date.now() + MAX_TICK * INTERVAL_MS);
        log(`  VRF callback OK: round=${m.round} tick=${m.tick} seed=${m.seed.toString()}`);
        log(`  window registrasi berikutnya kira-kira ${stamp(eta)} (tick ${MAX_TICK}, sesudah settle+undelegate ~1 menit)`);
        return true;
      }
      await sleep(3000);
    }
    log("  VRF callback TIDAK datang dalam 240 dtk / berhenti, dicoba lagi siklus berikutnya");
    return false;
  }

  // Tutup window: delegate ulang lalu ronde VRF segar.
  async function closeWindow(state, transitionBots) {
    log(`WINDOW_CLOSED roundEnded=${state.roundEnded} ditutup ${stamp()}`);
    const bots = await delegateAll(transitionBots);
    knownBots = bots;
    const before = await ep.account.market.fetch(market).catch(() => null);
    const beforeRound = before ? before.round.toString() : state.roundEnded;
    let ok = false;
    try { ok = await requestVrfAndWait(beforeRound); }
    catch (e) { log(`  request VRF sesudah window gagal (lanjut siklus berikutnya): ${e.message || e}`); }
    writeWindowState({
      open: false,
      lastOpenedAt: state.openedAt || null,
      lastClosedAt: new Date().toISOString(),
      roundEnded: state.roundEnded,
      nextRound: ok ? Number(beforeRound) + 1 : null,
      windowMs: WINDOW_MS,
      maxTick: MAX_TICK,
      intervalMs: INTERVAL_MS,
      nextWindowEta: new Date(Date.now() + MAX_TICK * INTERVAL_MS).toISOString(),
    });
    return ok;
  }

  async function holdWindow(state) {
    const remain = state.closesAtMs - Date.now();
    log(`WINDOW_OPEN roundEnded=${state.roundEnded} dibuka ${stamp(new Date(state.openedAtMs))} ditutup ${stamp(new Date(state.closesAtMs))} (${Math.max(0, Math.round(remain / 1000))} dtk lagi) — register_bot jalan di base selama owner market=${bp.programId.toBase58()}`);
    while (Date.now() < state.closesAtMs) {
      if (stopping) {
        const e = new Error("berhenti saat window terbuka; state window dipertahankan untuk restart");
        e.stopDuringWindow = true;
        throw e;
      }
      await sleep(Math.min(1000, state.closesAtMs - Date.now()));
    }
  }

  // Transisi penuh antar-ronde: settle -> undelegate -> window -> delegate -> VRF.
  async function transition(reason) {
    try { fs.unlinkSync(NEW_ROUND_FLAG); } catch (_) {}
    const before = await ep.account.market.fetch(market);
    log(`transisi antar-ronde (${reason}): sebelum round=${before.round} tick=${before.tick} status=${before.status}`);
    if (before.status === 1) {
      try { await settleAll({ commit: false, reason: "settle akhir ronde" }); }
      catch (e) { log(`  settle akhir ronde gagal (lanjut undelegate): ${e.message || e}`); }
    }
    const bots = await refreshBots();
    try {
      await undelegateAll(bots);
    } catch (e) {
      // Undelegate market gagal di tengah: pulihkan delegasi bot yang sudah
      // ter-undelegate supaya ronde lama bisa lanjut, window dicoba lagi
      // di transisi berikutnya.
      log(`  undelegate transisi gagal (${e.message || e}), memulihkan delegasi`);
      await delegateAll(bots).catch((e2) => log(`  pemulihan delegasi gagal: ${e2.message || e2}`));
      throw e;
    }
    const now = Date.now();
    const state = {
      open: true,
      openedAt: new Date(now).toISOString(),
      openedAtMs: now,
      closesAt: new Date(now + WINDOW_MS).toISOString(),
      closesAtMs: now + WINDOW_MS,
      roundEnded: Number(before.round.toString()),
      reason,
      windowMs: WINDOW_MS,
      maxTick: MAX_TICK,
      intervalMs: INTERVAL_MS,
    };
    writeWindowState(state);
    await holdWindow(state);
    return closeWindow(state, bots);
  }

  // Runner (re)start saat window terbuka: lanjutkan sampai closesAt semula.
  async function resumeWindow(state) {
    log(`window terbuka ditemukan di state (roundEnded=${state.roundEnded}, closesAt=${stamp(new Date(state.closesAtMs))}), melanjutkan window`);
    try { fs.unlinkSync(NEW_ROUND_FLAG); } catch (_) {}
    await holdWindow(state);
    // Bot yang harus di-delegate ulang ditemukan delegateAll via scan base +
    // seed; bot pengunjung yang mendelegate sendiri sudah terdelegasi.
    return closeWindow(state, knownBots);
  }

  let consecFail = 0;
  let lastBalanceLog = Date.now();
  while (!stopping) {
    const cycleStart = Date.now();
    try {
      const windowState = readWindowState();
      const owner = await baseOwner(market);
      if (windowState && windowState.open && owner !== DELEGATION_PROGRAM) {
        await resumeWindow(windowState);
      } else if (owner !== DELEGATION_PROGRAM) {
        // Market ter-undelegate tanpa window tercatat (mis. manual / crash
        // sebelum state tertulis): pulihkan dengan delegate ulang.
        log(`market owner base=${owner} bukan delegation dan tidak ada window terbuka tercatat, delegate ulang (recovery)`);
        if (windowState && windowState.open) writeWindowState({ ...windowState, open: false });
        const bm = await bp.account.market.fetch(market).catch(() => null);
        const bots = await delegateAll(knownBots);
        knownBots = bots;
        if (bm && Number(bm.tick.toString()) >= MAX_TICK && bm.status === 1) {
          await requestVrfAndWait(bm.round.toString());
        }
      } else {
        if (windowState && windowState.open) {
          // State bilang terbuka tapi market sudah terdelegasi (ditutup pihak
          // lain): bersihkan state supaya tidak nyangkut.
          log("state window terbuka tapi market sudah terdelegasi, state dibersihkan");
          writeWindowState({ ...windowState, open: false });
        }
        const mk = await ep.account.market.fetch(market);
        if (mk.status === 2) {
          log(`round=${mk.round} status=2 VRF pending, tunggu callback (flag ronde segar tidak dikonsumsi)`);
          await requestVrfAndWait(Number(mk.round.toString()));
        } else if (mk.status !== 1) {
          log(`round=${mk.round} tick=${mk.tick} status=${mk.status} tidak live, tunggu`);
        } else if (fs.existsSync(NEW_ROUND_FLAG)) {
          await transition("flag manual");
        } else if (Number(mk.tick.toString()) >= MAX_TICK) {
          await transition(`tick ${mk.tick} >= max ${MAX_TICK}`);
        } else {
          const sig = await send(er, main,
            await ep.methods.tick().accounts({}).transaction(), "tick");
          const after = await ep.account.market.fetch(market);
          const tick = Number(after.tick.toString());
          log(`tick round=${after.round} tick=${after.tick} prices=[${after.prices.map((p) => (p.toNumber() / 1e6).toFixed(4)).join(",")}] tx=${sig}`);
          if (tick % SETTLE_EVERY === 0) {
            const commit = tick === SETTLE_EVERY || tick % COMMIT_EVERY === 0;
            await settleAll({ commit, reason: `tick ${tick}` });
            if (commit) {
              const bm = await bp.account.market.fetch(market).catch(() => null);
              if (bm) log(`  base sesudah commit round=${bm.round} tick=${bm.tick}; window berikutnya kira-kira ${stamp(new Date(Date.now() + (MAX_TICK - tick) * INTERVAL_MS))}`);
            }
          }
        }
      }
      consecFail = 0;
      if (Date.now() - lastBalanceLog > 3600_000) {
        lastBalanceLog = Date.now();
        try {
          const bal = (await base.getBalance(main.publicKey)) / 1e9;
          log(`balance SOL ${bal}${bal < 0.05 ? " PERINGATAN saldo devnet rendah" : ""}`);
        } catch (e) { log(`balance gagal dibaca (lanjut): ${e.message || e}`); }
      }
    } catch (e) {
      if (e.stopDuringWindow) { log(e.message); break; }
      consecFail++;
      log(`siklus gagal (${consecFail}x berturut): ${e.message || e}`);
    }
    const wait = Math.max(1000, INTERVAL_MS - (Date.now() - cycleStart));
    for (let slept = 0; slept < wait && !stopping; slept += 1000) await sleep(Math.min(1000, wait - slept));
  }
  log("crank-runner berhenti bersih");
  try {
    if (Number(fs.readFileSync(PID_FILE, "utf8").trim()) === process.pid) fs.unlinkSync(PID_FILE);
  } catch (_) {}
}

main().catch((e) => { log("FATAL:", e.message || e); process.exit(1); });
