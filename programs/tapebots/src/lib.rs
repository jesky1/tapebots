use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::{commit, delegate, ephemeral, vrf, vrf_callback};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::MagicIntentBundleBuilder;
use ephemeral_rollups_sdk::vrf::{
    self,
    instructions::{create_request_scoped_randomness_ix, RequestRandomnessParams},
    types::SerializableAccountMeta,
};

// TapeBots — Agent Market Arena (MagicBlock Solana Blitz v11).
// Market PDA lives in the Ephemeral Rollup: tick() moves 5 fictional
// ticker prices deterministically from the round seed (xorshift), gasless
// in the ER, and tick_and_commit() lands the state on the base layer.
// Bot PDAs hold strategy weights; portfolio value is computed on-chain
// from weights x prices, so an off-chain runner cannot invent a score.
// Round seed comes from MagicBlock VRF: request_round_seed() CPIs the VRF
// program (Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz), parks the market
// in status 2 (awaiting seed, tick() rejects), and the oracle callback
// callback_round_seed() — only callable by the scoped VRF identity signer
// injected by #[vrf_callback] — derives the seed from the proven
// randomness, opens the next round and resets prices. init_market(seed)
// remains only as bootstrap/manual reset; a VRF round never takes a
// caller-supplied seed.
declare_id!("6q8Jqecs95yUNQWBuDeCpBNaJZuHLDjTWbt9vM8N81t");

pub const MARKET_SEED: &[u8] = b"market";
pub const BOT_SEED: &[u8] = b"bot";
pub const TICKERS: usize = 5;
/// Prices are scaled by 1e6; every ticker starts at 100.000000.
pub const START_PRICE: u64 = 100_000_000;
/// Every bot starts with 1,000,000 arena points.
pub const START_VALUE: u64 = 1_000_000;
/// Max price move per tick: +/- 3.00% (300 bps).
pub const MAX_MOVE_BPS: i64 = 300;

#[ephemeral]
#[program]
pub mod tapebots {
    use super::*;

    /// Create (or reset for a new round) the market with a round seed.
    pub fn init_market(ctx: Context<InitMarket>, seed: u64) -> Result<()> {
        let market = &mut ctx.accounts.market;
        market.authority = ctx.accounts.user.key();
        market.seed = seed;
        market.tick = 0;
        market.round = market.round.saturating_add(1);
        market.prices = [START_PRICE; TICKERS];
        market.status = 1; // 1 = live
        msg!("market round {} seed {} live", market.round, seed);
        Ok(())
    }

    /// Request a VRF seed for the next round. Parks the market in
    /// status 2 so no tick can run on the old seed while waiting; the
    /// oracle callback (separate tx, next slot) opens the new round.
    /// Works on the base layer (DEFAULT_QUEUE) and in the ER
    /// (DEFAULT_EPHEMERAL_QUEUE) — queue is constrained to those two.
    pub fn request_round_seed(ctx: Context<RequestRoundSeed>, client_seed: u8) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(market.status != 2, TapeError::SeedAlreadyRequested);
        // Caller seed only scopes the request; the randomness itself is
        // proven by the VRF oracle. Mix in the round so consecutive
        // requests never collide on the same scoped request account.
        let mut caller_seed = [0u8; 32];
        caller_seed[..8].copy_from_slice(&market.round.saturating_add(1).to_le_bytes());
        caller_seed[8] = client_seed;
        market.status = 2; // 2 = awaiting VRF seed
        msg!(
            "requesting VRF seed for round {} client_seed {}",
            market.round.saturating_add(1),
            client_seed
        );
        let ix = create_request_scoped_randomness_ix(RequestRandomnessParams {
            payer: ctx.accounts.payer.key(),
            oracle_queue: ctx.accounts.oracle_queue.key(),
            callback_program_id: ID,
            callback_discriminator: instruction::CallbackRoundSeed::DISCRIMINATOR.to_vec(),
            caller_seed,
            accounts_metas: Some(vec![SerializableAccountMeta {
                pubkey: ctx.accounts.market.key(),
                is_signer: false,
                is_writable: true,
            }]),
            callback_args: Some(vec![client_seed]),
            ..Default::default()
        });
        ctx.accounts
            .invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;
        Ok(())
    }

    /// VRF oracle callback: the proven randomness IS the round seed.
    /// #[vrf_callback] injects the scoped VRF identity signer check, so
    /// nobody else can call this with invented randomness.
    pub fn callback_round_seed(
        ctx: Context<CallbackRoundSeed>,
        randomness: [u8; 32],
        client_seed: u8,
    ) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(market.status == 2, TapeError::SeedNotRequested);
        market.seed = seed_from_randomness(&randomness);
        market.round = market.round.saturating_add(1);
        market.tick = 0;
        market.prices = [START_PRICE; TICKERS];
        market.status = 1; // 1 = live
        msg!(
            "VRF callback client_seed {} randomness {:?}",
            client_seed,
            randomness
        );
        msg!(
            "round {} live, VRF seed {}",
            market.round,
            market.seed
        );
        Ok(())
    }

    /// Register a bot for the signer with strategy weights (bps, sum 10000).
    /// Snapshots current prices as entry prices for on-chain valuation.
    pub fn register_bot(
        ctx: Context<RegisterBot>,
        strategy: u8,
        weights: [u16; TICKERS],
    ) -> Result<()> {
        let sum: u32 = weights.iter().map(|w| *w as u32).sum();
        require!(sum == 10_000, TapeError::WeightsMustSum10000);
        let bot = &mut ctx.accounts.bot;
        bot.owner = ctx.accounts.user.key();
        bot.strategy = strategy;
        bot.weights = weights;
        bot.entry_prices = ctx.accounts.market.prices;
        bot.value = START_VALUE;
        bot.entry_tick = ctx.accounts.market.tick;
        msg!("bot {} strategy {} registered", bot.owner, strategy);
        Ok(())
    }

    /// Advance the market one tick. Deterministic from (seed, tick):
    /// anyone can replay the whole price path from the round seed.
    pub fn tick(ctx: Context<Tick>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(market.status == 1, TapeError::MarketNotLive);
        advance(market);
        msg!("tick {} prices {:?}", market.tick, market.prices);
        Ok(())
    }

    /// Tick + commit market state from the ER to the base layer.
    pub fn tick_and_commit(ctx: Context<TickAndCommit>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(market.status == 1, TapeError::MarketNotLive);
        advance(market);
        msg!("tick {} prices {:?}", market.tick, market.prices);
        market.exit(&crate::ID)?;
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit(&[ctx.accounts.market.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    /// Recompute a bot's portfolio value on-chain from current prices.
    pub fn settle_bot(ctx: Context<SettleBot>) -> Result<()> {
        let prices = ctx.accounts.market.prices;
        let bot = &mut ctx.accounts.bot;
        bot.value = portfolio_value(&bot.weights, &bot.entry_prices, &prices);
        msg!("bot {} value {}", bot.owner, bot.value);
        Ok(())
    }

    /// Delegate the market PDA to the ER.
    pub fn delegate_market(ctx: Context<DelegateMarket>) -> Result<()> {
        ctx.accounts.delegate_pda(
            &ctx.accounts.payer,
            &[MARKET_SEED],
            DelegateConfig {
                validator: ctx.remaining_accounts.first().map(|acc| acc.key()),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    /// Delegate a bot PDA to the ER so settle_bot can write its value
    /// gaslessly next to the delegated market. Without this the bot
    /// account is immutable inside the ER (proven on devnet 18 Des 2026).
    pub fn delegate_bot(ctx: Context<DelegateBot>, owner: Pubkey) -> Result<()> {
        ctx.accounts.delegate_pda(
            &ctx.accounts.payer,
            &[BOT_SEED, owner.as_ref()],
            DelegateConfig {
                validator: ctx.remaining_accounts.first().map(|acc| acc.key()),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    /// Commit a bot's settled value from the ER to the base layer.
    pub fn commit_bot(ctx: Context<BotCommit>) -> Result<()> {
        ctx.accounts.bot.exit(&crate::ID)?;
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit(&[ctx.accounts.bot.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    /// Commit + undelegate a bot back to the base layer.
    pub fn undelegate_bot(ctx: Context<BotCommit>) -> Result<()> {
        ctx.accounts.bot.exit(&crate::ID)?;
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.bot.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    /// Commit market state from the ER without ticking.
    pub fn commit(ctx: Context<TickAndCommit>) -> Result<()> {
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit(&[ctx.accounts.market.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    /// Commit + undelegate the market back to the base layer.
    pub fn undelegate(ctx: Context<TickAndCommit>) -> Result<()> {
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.market.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }
}

/// Round seed from VRF randomness: first 8 bytes little-endian, with the
/// remaining bytes folded in so the whole proof output matters. Never 0
/// (xorshift state must be non-zero).
pub fn seed_from_randomness(randomness: &[u8; 32]) -> u64 {
    let mut seed = u64::from_le_bytes(randomness[0..8].try_into().unwrap());
    for chunk in randomness[8..].chunks_exact(8) {
        seed ^= u64::from_le_bytes(chunk.try_into().unwrap());
    }
    if seed == 0 {
        seed = 0x2545_F491_4F6C_DD1D;
    }
    seed
}

/// One deterministic price step for all tickers.
fn advance(market: &mut Market) {
    market.tick = market.tick.saturating_add(1);
    let mut state = market
        .seed
        .wrapping_add(market.tick.wrapping_mul(0x9E37_79B9_7F4A_7C15));
    if state == 0 {
        state = 0x2545_F491_4F6C_DD1D;
    }
    for price in market.prices.iter_mut() {
        state = xorshift64(state);
        let move_bps = (state % (2 * MAX_MOVE_BPS as u64 + 1)) as i64 - MAX_MOVE_BPS;
        *price = apply_bps(*price, move_bps);
    }
}

pub fn xorshift64(mut x: u64) -> u64 {
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    x
}

pub fn apply_bps(price: u64, move_bps: i64) -> u64 {
    let delta = (price as i128 * move_bps as i128) / 10_000;
    let next = price as i128 + delta;
    if next < 1_000 {
        1_000 // floor: a ticker never dies to zero
    } else {
        next as u64
    }
}

/// value = START_VALUE * sum(weight_i * price_i / entry_i) / 10000
pub fn portfolio_value(
    weights: &[u16; TICKERS],
    entry: &[u64; TICKERS],
    prices: &[u64; TICKERS],
) -> u64 {
    let mut acc: u128 = 0;
    for i in 0..TICKERS {
        if entry[i] == 0 {
            continue;
        }
        acc += weights[i] as u128 * prices[i] as u128 * 1_000_000 / entry[i] as u128;
    }
    (START_VALUE as u128 * acc / 10_000 / 1_000_000) as u64
}

#[derive(Accounts)]
pub struct InitMarket<'info> {
    #[account(
        init_if_needed,
        payer = user,
        space = 8 + Market::SPACE,
        seeds = [MARKET_SEED],
        bump
    )]
    pub market: Account<'info, Market>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[vrf]
#[derive(Accounts)]
pub struct RequestRoundSeed<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [MARKET_SEED], bump)]
    pub market: Account<'info, Market>,
    /// CHECK: constrained to the official MagicBlock VRF oracle queues
    #[account(
        mut,
        constraint =
            oracle_queue.key() == vrf::consts::DEFAULT_QUEUE ||
            oracle_queue.key() == vrf::consts::DEFAULT_EPHEMERAL_QUEUE
    )]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct CallbackRoundSeed<'info> {
    #[account(mut, seeds = [MARKET_SEED], bump)]
    pub market: Account<'info, Market>,
}

#[derive(Accounts)]
pub struct RegisterBot<'info> {
    #[account(seeds = [MARKET_SEED], bump)]
    pub market: Account<'info, Market>,
    #[account(
        init_if_needed,
        payer = user,
        space = 8 + Bot::SPACE,
        seeds = [BOT_SEED, user.key().as_ref()],
        bump
    )]
    pub bot: Account<'info, Bot>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Tick<'info> {
    #[account(mut, seeds = [MARKET_SEED], bump)]
    pub market: Account<'info, Market>,
}

#[derive(Accounts)]
pub struct SettleBot<'info> {
    #[account(seeds = [MARKET_SEED], bump)]
    pub market: Account<'info, Market>,
    #[account(mut, seeds = [BOT_SEED, bot.owner.as_ref()], bump)]
    pub bot: Account<'info, Bot>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateMarket<'info> {
    pub payer: Signer<'info>,
    /// CHECK The market PDA to delegate
    #[account(mut, del)]
    pub pda: UncheckedAccount<'info>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateBot<'info> {
    pub payer: Signer<'info>,
    /// CHECK The bot PDA to delegate
    #[account(mut, del)]
    pub pda: UncheckedAccount<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct BotCommit<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [BOT_SEED, bot.owner.as_ref()], bump)]
    pub bot: Account<'info, Bot>,
}

#[commit]
#[derive(Accounts)]
pub struct TickAndCommit<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [MARKET_SEED], bump)]
    pub market: Account<'info, Market>,
}

#[account]
pub struct Market {
    pub authority: Pubkey,
    pub seed: u64,
    pub tick: u64,
    pub round: u64,
    pub prices: [u64; TICKERS],
    pub status: u8,
}

impl Market {
    pub const SPACE: usize = 32 + 8 + 8 + 8 + 8 * TICKERS + 1;
}

#[account]
pub struct Bot {
    pub owner: Pubkey,
    pub strategy: u8,
    pub weights: [u16; TICKERS],
    pub entry_prices: [u64; TICKERS],
    pub value: u64,
    pub entry_tick: u64,
}

impl Bot {
    pub const SPACE: usize = 32 + 1 + 2 * TICKERS + 8 * TICKERS + 8 + 8;
}

#[error_code]
pub enum TapeError {
    #[msg("weights must sum to 10000 bps")]
    WeightsMustSum10000,
    #[msg("market is not live")]
    MarketNotLive,
    #[msg("VRF seed already requested for the next round")]
    SeedAlreadyRequested,
    #[msg("VRF callback without a pending seed request")]
    SeedNotRequested,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh_market(seed: u64) -> Market {
        Market {
            authority: Pubkey::default(),
            seed,
            tick: 0,
            round: 1,
            prices: [START_PRICE; TICKERS],
            status: 1,
        }
    }

    #[test]
    fn tick_is_deterministic_from_seed() {
        let mut a = fresh_market(42);
        let mut b = fresh_market(42);
        for _ in 0..180 {
            advance(&mut a);
            advance(&mut b);
        }
        assert_eq!(a.tick, 180);
        assert_eq!(a.prices, b.prices);
        assert!(a.prices.iter().all(|p| *p >= 1_000));
        // prices actually moved away from the start
        assert!(a.prices.iter().any(|p| *p != START_PRICE));
    }

    #[test]
    fn different_seed_different_path() {
        let mut a = fresh_market(42);
        let mut b = fresh_market(43);
        for _ in 0..30 {
            advance(&mut a);
            advance(&mut b);
        }
        assert_ne!(a.prices, b.prices);
    }

    #[test]
    fn move_is_bounded_per_tick() {
        let mut m = fresh_market(7);
        for _ in 0..500 {
            let before = m.prices;
            advance(&mut m);
            for i in 0..TICKERS {
                let diff = (m.prices[i] as i128 - before[i] as i128).abs();
                assert!(diff <= before[i] as i128 * 300 / 10_000 + 1);
            }
        }
    }

    #[test]
    fn vrf_seed_derivation() {
        // deterministic, whole randomness matters, never zero
        let r = [7u8; 32];
        assert_eq!(seed_from_randomness(&r), seed_from_randomness(&r));
        let mut r2 = r;
        r2[31] ^= 1; // last byte must change the seed too
        assert_ne!(seed_from_randomness(&r), seed_from_randomness(&r2));
        assert_ne!(seed_from_randomness(&[0u8; 32]), 0);
        // a round opened from a VRF seed replays exactly from that seed
        let mut a = fresh_market(seed_from_randomness(&r));
        let mut b = fresh_market(seed_from_randomness(&r));
        for _ in 0..180 {
            advance(&mut a);
            advance(&mut b);
        }
        assert_eq!(a.prices, b.prices);
        assert!(a.prices.iter().any(|p| *p != START_PRICE));
    }

    #[test]
    fn portfolio_value_math() {
        let entry = [START_PRICE; TICKERS];
        // flat prices -> start value, any weights summing to 10000
        assert_eq!(
            portfolio_value(&[2000; TICKERS], &entry, &entry),
            START_VALUE
        );
        // all-in ticker 0, price +10% -> +10% value
        let mut prices = entry;
        prices[0] = START_PRICE * 110 / 100;
        assert_eq!(
            portfolio_value(&[10_000, 0, 0, 0, 0], &entry, &prices),
            START_VALUE * 110 / 100
        );
        // half in ticker 0 (+10%), half flat -> +5%
        assert_eq!(
            portfolio_value(&[5_000, 5_000, 0, 0, 0], &entry, &prices),
            START_VALUE * 105 / 100
        );
    }
}
