// TapeBots bukti alur pengunjung end-to-end (devnet saja).
// Burner keypair baru lokal (chmod 600, secret tidak pernah dicetak),
// dana via airdrop RPC devnet; bila airdrop gagal/rate-limit, transfer
// kecil dari wallet devnet crank sebagai pengganti (dicatat jujur di
// .runtime/visitor-proof.json). Script menunggu jendela registrasi
// nyata (owner market PDA di base = program), lalu register_bot +
// delegate_bot persis seperti pengunjung frontend.
// Usage: node visitor-proof.js
const anchor = require("@coral-xyz/anchor");
const { Connection, Keypair, PublicKey, SystemProgram, Transaction } = require("@solana/web3.js");
const fs = require("fs");

const BASE = "https://api.devnet.solana.com";
const DELEGATION_PROGRAM = "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";
const path = require("path");
const ROOT = path.join(__dirname, "..");
const RUNTIME = process.env.TAPEBOTS_RUNTIME || path.join(ROOT, ".runtime");
require("fs").mkdirSync(RUNTIME, { recursive: true });
const MAIN_KEYPAIR = process.env.BLITZ_KEYPAIR || path.join(RUNTIME, "devnet-keypair.json");
const BURNER_FILE = path.join(RUNTIME, "visitor-proof-keypair.json");
const PROOF_FILE = path.join(RUNTIME, "visitor-proof.json");
const KNOWN_BOTS_FILE = path.join(RUNTIME, "known-bots.json");
const IDL = path.join(ROOT, "idl", "tapebots.json");
const STRATEGY = 6;
const WEIGHTS = [3000, 2000, 2000, 1500, 1500]; // APEX BOLT CIPHER DRIFT EMBER, sum 10000
const WAIT_MS = Number(process.env.VISITOR_WAIT_MS || 900_000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" }) + " WIB";
const log = (...a) => console.log(`[${stamp()}]`, ...a);

async function send(conn, wallet, tx, label) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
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
      throw new Error(`${label} timeout konfirmasi ${sig}`);
    } catch (e) {
      lastErr = e;
      log(`${label} percobaan ${attempt} gagal: ${e.message || e}`);
      if (attempt < 3) await sleep(3000 * attempt);
    }
  }
  throw lastErr;
}

async function main() {
  const mainWallet = new anchor.Wallet(Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(MAIN_KEYPAIR, "utf8")))));
  let burner;
  if (fs.existsSync(BURNER_FILE)) {
    burner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(BURNER_FILE, "utf8"))));
    log("burner lama dipakai ulang dari .runtime (secret tidak dicetak)");
  } else {
    burner = Keypair.generate();
    fs.writeFileSync(BURNER_FILE, JSON.stringify(Array.from(burner.secretKey)), { mode: 0o600 });
    fs.chmodSync(BURNER_FILE, 0o600);
    log("burner baru dibuat, secret tersimpan chmod 600 (tidak dicetak)");
  }
  const burnerWallet = new anchor.Wallet(burner);
  const idl = JSON.parse(fs.readFileSync(IDL, "utf8"));
  const base = new Connection(BASE, "confirmed");
  const bp = new anchor.Program(idl, new anchor.AnchorProvider(base, burnerWallet, { commitment: "confirmed" }));
  const [market] = PublicKey.findProgramAddressSync([Buffer.from("market")], bp.programId);
  const [botPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("bot"), burner.publicKey.toBuffer()], bp.programId);
  const proof = {
    burner: burner.publicKey.toBase58(),
    botPda: botPda.toBase58(),
    market: market.toBase58(),
    strategy: STRATEGY,
    weights: WEIGHTS,
    startedAt: new Date().toISOString(),
  };
  log(`burner=${proof.burner} botPda=${proof.botPda} market=${proof.market}`);
  proof.mainBalanceStartSol = (await base.getBalance(mainWallet.publicKey)) / 1e9;
  proof.burnerBalanceStartSol = (await base.getBalance(burner.publicKey)) / 1e9;
  log(`balance awal main=${proof.mainBalanceStartSol} SOL burner=${proof.burnerBalanceStartSol} SOL`);

  // Dana burner: airdrop RPC dulu, fallback transfer kecil dari main.
  if (proof.burnerBalanceStartSol < 0.01) {
    proof.funding = "airdrop-rpc";
    try {
      const sig = await base.requestAirdrop(burner.publicKey, 50_000_000);
      proof.airdropTx = sig;
      log(`airdrop RPC 0.05 SOL diminta tx=${sig}, menunggu saldo masuk`);
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && (await base.getBalance(burner.publicKey)) < 10_000_000) {
        await sleep(3000);
      }
    } catch (e) {
      proof.airdropError = String(e.message || e);
      log(`airdrop RPC gagal: ${proof.airdropError}`);
    }
    if ((await base.getBalance(burner.publicKey)) < 10_000_000) {
      proof.funding = "transfer-dari-wallet-devnet-crank (airdrop RPC tidak masuk)";
      const tx = new Transaction().add(SystemProgram.transfer({
        fromPubkey: mainWallet.publicKey, toPubkey: burner.publicKey, lamports: 10_000_000,
      }));
      proof.fundingTx = await send(base, mainWallet, tx, "fund burner");
      log(`fallback transfer 0.01 SOL dari wallet devnet crank tx=${proof.fundingTx}`);
    }
  } else {
    proof.funding = "saldo burner sudah cukup";
  }
  proof.burnerBalanceAfterFundingSol = (await base.getBalance(burner.publicKey)) / 1e9;
  log(`burner sesudah funding=${proof.burnerBalanceAfterFundingSol} SOL via ${proof.funding}`);

  // Tunggu jendela registrasi nyata: owner market di base = program.
  const deadline = Date.now() + WAIT_MS;
  let lastLog = 0;
  while (true) {
    const info = await base.getAccountInfo(market);
    const owner = info && info.owner.toBase58();
    if (owner === bp.programId.toBase58()) {
      proof.windowDetectedAt = new Date().toISOString();
      log(`WINDOW TERDETEKSI TERBUKA owner market base=${owner}`);
      break;
    }
    if (Date.now() > deadline) throw new Error(`window tidak terbuka dalam ${WAIT_MS}ms (owner terakhir ${owner})`);
    if (Date.now() - lastLog > 30_000) {
      lastLog = Date.now();
      log(`menunggu window… owner market base=${owner} (terdelegasi = tertutup)`);
    }
    await sleep(2000);
  }

  const existing = await base.getAccountInfo(botPda);
  if (!existing) {
    proof.registerTx = await send(base, burnerWallet, await bp.methods
      .registerBot(STRATEGY, WEIGHTS)
      .accounts({ market, user: burner.publicKey }).transaction(), "register_bot");
    log(`register_bot tx=${proof.registerTx}`);
  } else {
    log("bot PDA sudah ada, register dilewati (bukan bukti register segar)");
    proof.registerTx = null;
  }
  const bot = await bp.account.bot.fetch(botPda);
  proof.entryTick = bot.entryTick.toString();
  proof.entryPrices = bot.entryPrices.map((p) => p.toNumber() / 1e6);
  proof.valueAfterRegister = bot.value.toString();
  log(`bot terdaftar entryTick=${proof.entryTick} entryPrices=[${proof.entryPrices.join(",")}] value=${proof.valueAfterRegister}`);

  const botOwner = (await base.getAccountInfo(botPda)).owner.toBase58();
  if (botOwner !== DELEGATION_PROGRAM) {
    proof.delegateTx = await send(base, burnerWallet, await bp.methods
      .delegateBot(burner.publicKey)
      .accounts({ payer: burner.publicKey, pda: botPda }).transaction(), "delegate_bot");
    log(`delegate_bot tx=${proof.delegateTx}`);
    for (let i = 0; i < 30; i++) {
      if ((await base.getAccountInfo(botPda)).owner.toBase58() === DELEGATION_PROGRAM) break;
      await sleep(2000);
    }
  } else {
    log("bot sudah terdelegasi, delegate dilewati");
    proof.delegateTx = null;
  }
  proof.botOwnerBaseAfterDelegate = (await base.getAccountInfo(botPda)).owner.toBase58();
  proof.marketOwnerBaseAfterDelegate = (await base.getAccountInfo(market)).owner.toBase58();
  proof.burnerBalanceEndSol = (await base.getBalance(burner.publicKey)) / 1e9;
  proof.mainBalanceEndSol = (await base.getBalance(mainWallet.publicKey)) / 1e9;
  proof.finishedAt = new Date().toISOString();
  log(`bot owner base=${proof.botOwnerBaseAfterDelegate} market owner base=${proof.marketOwnerBaseAfterDelegate}`);
  log(`balance akhir main=${proof.mainBalanceEndSol} SOL burner=${proof.burnerBalanceEndSol} SOL`);

  fs.writeFileSync(PROOF_FILE, JSON.stringify(proof, null, 2) + "\n");
  let known = {};
  try { known = JSON.parse(fs.readFileSync(KNOWN_BOTS_FILE, "utf8")); } catch (_) {}
  known[botPda.toBase58()] = "Visitor Proof";
  fs.writeFileSync(KNOWN_BOTS_FILE, JSON.stringify(known, null, 2) + "\n");
  log("VISITOR_PROOF_OK " + JSON.stringify(proof));
}

main().catch((e) => { log("GAGAL:", e.message || e); process.exit(1); });
