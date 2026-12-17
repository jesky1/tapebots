// TapeBots v0 devnet flow: init_market + register_bot (base) ->
// delegate_market (base) -> tick x3 + tick_and_commit (ER devnet-as) ->
// baca market di base layer. Devnet saja.
const anchor = require("@coral-xyz/anchor");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const fs = require("fs");

const BASE = "https://api.devnet.solana.com";
const ER = "https://devnet-as.magicblock.app";
const path = require("path");
const ROOT = path.join(__dirname, "..");
const KEYPAIR = process.env.BLITZ_KEYPAIR ||
  path.join(ROOT, ".runtime", "devnet-keypair.json");
const IDL = path.join(ROOT, "idl", "tapebots.json");

async function sendAndConfirm(conn, wallet, tx) {
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(wallet.payer);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  for (let i = 0; i < 90; i++) {
    const st = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
    if (st && st.err) throw new Error("tx gagal " + sig + " " + JSON.stringify(st.err));
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("timeout konfirmasi " + sig);
}

const fmt = (m) => ({
  round: m.round.toString(), tick: m.tick.toString(),
  prices: m.prices.map((p) => (p.toNumber() / 1e6).toFixed(4)),
});

async function main() {
  const wallet = new anchor.Wallet(
    Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEYPAIR, "utf8"))))
  );
  const idl = JSON.parse(fs.readFileSync(IDL, "utf8"));
  const baseConn = new Connection(BASE, "confirmed");
  const erConn = new Connection(ER, "confirmed");
  const baseProvider = new anchor.AnchorProvider(baseConn, wallet, { commitment: "confirmed" });
  const erProvider = new anchor.AnchorProvider(erConn, wallet, { commitment: "confirmed" });
  const program = new anchor.Program(idl, baseProvider);
  const erProgram = new anchor.Program(idl, erProvider);
  const [marketPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("market")], program.programId);
  const [botPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("bot"), wallet.publicKey.toBuffer()], program.programId);

  console.log("wallet", wallet.publicKey.toBase58());
  console.log("program", program.programId.toBase58());
  console.log("marketPda", marketPda.toBase58());
  console.log("botPda", botPda.toBase58());
  console.log("balance SOL", (await baseConn.getBalance(wallet.publicKey)) / 1e9);

  const existing = await baseConn.getAccountInfo(marketPda);
  if (!existing) {
    const sig = await sendAndConfirm(baseConn, wallet,
      await program.methods.initMarket(new anchor.BN(20261215))
        .accounts({ user: wallet.publicKey }).transaction());
    console.log("init_market tx", sig);
  } else {
    console.log("market sudah ada, owner", existing.owner.toBase58());
  }
  console.log("market base", fmt(await program.account.market.fetch(marketPda)));

  const botExisting = await baseConn.getAccountInfo(botPda);
  if (!botExisting) {
    const sig = await sendAndConfirm(baseConn, wallet,
      await program.methods.registerBot(0, [2000, 2000, 2000, 2000, 2000])
        .accounts({ user: wallet.publicKey }).transaction());
    console.log("register_bot tx", sig);
  }
  const bot = await program.account.bot.fetch(botPda);
  console.log("bot value", bot.value.toString(), "strategy", bot.strategy);

  const ownerNow = (await baseConn.getAccountInfo(marketPda)).owner.toBase58();
  if (ownerNow === program.programId.toBase58()) {
    const sig = await sendAndConfirm(baseConn, wallet,
      await program.methods.delegateMarket()
        .accounts({ payer: wallet.publicKey, pda: marketPda }).transaction());
    console.log("delegate_market tx", sig);
    await new Promise((r) => setTimeout(r, 3000));
  } else {
    console.log("market sudah terdelegasi, owner", ownerNow);
  }

  for (let i = 0; i < 3; i++) {
    const sig = await sendAndConfirm(erConn, wallet,
      await erProgram.methods.tick().accounts({}).transaction());
    console.log(`tick ${i + 1} tx (ER)`, sig);
  }
  console.log("market ER", fmt(await erProgram.account.market.fetch(marketPda)));

  const commitSig = await sendAndConfirm(erConn, wallet,
    await erProgram.methods.tickAndCommit()
      .accounts({ payer: wallet.publicKey }).transaction());
  console.log("tick_and_commit tx (ER)", commitSig);

  await new Promise((r) => setTimeout(r, 5000));
  console.log("market base sesudah commit", fmt(await program.account.market.fetch(marketPda)));
  console.log("owner sesudah commit",
    (await baseConn.getAccountInfo(marketPda)).owner.toBase58());
  console.log("balance SOL akhir", (await baseConn.getBalance(wallet.publicKey)) / 1e9);
}

main().catch((e) => { console.error("GAGAL:", e.message || e); process.exit(1); });
