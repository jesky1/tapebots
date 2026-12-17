// TapeBots VRF round-seed devnet flow (17 Des 2026, kill-check 2).
// Default (base queue): undelegate market if needed -> request_round_seed
// (base, DEFAULT_QUEUE) -> poll callback (round+1, status 1, seed baru) ->
// temukan tx callback + log randomness -> delegate -> tick x3 di ER ->
// replay harga lokal dari seed VRF harus sama persis -> tick_and_commit ->
// baca base. Mode --queue er: request di ER (DEFAULT_EPHEMERAL_QUEUE)
// selagi market terdelegasi. Devnet saja, tanpa mainnet.
const anchor = require("@coral-xyz/anchor");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const fs = require("fs");

const BASE = "https://api.devnet.solana.com";
const ER = "https://devnet-as.magicblock.app";
const DEFAULT_QUEUE = new PublicKey("Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh");
const EPHEMERAL_QUEUE = new PublicKey("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");
const DELEGATION_PROGRAM = "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";
const path = require("path");
const ROOT = path.join(__dirname, "..");
const KEYPAIR = process.env.BLITZ_KEYPAIR ||
  path.join(ROOT, ".runtime", "devnet-keypair.json");
const IDL = path.join(ROOT, "idl", "tapebots.json");
const ER_MODE = process.argv.includes("--queue") &&
  process.argv[process.argv.indexOf("--queue") + 1] === "er";
const CLIENT_SEED = Number(process.env.CLIENT_SEED || 17) & 0xff;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function retry(fn, label, tries = 8) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { last = e; await sleep(2000 * (i + 1)); }
  }
  throw new Error(`${label} gagal setelah ${tries} coba: ${last && last.message}`);
}
async function sendAndConfirm(conn, wallet, tx, label) {
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = (await retry(() => conn.getLatestBlockhash("confirmed"), "blockhash")).blockhash;
  tx.sign(wallet.payer);
  const sig = await retry(
    () => conn.sendRawTransaction(tx.serialize(), { skipPreflight: false }), label);
  for (let i = 0; i < 90; i++) {
    const st = (await retry(
      () => conn.getSignatureStatuses([sig], { searchTransactionHistory: true }), "status")
    ).value[0];
    if (st && st.err) throw new Error(`${label} tx gagal ${sig} ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized"))
      return sig;
    await sleep(2000);
  }
  throw new Error(`${label} timeout konfirmasi ${sig}`);
}
const fmt = (m) => ({
  round: m.round.toString(), tick: m.tick.toString(), seed: m.seed.toString(),
  status: m.status, prices: m.prices.map((p) => (p.toNumber() / 1e6).toFixed(4)),
});

// Replay persis advance() di program: xorshift64 dari (seed, tick).
const M64 = (1n << 64n) - 1n;
function xorshift64(x) {
  x ^= (x << 13n) & M64; x &= M64;
  x ^= x >> 7n;
  x ^= (x << 17n) & M64; x &= M64;
  return x;
}
function replayPrices(seed, ticks) {
  let prices = Array(5).fill(100_000_000n);
  for (let t = 1n; t <= BigInt(ticks); t++) {
    let state = (BigInt(seed) + t * 0x9E3779B97F4A7C15n) & M64;
    if (state === 0n) state = 0x2545F4914F6CDD1Dn;
    prices = prices.map((price) => {
      state = xorshift64(state);
      const moveBps = BigInt(state % 601n) - 300n;
      const next = price + (price * moveBps) / 10000n;
      return next < 1000n ? 1000n : next;
    });
  }
  return prices;
}

async function main() {
  const wallet = new anchor.Wallet(
    Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEYPAIR, "utf8")))));
  const idl = JSON.parse(fs.readFileSync(IDL, "utf8"));
  if (!idl.instructions.some((i) => i.name === "request_round_seed"))
    throw new Error("IDL belum punya request_round_seed — rebuild IDL dulu");
  const baseConn = new Connection(BASE, "confirmed");
  const erConn = new Connection(ER, "confirmed");
  const program = new anchor.Program(idl,
    new anchor.AnchorProvider(baseConn, wallet, { commitment: "confirmed" }));
  const erProgram = new anchor.Program(idl,
    new anchor.AnchorProvider(erConn, wallet, { commitment: "confirmed" }));
  const [marketPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("market")], program.programId);
  const evidence = { mode: ER_MODE ? "er-queue" : "base-queue", program: program.programId.toBase58(),
    market: marketPda.toBase58(), wallet: wallet.publicKey.toBase58() };
  console.log("program", evidence.program, "market", evidence.market, "mode", evidence.mode);
  console.log("balance SOL", (await retry(() => baseConn.getBalance(wallet.publicKey), "balance")) / 1e9);

  const owner = async () =>
    (await retry(() => baseConn.getAccountInfo(marketPda), "market info")).owner.toBase58();
  let ownerNow = await owner();
  console.log("market owner awal", ownerNow);
  console.log("market base awal", fmt(await retry(() => program.account.market.fetch(marketPda), "fetch")));

  const reqConn = ER_MODE ? erConn : baseConn;
  const reqProgram = ER_MODE ? erProgram : program;
  if (!ER_MODE && ownerNow === DELEGATION_PROGRAM) {
    evidence.undelegateTx = await sendAndConfirm(erConn, wallet,
      await erProgram.methods.undelegate().accounts({ payer: wallet.publicKey }).transaction(),
      "undelegate");
    console.log("undelegate tx (ER)", evidence.undelegateTx);
    for (let i = 0; i < 30 && (await owner()) === DELEGATION_PROGRAM; i++) await sleep(2000);
    ownerNow = await owner();
    console.log("market owner sesudah undelegate", ownerNow);
    if (ownerNow !== program.programId.toBase58())
      throw new Error("market belum kembali ke program sesudah undelegate");
  }
  if (ER_MODE && ownerNow !== DELEGATION_PROGRAM)
    throw new Error("mode ER butuh market terdelegasi; jalankan mode base dulu");

  const before = await retry(() => reqProgram.account.market.fetch(marketPda), "fetch before");
  evidence.before = fmt(before);
  console.log("sebelum request", evidence.before);
  if (before.status === 2)
    throw new Error("status sudah 2 (request pending lama) — tunggu callback / reset manual");

  evidence.requestTx = await sendAndConfirm(reqConn, wallet,
    await reqProgram.methods.requestRoundSeed(CLIENT_SEED).accounts({
      payer: wallet.publicKey, market: marketPda,
      oracleQueue: ER_MODE ? EPHEMERAL_QUEUE : DEFAULT_QUEUE,
    }).transaction(), "request_round_seed");
  console.log("request_round_seed tx", evidence.requestTx);
  const pending = await retry(() => reqProgram.account.market.fetch(marketPda), "fetch pending");
  evidence.pending = fmt(pending);
  console.log("sesudah request (status harus 2)", evidence.pending);

  // Poll callback: ronde naik + status kembali 1.
  const deadline = Date.now() + 180_000;
  let after = null;
  while (Date.now() < deadline) {
    const m = await retry(() => reqProgram.account.market.fetch(marketPda), "poll", 3)
      .catch(() => null);
    if (m && m.round.toString() !== before.round.toString() && m.status === 1) { after = m; break; }
    await sleep(2000);
  }
  if (!after) throw new Error("VRF callback TIDAK datang dalam 180 detik (kill-check)");
  evidence.afterCallback = fmt(after);
  console.log("sesudah callback", evidence.afterCallback);
  if (after.tick.toString() !== "0") throw new Error("tick tidak reset 0 sesudah callback");

  // Temukan tx callback dari riwayat market + log randomness-nya.
  const sigs = await retry(
    () => reqConn.getSignaturesForAddress(marketPda, { limit: 25 }), "signatures");
  for (const s of sigs) {
    if (s.signature === evidence.requestTx || s.err) continue;
    const tx = await retry(() => reqConn.getTransaction(s.signature,
      { commitment: "confirmed", maxSupportedTransactionVersion: 0 }), "getTx", 3).catch(() => null);
    const logs = (tx && tx.meta && tx.meta.logMessages) || [];
    if (logs.some((l) => l.includes("VRF callback"))) {
      evidence.callbackTx = s.signature;
      evidence.callbackLogs = logs.filter((l) =>
        l.includes("VRF callback") || l.includes("round") || l.includes("CallbackRoundSeed"));
      break;
    }
  }
  console.log("callback tx", evidence.callbackTx || "TIDAK KETEMU di 25 sig terakhir");
  if (evidence.callbackLogs) evidence.callbackLogs.forEach((l) => console.log("  log:", l));

  // Ronde VRF harus benar-benar menggerakkan pasar: delegate (mode base)
  // lalu tick di ER, harga wajib sama dengan replay lokal dari seed.
  if (!ER_MODE) {
    evidence.delegateTx = await sendAndConfirm(baseConn, wallet,
      await program.methods.delegateMarket()
        .accounts({ payer: wallet.publicKey, pda: marketPda }).transaction(), "delegate");
    console.log("delegate_market tx", evidence.delegateTx);
    await sleep(3000);
  }
  evidence.tickTxs = [];
  for (let i = 0; i < 3; i++) {
    const sig = await sendAndConfirm(erConn, wallet,
      await erProgram.methods.tick().accounts({}).transaction(), `tick ${i + 1}`);
    evidence.tickTxs.push(sig);
    console.log(`tick ${i + 1} tx (ER)`, sig);
  }
  const erMarket = await retry(() => erProgram.account.market.fetch(marketPda), "fetch ER");
  evidence.erAfterTicks = fmt(erMarket);
  console.log("market ER sesudah 3 tick", evidence.erAfterTicks);
  const expected = replayPrices(after.seed.toString(), 3).map((p) => p.toString());
  const actual = erMarket.prices.map((p) => p.toString());
  evidence.replayExpected = expected; evidence.replayActual = actual;
  evidence.replayMatch = JSON.stringify(expected) === JSON.stringify(actual);
  console.log("replay dari seed VRF cocok:", evidence.replayMatch, expected, actual);
  if (!evidence.replayMatch) throw new Error("harga ER != replay seed VRF");

  evidence.commitTx = await sendAndConfirm(erConn, wallet,
    await erProgram.methods.tickAndCommit().accounts({ payer: wallet.publicKey }).transaction(),
    "tick_and_commit");
  console.log("tick_and_commit tx (ER)", evidence.commitTx);
  await sleep(5000);
  evidence.baseAfterCommit = fmt(
    await retry(() => program.account.market.fetch(marketPda), "fetch base akhir"));
  console.log("market base sesudah commit", evidence.baseAfterCommit);
  console.log("balance SOL akhir",
    (await retry(() => baseConn.getBalance(wallet.publicKey), "balance akhir")) / 1e9);
  console.log("EVIDENCE_JSON " + JSON.stringify(evidence));
  console.log("VRF_ROUND_OK");
}

if (require.main === module)
  main().catch((e) => { console.error("GAGAL:", e.message || e); process.exit(1); });
module.exports = { replayPrices };
