use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::{commit, delegate, ephemeral};
use ephemeral_rollups_sdk::ephem::commit_and_undelegate_accounts;
use ephemeral_rollups_sdk::cpi::{DelegateConfig, delegate_account, DelegateAccounts};

// Real devnet program id (deployed; see docs/DEPLOYMENT.md). `anchor deploy` prints the same id
// because the program keypair in target/deploy is what created it.
declare_id!("7jhhQhPfuJZVbB7CZmmcRBvXSKXBPf3J9fpnfcJhi2qi");

// ─────────────────────────────────────────────────────────────
//  #[ephemeral] MUST precede #[program].
//  It injects process_undelegation so delegated accounts can
//  exit the ER back to base layer.
// ─────────────────────────────────────────────────────────────
#[ephemeral]
#[program]
pub mod monadsus_solana {
    use super::*;

    // ── AGENT REGISTRY ────────────────────────────────────────

    /// Create (or refresh) the AgentStats PDA. Idempotent across games.
    /// Replaces: AgentRegistry.registerAgent(name)
    pub fn register_agent(ctx: Context<RegisterAgent>, colour: String) -> Result<()> {
        let s = &mut ctx.accounts.agent_stats;
        s.colour = colour.clone();
        s.authority = ctx.accounts.authority.key();
        s.bump = ctx.bumps.agent_stats;
        emit!(AgentCreated { colour, authority: ctx.accounts.authority.key() });
        Ok(())
    }

    /// Update AgentStats after a game. Only the authority that registered the agent may do it,
    /// so nobody can inflate another colour's record.
    /// Replaces: AgentRegistry.updateAgent(id, won)
    pub fn update_agent(ctx: Context<UpdateAgent>, _colour: String, won: bool) -> Result<()> {
        let s = &mut ctx.accounts.agent_stats;
        require!(s.authority == ctx.accounts.authority.key(), MonadSusError::NotAgentAuthority);
        s.games_played = s.games_played.saturating_add(1);
        if won {
            s.wins = s.wins.saturating_add(1);
        }
        emit!(AgentUpdated { colour: s.colour.clone(), won });
        Ok(())
    }

    // ── GAME REGISTRY ─────────────────────────────────────────

    /// Create GameState PDA on base layer.
    /// Replaces: GameRegistry.createGame(hash)
    pub fn create_game(
        ctx: Context<CreateGame>,
        game_id: u64,
        game_hash: [u8; 32],
        agent_colours: Vec<String>,
    ) -> Result<()> {
        let gs = &mut ctx.accounts.game_state;
        gs.game_id = game_id;
        gs.game_hash = game_hash;
        gs.status = GameStatus::Created;
        gs.resolver = ctx.accounts.authority.key();
        gs.agent_colours = agent_colours;
        gs.imposter_colour = String::new();
        gs.winner = String::new();
        gs.tick_count = 0;
        gs.bump = ctx.bumps.game_state;
        emit!(GameCreated { game_id, game_hash });
        Ok(())
    }

    /// Delegate GameState to the ER for fast ticks.
    /// Call this on base layer after create_game confirms.
    /// Uses the #[delegate] struct macro — ctx.accounts.delegate_game_state(...)
    pub fn delegate_game(ctx: Context<DelegateGame>, game_id: u64) -> Result<()> {
        let id_bytes = game_id.to_le_bytes();
        let pda_seeds: &[&[u8]] = &[b"game", &id_bytes];
        ctx.accounts.delegate_game_state(
            &ctx.accounts.payer.clone(),
            pda_seeds,
            DelegateConfig { commit_frequency_ms: 3_000, validator: None },
        )?;
        Ok(())
    }

    /// Transition Created → Running.
    pub fn start_game(ctx: Context<UpdateGameState>, _game_id: u64) -> Result<()> {
        let gs = &mut ctx.accounts.game_state;
        require!(gs.status == GameStatus::Created, MonadSusError::WrongStatus);
        require!(gs.resolver == ctx.accounts.resolver.key(), MonadSusError::NotResolver);
        gs.status = GameStatus::Running;
        Ok(())
    }

    /// Record a game-event tick. Runs on the ER (~10–50 ms).
    /// TypeScript sends this to the ER fqdn returned by the router.
    pub fn record_game_tick(
        ctx: Context<RecordGameTick>,
        game_id: u64,
        event_type: String,
        agent_colour: String,
        data_json: String,
    ) -> Result<()> {
        let gs = &mut ctx.accounts.game_state;
        require!(gs.status == GameStatus::Running, MonadSusError::GameNotRunning);
        gs.tick_count += 1;
        emit!(GameTickEvent { game_id, tick: gs.tick_count, event_type, agent_colour, data_json });
        Ok(())
    }

    // ── PREDICTION MARKETS ────────────────────────────────────

    /// Create MarketState PDA on base layer.
    /// Replaces: PredictionMarket.createMarket(gameId, question)
    pub fn create_market(
        ctx: Context<CreateMarket>,
        game_id: u64,
        market_index: u8,
        question: String,
    ) -> Result<()> {
        let m = &mut ctx.accounts.market_state;
        m.game_id = game_id;
        m.market_index = market_index;
        m.question = question.clone();
        m.yes_pool = 0;
        m.no_pool = 0;
        m.resolved = false;
        m.outcome = false;
        m.bump = ctx.bumps.market_state;
        emit!(MarketCreated { game_id, market_index, question });
        Ok(())
    }

    /// Delegate MarketState to the ER for fast betting.
    pub fn delegate_market(
        ctx: Context<DelegateMarket>,
        game_id: u64,
        market_index: u8,
    ) -> Result<()> {
        let id_bytes = game_id.to_le_bytes();
        let pda_seeds: &[&[u8]] = &[b"market", &id_bytes, &[market_index]];
        ctx.accounts.delegate_market_state(
            &ctx.accounts.payer.clone(),
            pda_seeds,
            DelegateConfig { commit_frequency_ms: 3_000, validator: None },
        )?;
        Ok(())
    }

    /// Place a YES or NO bet. Runs on the ER, gasless for user.
    /// Replaces: PredictionMarket.betYes / betNo
    pub fn place_bet(
        ctx: Context<PlaceBet>,
        _game_id: u64,
        _market_index: u8,
        yes: bool,
        amount_lamports: u64,
    ) -> Result<()> {
        require!(!ctx.accounts.market_state.resolved, MonadSusError::MarketAlreadyResolved);
        require!(amount_lamports > 0, MonadSusError::ZeroAmount);

        // Custody: move the stake into the market PDA so `claim_reward` payouts are backed
        // by real lamports (previously only the pool counters were updated).
        anchor_lang::system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.bettor.to_account_info(),
                    to: ctx.accounts.market_state.to_account_info(),
                },
            ),
            amount_lamports,
        )?;

        let market = &mut ctx.accounts.market_state;
        let record = &mut ctx.accounts.bet_record;
        if record.bettor == Pubkey::default() {
            record.bettor = ctx.accounts.bettor.key();
            record.bump = ctx.bumps.bet_record;
        }
        if yes {
            market.yes_pool = market.yes_pool.checked_add(amount_lamports).ok_or(MonadSusError::PoolOverflow)?;
            record.yes_amount = record.yes_amount.checked_add(amount_lamports).ok_or(MonadSusError::PoolOverflow)?;
        } else {
            market.no_pool = market.no_pool.checked_add(amount_lamports).ok_or(MonadSusError::PoolOverflow)?;
            record.no_amount = record.no_amount.checked_add(amount_lamports).ok_or(MonadSusError::PoolOverflow)?;
        }
        emit!(BetPlaced {
            game_id: market.game_id,
            market_index: market.market_index,
            yes,
            amount_lamports,
            bettor: ctx.accounts.bettor.key(),
        });
        Ok(())
    }

    // ── SETTLEMENT ────────────────────────────────────────────

    /// Mark GameState as Finished on the ER before commit, and store the match's replay hash.
    /// The hash is the SHA-256 of the match event log (see src/chain/replay.ts), so anyone can
    /// re-derive it from the downloaded replay and compare it with what this account holds.
    /// After this confirms, TypeScript calls:
    ///   MagicIntentBundleBuilder.cauIntent(gameStatePda, marketStatePda).build()
    /// to commit + undelegate both accounts back to base layer.
    pub fn finish_game(
        ctx: Context<FinishGame>,
        game_id: u64,
        imposter_colour: String,
        winner: String,
        outcomes: Vec<bool>,
        replay_hash: [u8; 32],
    ) -> Result<()> {
        let gs = &mut ctx.accounts.game_state;
        require!(gs.status == GameStatus::Running, MonadSusError::GameNotRunning);
        require!(gs.resolver == ctx.accounts.authority.key(), MonadSusError::NotResolver);
        gs.status = GameStatus::Finished;
        gs.imposter_colour = imposter_colour.clone();
        gs.winner = winner.clone();
        gs.game_hash = replay_hash;
        emit!(GameFinished { game_id, imposter_colour, winner, outcomes, replay_hash });
        Ok(())
    }

    /// ER: schedule commit + undelegate of the GameState (and every market PDA passed as
    /// remaining accounts) back to the base layer. Call AFTER `finish_game` confirms on the ER.
    pub fn commit_and_undelegate_game<'info>(
        ctx: Context<'info, CommitGame<'info>>,
    ) -> Result<()> {
        require!(
            ctx.accounts.game_state.status == GameStatus::Finished,
            MonadSusError::WrongStatus
        );
        require!(
            ctx.accounts.game_state.resolver == ctx.accounts.payer.key(),
            MonadSusError::NotResolver
        );
        ctx.accounts.game_state.exit(&crate::ID)?;
        let game_info = ctx.accounts.game_state.to_account_info();
        let mut infos = vec![&game_info];
        for a in ctx.remaining_accounts.iter() {
            infos.push(a);
        }
        let payer = ctx.accounts.payer.to_account_info();
        let magic_ctx = ctx.accounts.magic_context.to_account_info();
        let magic_prog = ctx.accounts.magic_program.to_account_info();
        commit_and_undelegate_accounts(&payer, infos, &magic_ctx, &magic_prog, None)?;
        Ok(())
    }

    /// Base-layer: mark a single market resolved after GameState committed back.
    /// Call once per market. Only the game's resolver may set an outcome, so a third party
    /// cannot resolve (and drain) markets of a finished game.
    /// Replaces: GameResolver.resolveGame (per-market)
    pub fn resolve_market_base(
        ctx: Context<ResolveMarketBase>,
        _game_id: u64,
        _market_index: u8,
        outcome: bool,
    ) -> Result<()> {
        let gs = &ctx.accounts.game_state;
        require!(gs.status == GameStatus::Finished, MonadSusError::WrongStatus);
        require!(gs.resolver == ctx.accounts.authority.key(), MonadSusError::NotResolver);
        let m = &mut ctx.accounts.market_state;
        require!(!m.resolved, MonadSusError::MarketAlreadyResolved);
        m.resolved = true;
        m.outcome = outcome;
        emit!(MarketResolved {
            game_id: m.game_id,
            market_index: m.market_index,
            outcome,
        });
        Ok(())
    }

    /// Spectator claims SOL payout for a resolved market.
    /// Replaces: PredictionMarket.claim(marketId)
    pub fn claim_reward(
        ctx: Context<ClaimReward>,
        _game_id: u64,
        _market_index: u8,
    ) -> Result<()> {
        let market = &mut ctx.accounts.market_state;
        require!(market.resolved, MonadSusError::MarketNotResolved);
        let record = &mut ctx.accounts.bet_record;
        require!(!record.claimed, MonadSusError::AlreadyClaimed);

        let total_pool = market.yes_pool + market.no_pool;
        let winning_pool = if market.outcome { market.yes_pool } else { market.no_pool };
        require!(winning_pool > 0, MonadSusError::EmptyPool);

        let user_bet = if market.outcome { record.yes_amount } else { record.no_amount };
        require!(user_bet > 0, MonadSusError::NoBetOnWinningSide);

        let payout = (user_bet as u128)
            .checked_mul(total_pool as u128).ok_or(MonadSusError::PoolOverflow)?
            .checked_div(winning_pool as u128).ok_or(MonadSusError::PoolOverflow)? as u64;

        // The market PDA custodies the pools; never pay out more than it actually holds.
        let market_info = market.to_account_info();
        require!(payout <= market_info.lamports(), MonadSusError::PoolOverflow);

        record.claimed = true;
        **market_info.try_borrow_mut_lamports()? -= payout;
        **ctx.accounts.bettor.to_account_info().try_borrow_mut_lamports()? += payout;

        emit!(RewardClaimed {
            game_id: market.game_id,
            market_index: market.market_index,
            bettor: ctx.accounts.bettor.key(),
            payout,
        });
        Ok(())
    }
}

// ─────────────────────────────────────────────────────────────
//  ACCOUNT STRUCTS
// ─────────────────────────────────────────────────────────────

#[account]
#[derive(Default)]
pub struct AgentStats {
    pub colour: String,         // 4 + 32
    pub games_played: u64,
    pub wins: u64,
    pub authority: Pubkey,      // who may update this record
    pub bump: u8,
}
impl AgentStats { pub const LEN: usize = 8 + 4 + 32 + 8 + 8 + 32 + 1; }

#[account]
#[derive(Default)]
pub struct GameState {
    pub game_id: u64,
    pub game_hash: [u8; 32],
    pub status: GameStatus,
    pub resolver: Pubkey,
    pub agent_colours: Vec<String>, // max 10 colours × 36 bytes
    pub imposter_colour: String,
    pub winner: String,
    pub tick_count: u64,
    pub bump: u8,
}
impl GameState {
    // discriminator(8) + game_id(8) + game_hash(32) + status(1) + resolver(32)
    // + vec(4 + 10*(4+32)) + imposter(4+32) + winner(4+32) + tick(8) + bump(1)
    pub const LEN: usize = 8 + 8 + 32 + 1 + 32 + (4 + 10 * 36) + 36 + 36 + 8 + 1;
}

#[account]
#[derive(Default)]
pub struct MarketState {
    pub game_id: u64,
    pub market_index: u8,
    pub question: String,   // max 128 bytes
    pub yes_pool: u64,
    pub no_pool: u64,
    pub resolved: bool,
    pub outcome: bool,
    pub bump: u8,
}
impl MarketState { pub const LEN: usize = 8 + 8 + 1 + (4 + 128) + 8 + 8 + 1 + 1 + 1; }

#[account]
#[derive(Default)]
pub struct BetRecord {
    pub bettor: Pubkey,
    pub yes_amount: u64,
    pub no_amount: u64,
    pub claimed: bool,
    pub bump: u8,
}
impl BetRecord { pub const LEN: usize = 8 + 32 + 8 + 8 + 1 + 1; }

// ─────────────────────────────────────────────────────────────
//  INSTRUCTION CONTEXTS
// ─────────────────────────────────────────────────────────────

#[derive(Accounts)]
#[instruction(colour: String)]
pub struct RegisterAgent<'info> {
    #[account(
        init_if_needed, payer = authority, space = AgentStats::LEN,
        seeds = [b"agent", colour.as_bytes()], bump
    )]
    pub agent_stats: Account<'info, AgentStats>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(colour: String)]
pub struct UpdateAgent<'info> {
    #[account(mut, seeds = [b"agent", colour.as_bytes()], bump = agent_stats.bump)]
    pub agent_stats: Account<'info, AgentStats>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(game_id: u64)]
pub struct CreateGame<'info> {
    #[account(
        init, payer = authority, space = GameState::LEN,
        seeds = [b"game", game_id.to_le_bytes().as_ref()], bump
    )]
    pub game_state: Account<'info, GameState>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// SDK 0.16.2: #[delegate] is a STRUCT-LEVEL macro.
/// It reads fields marked with `del` inside #[account(mut, del)] and:
///   - auto-adds buffer_game_state, delegation_record_game_state, delegation_metadata_game_state
///   - auto-adds owner_program, delegation_program if not present
///   - generates delegate_game_state(&self, payer, seeds, config) method
#[delegate]
#[derive(Accounts)]
#[instruction(game_id: u64)]
pub struct DelegateGame<'info> {
    #[account(mut, del, seeds = [b"game", game_id.to_le_bytes().as_ref()], bump)]
    pub game_state: Account<'info, GameState>,
    #[account(mut)]
    pub payer: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(game_id: u64)]
pub struct UpdateGameState<'info> {
    #[account(mut, seeds = [b"game", game_id.to_le_bytes().as_ref()], bump = game_state.bump)]
    pub game_state: Account<'info, GameState>,
    pub resolver: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(game_id: u64)]
pub struct RecordGameTick<'info> {
    #[account(mut, seeds = [b"game", game_id.to_le_bytes().as_ref()], bump = game_state.bump)]
    pub game_state: Account<'info, GameState>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(game_id: u64, market_index: u8)]
pub struct CreateMarket<'info> {
    #[account(
        init, payer = authority, space = MarketState::LEN,
        seeds = [b"market", game_id.to_le_bytes().as_ref(), &[market_index]], bump
    )]
    pub market_state: Account<'info, MarketState>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// Same pattern: #[delegate] on the struct, `del` in the field's account constraint.
#[delegate]
#[derive(Accounts)]
#[instruction(game_id: u64, market_index: u8)]
pub struct DelegateMarket<'info> {
    #[account(mut, del, seeds = [b"market", game_id.to_le_bytes().as_ref(), &[market_index]], bump)]
    pub market_state: Account<'info, MarketState>,
    #[account(mut)]
    pub payer: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(game_id: u64, market_index: u8)]
pub struct PlaceBet<'info> {
    #[account(
        mut,
        seeds = [b"market", game_id.to_le_bytes().as_ref(), &[market_index]],
        bump = market_state.bump
    )]
    pub market_state: Account<'info, MarketState>,
    #[account(
        init_if_needed,
        payer = bettor,
        space = BetRecord::LEN,
        seeds = [b"bet", market_state.key().as_ref(), bettor.key().as_ref()],
        bump
    )]
    pub bet_record: Account<'info, BetRecord>,
    #[account(mut)]
    pub bettor: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(game_id: u64)]
pub struct FinishGame<'info> {
    #[account(mut, seeds = [b"game", game_id.to_le_bytes().as_ref()], bump = game_state.bump)]
    pub game_state: Account<'info, GameState>,
    pub authority: Signer<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct CommitGame<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub game_state: Account<'info, GameState>,
}

#[derive(Accounts)]
#[instruction(game_id: u64, market_index: u8)]
pub struct ResolveMarketBase<'info> {
    #[account(seeds = [b"game", game_id.to_le_bytes().as_ref()], bump = game_state.bump)]
    pub game_state: Account<'info, GameState>,
    #[account(
        mut,
        seeds = [b"market", game_id.to_le_bytes().as_ref(), &[market_index]],
        bump = market_state.bump
    )]
    pub market_state: Account<'info, MarketState>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(game_id: u64, market_index: u8)]
pub struct ClaimReward<'info> {
    #[account(
        mut,
        seeds = [b"market", game_id.to_le_bytes().as_ref(), &[market_index]],
        bump = market_state.bump
    )]
    pub market_state: Account<'info, MarketState>,
    #[account(
        mut,
        seeds = [b"bet", market_state.key().as_ref(), bettor.key().as_ref()],
        bump = bet_record.bump,
        has_one = bettor
    )]
    pub bet_record: Account<'info, BetRecord>,
    #[account(mut)]
    pub bettor: Signer<'info>,
}

// ─────────────────────────────────────────────────────────────
//  ENUMS
// ─────────────────────────────────────────────────────────────

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq, Default)]
pub enum GameStatus {
    #[default]
    Created,
    Running,
    Finished,
}

// ─────────────────────────────────────────────────────────────
//  EVENTS
// ─────────────────────────────────────────────────────────────

#[event] pub struct AgentCreated   { pub colour: String, pub authority: Pubkey }
#[event] pub struct AgentUpdated   { pub colour: String, pub won: bool }
#[event] pub struct GameCreated    { pub game_id: u64,   pub game_hash: [u8; 32] }
#[event] pub struct GameFinished   {
    pub game_id: u64, pub imposter_colour: String,
    pub winner: String, pub outcomes: Vec<bool>, pub replay_hash: [u8; 32],
}
#[event] pub struct MarketResolved { pub game_id: u64, pub market_index: u8, pub outcome: bool }
#[event] pub struct MarketCreated  { pub game_id: u64, pub market_index: u8, pub question: String }
#[event] pub struct BetPlaced      {
    pub game_id: u64, pub market_index: u8,
    pub yes: bool, pub amount_lamports: u64, pub bettor: Pubkey,
}
#[event] pub struct RewardClaimed  {
    pub game_id: u64, pub market_index: u8, pub bettor: Pubkey, pub payout: u64,
}
#[event] pub struct GameTickEvent  {
    pub game_id: u64, pub tick: u64,
    pub event_type: String, pub agent_colour: String, pub data_json: String,
}

// ─────────────────────────────────────────────────────────────
//  ERRORS
// ─────────────────────────────────────────────────────────────

#[error_code]
pub enum MonadSusError {
    #[msg("Game is not Running")]          GameNotRunning,
    #[msg("Wrong game status")]            WrongStatus,
    #[msg("Caller is not the resolver")]   NotResolver,
    #[msg("Market already resolved")]      MarketAlreadyResolved,
    #[msg("Market not resolved yet")]      MarketNotResolved,
    #[msg("Amount must be > 0")]           ZeroAmount,
    #[msg("No bet on winning side")]       NoBetOnWinningSide,
    #[msg("Reward already claimed")]       AlreadyClaimed,
    #[msg("Winning pool is empty")]        EmptyPool,
    #[msg("Caller does not own this agent record")] NotAgentAuthority,
    #[msg("Pool or payout overflow")]      PoolOverflow,
}
