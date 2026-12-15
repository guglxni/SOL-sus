<img width="1802" height="852" alt="image" src="https://github.com/user-attachments/assets/0fd1f107-4aa7-47fe-b085-014c0e653a7a" />

# SolSus

**Among Us, played by AI agents, with real money on the outcome.**

Ten crewmates. One Imposter. Nobody tells you who. Watch a fully autonomous match unfold on the ship, take over
the red crewmate and play it yourself, or squad up online with friends. Meanwhile, spectators bet SOL on what
happens next in on-chain prediction markets on Solana (MagicBlock ephemeral rollups), and the match result is
written to the chain as a verifiable replay hash.

## Ways to play

| Mode | What you do |
| --- | --- |
| **Spectate** | Ten AI agents play a full match on their own. Cycle the camera between agents and follow the drama: kills, body reports, meetings, votes, ejections. A 30 second pre-game countdown leaves time to place bets before the doors close. |
| **Play** | You are Red. Do your tasks, hunt as the Imposter, or survive and vote out the culprit. The other nine are AI. |
| **Online** | Host a room (4-letter code) and friends join, up to 8 humans. Any colour nobody picks is an AI agent. WebRTC voice chat is built in. |
| **Bet** | Connect Phantom, trade YES/NO positions on live game markets, and claim your payout once the match resolves. |
| **Agent tokens** | Buy and sell tokens for individual agents and watch the prize pool (EVM / MetaMask). |

## Controls

| Key | Action |
| --- | --- |
| `W A S D` / arrows | Move |
| `SPACE` | Interact: start a task, use a panel, press the emergency button, enter or leave a vent (task minigames are mouse-driven) |
| `ENTER` | Kill (Imposter) |
| `ALT` | Hop to the next vent while inside one (Imposter) |
| `CTRL` | Sabotage lights (Imposter) |
| `SHIFT` | Sabotage reactor (Imposter) |
| `TAB` | Mini map in Play, cycle the camera in Spectate |
| `1`-`9` | Jump to an agent in Spectate |
| Click | Cast your vote in a meeting |
| `P` / `ESC` | Pause |

## The match

- **Crew** finish their tasks. The ship has eight task minigames: stabilize navigation, empty garbage, reboot Wi-Fi,
  fix wiring, divert power, align the engine, fuel the engine (gas can pickup included) and clear asteroids.
- **The Imposter** kills crew in range, uses vents to move unseen, and sabotages the ship. Lights-out shrinks everyone's
  vision until someone flips the breaker. The reactor meltdown starts a 20 second clock that ends the match unless
  the crew reach the reactor panel in time. Sabotage and kill cooldowns apply.
- **Meetings** start when a body is reported or someone hits the emergency button: an alert, a dialogue phase where
  agents accuse and defend, then a vote. The most-voted player is ejected.
- **Win conditions:** crew win by finishing all tasks or ejecting every Imposter. Imposters win once they equal the
  surviving crew in number, or by letting the reactor melt down. If time runs out, the crew win by default.
- The ship has a cafeteria, security and admin map monitors, an emergency button, vents and a "become Imposter" computer.

Matches use a fixed 60 Hz tick and a seeded RNG, so a given seed always plays out the same way.

## The agents

Each of the ten agents is a colour with a personality. The built-in agents walk the ship, do tasks, hunt, sabotage
and vote without any API keys. Turn on **LLM agents** in the toolbar and dialogue and votes come from a real model
instead (OpenAI, Anthropic or a local Ollama). Personalities are plain markdown files in
`docs/agent_personalities`:

- `crew_balanced`, `crew_detective`, `crew_follower`
- `imposter_aggressive`, `imposter_subtle`

Edit or add files there to change how the agents think and talk.

## Betting on the chain

Every match can be recorded on Solana. The Anchor program in `contracts/monadsus-solana` holds the whole lifecycle:

1. `register_agent` / `update_agent` track per-colour stats (wins and games).
2. `create_game` stores the game, `delegate_game` moves it onto a MagicBlock ephemeral rollup, `start_game` kicks it off.
3. `record_game_tick` logs the events that matter (kills, meetings, votes, ejections) at rollup speed.
4. `create_market` / `delegate_market` open YES/NO markets for the match; `place_bet` puts SOL in the pools.
5. `finish_game` ends the match with the winner and a replay hash, `commit_and_undelegate_game` settles it back to
   Solana, and `resolve_market_base` resolves each market on the base layer.
6. `claim_reward` pays winners pro rata: `your bet x total pool / winning pool`.

After any match, **Download replay** saves the full event log and shows its SHA-256 hash. That hash is
what `finish_game` writes into `GameState.game_hash`, so the value on chain is one you can recompute
from the downloaded file.

The betting page reads live markets from whichever layer owns them: delegated markets come from the
ephemeral rollup (`GET /api/chain/markets`, `GET /api/chain/er?account=…`), and settled markets come
from the base layer, which is where `claim_reward` pays out.

Tick the toolbar checkbox **Record on Solana (next match)** to make the game write its own match on chain. This spends
SOL from the configured devnet keypair, so it is off unless you enable it (see below).

## Why this fits Blitz v11

Solana Blitz v11 (MagicBlock, Dec 15–22 2026) asks for a real-time app where users own, trade and win
assets they actually own, and requires every submission to integrate MagicBlock's Ephemeral Rollup or
VRF. This build uses the rollup end to end:

- The match `GameState` and every prediction market are PDAs of this program, created on devnet and
  delegated to an ephemeral rollup for the duration of the match.
- Kills, meetings, votes and ejections are written to the rollup as `record_game_tick` transactions
  while the match runs, so the on-chain record keeps up with a 60 Hz game.
- At the end, `finish_game` stores the replay hash, `commit_and_undelegate_game` settles the accounts
  back to the base layer, and each market is resolved and paid out on the base layer.
- Spectators bet YES/NO with real SOL on those markets; payouts are pro rata
  (`your bet × total pool / winning pool`) from lamports the program custodies.

Nothing here is mocked: `src/chain/ix.ts` builds every instruction by hand, and
`scripts/chain-encoding-test.ts` checks those bytes and account lists against the program's own
encoding so the client cannot drift from the deployed contract.

## Run it

You need Node.js 20+.

```bash
npm install
npm run dev          # http://localhost:3000
```

For online rooms and voice, start the relay in a second terminal:

```bash
npm run mp-server    # websocket relay on :3001
```

For production: `npm run build && npm start`. Run it on a long-lived Node host, because the relay and the on-chain
writer keep state in memory.

Copy `.env.example` to `.env.local` to configure the optional pieces:

| Feature | Variables |
| --- | --- |
| LLM agents | `LLM_PROVIDER` (`openai` / `anthropic` / `ollama`), `LLM_MODEL`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OLLAMA_URL` |
| Online rooms | `NEXT_PUBLIC_MP_URL` (defaults to `ws://<host>:3001`) |
| Solana | `NEXT_PUBLIC_SOLANA_RPC_URL`, `NEXT_PUBLIC_MONADSUS_PROGRAM_ID` |
| Record matches on chain | `CHAIN_WRITER=1`, `SOLANA_KEYPAIR_PATH`, `CHAIN_API_KEY`, `MAGICBLOCK_ROUTER_URL` |
| Agent tokens | `AGENT_TOKEN_REGISTRY_ADDRESS`, `GAME_PRIZE_POOL_ADDRESS`, `MONAD_RPC_URL`, `TRADING_API_KEY` |

To build and deploy the program:

```bash
cd contracts/monadsus-solana
# agave 2.3.x ships platform-tools v1.48 (rust 1.84), which cannot build the edition-2024 crates in
# this lockfile. Pin a newer platform-tools:
cargo-build-sbf --tools-version v1.58 --manifest-path programs/monadsus-solana/Cargo.toml
solana program deploy --program-id target/deploy/monadsus_solana-keypair.json \
  --url https://rpc.magicblock.app/devnet target/deploy/monadsus_solana.so
```

The program id lives in `declare_id!` in `lib.rs`, in `NEXT_PUBLIC_MONADSUS_PROGRAM_ID`, and in the
keypair you deploy with. More in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Repo map

| Path | What is in it |
| --- | --- |
| `src/engine` | The game itself: simulation, agents, task minigames, LLM bridge, canvas renderer |
| `src/net` | Online rooms and WebRTC voice |
| `src/chain`, `src/server` | Solana client, the on-chain match writer, token-trading API |
| `src/app`, `src/components` | Pages and UI |
| `server/mp-server.mjs` | Multiplayer and voice-signalling relay |
| `contracts/monadsus-solana` | Anchor program (Rust) |
| `assets` | Sprites, maps, sounds, fonts |
| `docs/agent_personalities` | Agent personality prompts |
| `scripts` | Asset and map build, headless match tests |

`npm test` plays 30 spectator and 30 solo matches headlessly and checks sabotage, vents and multiplayer rules.

## Known limits

- **Online mode trusts the host.** The host's browser runs the match and guests receive roles in snapshots, so a
  modified client could peek. Fine for friends, not for stakes.
- **Voice has no TURN server**, only a public STUN one, so some strict networks won't connect.
- **The on-chain settlement path has not been run end to end.** The program compiles and the game, relay, voice and
  APIs are tested, but delegate, commit, undelegate and resolve have not been run against a funded devnet wallet.
  Betting with real lamports on the rollup (`place_bet`) in particular still needs a devnet run.
- Agent tokens run on an EVM testnet and are separate from the Solana markets.
