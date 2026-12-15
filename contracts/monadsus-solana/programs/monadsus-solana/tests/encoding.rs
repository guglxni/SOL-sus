//! Prints the program's own instruction encoding and account layouts as JSON so the TypeScript
//! client can be checked against them (scripts/chain-encoding-test.ts). The client hand-encodes
//! Borsh instead of using an IDL, so this test is what keeps the two in sync.
//!
//!     cargo test --test encoding -- --nocapture      (writes target/chain-expected.json)
use anchor_lang::{InstructionData, ToAccountMetas};
use monadsus_solana::{instruction as ix, ID};

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn metas<A: ToAccountMetas>(a: &A) -> Vec<String> {
    a.to_account_metas(None)
        .iter()
        .map(|m| format!("{}:{}", m.is_signer as u8, m.is_writable as u8))
        .collect()
}

const HASH: [u8; 32] = [7u8; 32];
const GAME: u64 = 1_700_000_000;

#[test]
fn dump_encoding() {
    let k = anchor_lang::prelude::Pubkey::new_from_array([1u8; 32]);
    let out = serde_json::json!({
        "programId": ID.to_string(),
        "data": {
            "register_agent": hex(&ix::RegisterAgent { colour: "Red".into() }.data()),
            "update_agent": hex(&ix::UpdateAgent { _colour: "Red".into(), won: true }.data()),
            "create_game": hex(&ix::CreateGame { game_id: GAME, game_hash: HASH, agent_colours: vec!["Red".into(), "Blue".into()] }.data()),
            "create_market": hex(&ix::CreateMarket { game_id: GAME, market_index: 3, question: "Will the Crew win?".into() }.data()),
            "delegate_game": hex(&ix::DelegateGame { game_id: GAME }.data()),
            "delegate_market": hex(&ix::DelegateMarket { game_id: GAME, market_index: 3 }.data()),
            "start_game": hex(&ix::StartGame { _game_id: GAME }.data()),
            "record_game_tick": hex(&ix::RecordGameTick { game_id: GAME, event_type: "KILL".into(), agent_colour: "Red".into(), data_json: "{}".into() }.data()),
            "place_bet": hex(&ix::PlaceBet { _game_id: GAME, _market_index: 3, yes: true, amount_lamports: 100_000_000 }.data()),
            "finish_game": hex(&ix::FinishGame { game_id: GAME, imposter_colour: "Red".into(), winner: "CREW".into(), outcomes: vec![true, false, true], replay_hash: HASH }.data()),
            "commit_and_undelegate_game": hex(&ix::CommitAndUndelegateGame {}.data()),
            "resolve_market_base": hex(&ix::ResolveMarketBase { _game_id: GAME, _market_index: 3, outcome: true }.data()),
            "claim_reward": hex(&ix::ClaimReward { _game_id: GAME, _market_index: 3 }.data()),
        },
        "accounts": {
            "register_agent": metas(&monadsus_solana::__client_accounts_register_agent::RegisterAgent { agent_stats: k, authority: k, system_program: k }),
            "update_agent": metas(&monadsus_solana::__client_accounts_update_agent::UpdateAgent { agent_stats: k, authority: k }),
            "create_game": metas(&monadsus_solana::__client_accounts_create_game::CreateGame { game_state: k, authority: k, system_program: k }),
            "create_market": metas(&monadsus_solana::__client_accounts_create_market::CreateMarket { market_state: k, authority: k, system_program: k }),
            "delegate_game": metas(&monadsus_solana::__client_accounts_delegate_game::DelegateGame {
                buffer_game_state: k, delegation_record_game_state: k, delegation_metadata_game_state: k,
                game_state: k, payer: k, owner_program: k, delegation_program: k, system_program: k,
            }),
            "delegate_market": metas(&monadsus_solana::__client_accounts_delegate_market::DelegateMarket {
                buffer_market_state: k, delegation_record_market_state: k, delegation_metadata_market_state: k,
                market_state: k, payer: k, owner_program: k, delegation_program: k, system_program: k,
            }),
            "start_game": metas(&monadsus_solana::__client_accounts_update_game_state::UpdateGameState { game_state: k, resolver: k }),
            "record_game_tick": metas(&monadsus_solana::__client_accounts_record_game_tick::RecordGameTick { game_state: k, authority: k }),
            "place_bet": metas(&monadsus_solana::__client_accounts_place_bet::PlaceBet { market_state: k, bet_record: k, bettor: k, system_program: k }),
            "finish_game": metas(&monadsus_solana::__client_accounts_finish_game::FinishGame { game_state: k, authority: k }),
            "commit_and_undelegate_game": metas(&monadsus_solana::__client_accounts_commit_game::CommitGame { payer: k, game_state: k, magic_program: k, magic_context: k }),
            "resolve_market_base": metas(&monadsus_solana::__client_accounts_resolve_market_base::ResolveMarketBase { game_state: k, market_state: k, authority: k }),
            "claim_reward": metas(&monadsus_solana::__client_accounts_claim_reward::ClaimReward { market_state: k, bet_record: k, bettor: k }),
        },
        "pda": {
            "game": anchor_lang::prelude::Pubkey::find_program_address(&[b"game", &GAME.to_le_bytes()], &ID).0.to_string(),
            "market3": anchor_lang::prelude::Pubkey::find_program_address(&[b"market", &GAME.to_le_bytes(), &[3u8]], &ID).0.to_string(),
            "agentRed": anchor_lang::prelude::Pubkey::find_program_address(&[b"agent", b"Red"], &ID).0.to_string(),
        },
    });
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/chain-expected.json");
    std::fs::write(&path, serde_json::to_string_pretty(&out).unwrap()).unwrap();
    println!("wrote {}", path.display());
}
