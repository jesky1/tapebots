// TapeBots house bots + crank (devnet only).
// Usage:
//   node house-bots.js setup          create/fund/register/delegate house bots
//   node house-bots.js crank [ticks]  tick ER, settle all bots, commit
// House keypairs are devnet-only, stored chmod 600 in .runtime/ (gitignored, never commit it).
const anchor = require("@coral-xyz/anchor");
const { Connection, Keypair, PublicKey, SystemProgram, Transaction } = require("@solana/web3.js");
const fs = require("fs");

const BASE = "https://api.devnet.solana.com";
const ER = "https://devnet-as.magicblock.app";
const path = require("path");
const ROOT = path.join(__dirname, "..");
const RUNTIME = process.env.TAPEBOTS_RUNTIME || path.join(ROOT, ".runtime");
require("fs").mkdirSync(RUNTIME, { recursive: true });
const MAIN_KEYPAIR = process.env.BLITZ_KEYPAIR || path.join(RUNTIME, "devnet-keypair.json");
const HOUSE_FILE = process.env.HOUSE_BOTS_FILE || path.join(RUNTIME, "house-bots.json");
const IDL = path.join(ROOT, "idl", "tapebots.json");
const DELEGATION_PROGRAM = "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";

// strategy id, name, weights bps (APEX BOLT CIPHER DRIFT EMBER)
const HOUSE = [
  { strategy: 1, name: "Momentum Max", weights: [4000, 2500, 1500, 1000, 1000] },
  { strategy: 2, name: "Mean-Revert Mia", weights: [1000, 1000, 3000, 3000, 2000] },
  { strategy: 3, name: "Degen Dario", weights: [6000, 1000, 1000, 1000, 1000] },
  { strategy: 4, name: "Steady Sinta", weights: [2000, 2000, 2000, 2000, 2000] },
  { strategy: 5, name: "Ember Hunter", weights: [500, 500, 1000, 2000, 6000] },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function send(conn, wallet, tx, label) {
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(wallet.payer);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  for (let i = 0; i < 60; i++) {
    const st = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
    if (st && st.err) throw new Error(`${label} err ${sig} ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
    await sleep(2000);
  }
  throw new Error(`${label} timeout ${sig}`);
}

function loadHouse() {
  if (fs.existsSync(HOUSE_FILE)) return JSON.parse(fs.readFileSync(HOUSE_FILE, "utf8"));
  const bots = HOUSE.map((h) => ({ ...h, secret: Array.from(Keypair.generate().secretKey) }));
  fs.writeFileSync(HOUSE_FILE, JSON.stringify(bots, null, 2), { mode: 0o600 });
  fs.chmodSync(HOUSE_FILE, 0o600);
  return bots;
}

async function main() {
  const mode = process.argv[2] || "crank";
  const main = new anchor.Wallet(Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(MAIN_KEYPAIR, "utf8")))));
  const idl = JSON.parse(fs.readFileSync(IDL, "utf8"));
  const base = new Connection(BASE, "confirmed");
  const er = new Connection(ER, "confirmed");
  const bp = new anchor.Program(idl, new anchor.AnchorProvider(base, main, { commitment: "confirmed" }));
  const ep = new anchor.Program(idl, new anchor.AnchorProvider(er, main, { commitment: "confirmed" }));
  const [market] = PublicKey.findProgramAddressSync([Buffer.from("market")], bp.programId);
  const house = loadHouse().map((h) => ({
    ...h, kp: Keypair.fromSecretKey(Uint8Array.from(h.secret)),
  }));
  for (const h of house) {
    h.wallet = new anchor.Wallet(h.kp);
    [h.botPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("bot"), h.kp.publicKey.toBuffer()], bp.programId);
  }
  const [mainBot] = PublicKey.findProgramAddressSync(
    [Buffer.from("bot"), main.publicKey.toBuffer()], bp.programId);
  const allBots = [{ name: "jesky (house seed)", botPda: mainBot }, ...house];

  if (mode === "setup") {
    // register_bot reads the market account, which Anchor rejects while
    // delegated (owner = delegation program) and the ER rejects creating
    // a non-delegated bot PDA (immutable). So: undelegate market first,
    // register on base, delegate everything back at the end.
    const marketOwner = (await base.getAccountInfo(market)).owner.toBase58();
    if (marketOwner === DELEGATION_PROGRAM) {
      const sig = await send(er, main, await ep.methods.undelegate()
        .accounts({ payer: main.publicKey }).transaction(), "undelegate market");
      console.log("undelegate market tx", sig);
      for (let i = 0; i < 30; i++) {
        if ((await base.getAccountInfo(market)).owner.toBase58() !== DELEGATION_PROGRAM) break;
        await sleep(2000);
      }
      console.log("market owner now", (await base.getAccountInfo(market)).owner.toBase58());
    }
    for (const h of house) {
      const bal = await base.getBalance(h.kp.publicKey);
      console.log(h.name, h.kp.publicKey.toBase58(), "bot", h.botPda.toBase58(), "bal", bal / 1e9);
      if (bal < 8_000_000) {
        const tx = new Transaction().add(SystemProgram.transfer({
          fromPubkey: main.publicKey, toPubkey: h.kp.publicKey, lamports: 10_000_000 }));
        console.log(" fund tx", await send(base, main, tx, "fund " + h.name));
      }
      const info = await base.getAccountInfo(h.botPda);
      if (!info) {
        const hp = new anchor.Program(idl,
          new anchor.AnchorProvider(base, h.wallet, { commitment: "confirmed" }));
        const sig = await send(base, h.wallet, await hp.methods
          .registerBot(h.strategy, h.weights)
          .accounts({ market, user: h.kp.publicKey }).transaction(), "register " + h.name);
        console.log(" register_bot tx", sig);
      }
      const owner = (await base.getAccountInfo(h.botPda)).owner.toBase58();
      if (owner !== DELEGATION_PROGRAM) {
        const sig = await send(base, main, await bp.methods
          .delegateBot(h.kp.publicKey)
          .accounts({ payer: main.publicKey, pda: h.botPda }).transaction(), "delegate " + h.name);
        console.log(" delegate_bot tx", sig);
        await sleep(3000);
      }
    }
    const mo = (await base.getAccountInfo(market)).owner.toBase58();
    if (mo !== DELEGATION_PROGRAM) {
      const sig = await send(base, main, await bp.methods.delegateMarket()
        .accounts({ payer: main.publicKey, pda: market }).transaction(), "delegate market");
      console.log("delegate_market tx", sig);
      await sleep(3000);
    }
    console.log("HOUSE_BOTS_READY " + JSON.stringify(house.map((h) => ({
      name: h.name, strategy: h.strategy, owner: h.kp.publicKey.toBase58(),
      botPda: h.botPda.toBase58(), weights: h.weights }))));
    return;
  }

  // crank: tick N times in ER (gasless), settle every bot, commit all.
  const ticks = Number(process.argv[3] || 10);
  const mk0 = await ep.account.market.fetch(market);
  console.log("crank start round", mk0.round.toString(), "tick", mk0.tick.toString(), "ticks", ticks);
  for (let i = 0; i < ticks; i++) {
    const sig = await send(er, main,
      await ep.methods.tick().accounts({}).transaction(), `tick ${i + 1}`);
    console.log(` tick tx ${sig}`);
    await sleep(1000);
  }
  for (const b of allBots) {
    const sig = await send(er, main, await ep.methods.settleBot()
      .accounts({ market, bot: b.botPda }).transaction(), "settle " + b.name);
    const st = await ep.account.bot.fetch(b.botPda);
    console.log(" settle", b.name, "value", st.value.toString(), "tx", sig);
    const c = await send(er, main, await ep.methods.commitBot()
      .accounts({ payer: main.publicKey, bot: b.botPda }).transaction(), "commit " + b.name);
    console.log(" commit_bot", b.name, c);
  }
  const cm = await send(er, main, await ep.methods.commit()
    .accounts({ payer: main.publicKey }).transaction(), "commit market");
  console.log("commit market tx", cm);
  await sleep(5000);
  const mk = await bp.account.market.fetch(market);
  console.log("market base round", mk.round.toString(), "tick", mk.tick.toString(),
    "prices", mk.prices.map((p) => (p.toNumber() / 1e6).toFixed(4)));
  for (const b of allBots) {
    const st = await bp.account.bot.fetch(b.botPda);
    console.log(" base", b.name, "value", st.value.toString());
  }
  console.log("balance SOL", (await base.getBalance(main.publicKey)) / 1e9);
  console.log("CRANK_OK");
}
main().catch((e) => { console.error("GAGAL:", e.message || e); process.exit(1); });
