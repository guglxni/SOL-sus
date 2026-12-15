// Server-side Solana writer for the web game.
// Sequence (mirrors SolanaGameIntegration in the original Python integration):
//   start : register_agent* -> create_game -> create_market* -> delegate_game/market -> start_game
//   tick  : record_game_tick (ER)
//   end   : finish_game (ER, stores the replay hash) -> commit_and_undelegate_game (ER)
//           -> wait for the base layer -> resolve_market_base* -> update_agent*
//
// DEVNET ONLY and OFF by default: it spends the SOL of the keypair in SOLANA_KEYPAIR /
// SOLANA_KEYPAIR_PATH, so it only runs when CHAIN_WRITER=1 (and requires CHAIN_API_KEY if set).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  PROGRAM_ID, gamePda, ixCommitAndUndelegate, ixCreateGame, ixCreateMarket, ixDelegateGame,
  ixDelegateMarket, ixFinishGame, ixRecordTick, ixRegisterAgent, ixResolveMarket, ixStartGame,
  ixUpdateAgent, marketPda,
} from "~/chain/ix";

const BASE_RPC = process.env.SOLANA_RPC_URL ?? process.env.NEXT_PUBLIC_SOLANA_RPC_URL ?? "https://rpc.magicblock.app/devnet";
const ROUTER = process.env.MAGICBLOCK_ROUTER_URL ?? "https://devnet-router.magicblock.app/";

export const chainEnabled = () => process.env.CHAIN_WRITER === "1";

let kp: Keypair | null = null;
function keypair(): Keypair {
  if (kp) return kp;
  const raw = process.env.SOLANA_KEYPAIR ?? readFileSync((process.env.SOLANA_KEYPAIR_PATH ?? `${homedir()}/.config/solana/id.json`), "utf8");
  return (kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw))));
}

async function send(conn: Connection, ix: TransactionInstruction): Promise<string> {
  const k = keypair();
  const tx = new Transaction().add(ix);
  tx.feePayer = k.publicKey;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
  tx.recentBlockhash = blockhash;
  tx.sign(k);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  return sig;
}

export interface MarketRef { index: number; pubkey: string; question: string }
interface ActiveGame {
  id: number;
  conn: Connection;
  er: Connection;
  erUrl: string;
  delegated: boolean;
  markets: Record<string, number>;
  colours: string[];
}
const games = new Map<number, ActiveGame>();

/** ER endpoint serving a delegated account, from the MagicBlock router. */
export async function erEndpoint(target: string): Promise<string | null> {
  try {
    const r = await fetch(`${ROUTER}delegation_status?account=${target}`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const j = (await r.json()) as { fqdn?: string };
    if (!j.fqdn) return null;
    return j.fqdn.startsWith("http") ? j.fqdn : `https://${j.fqdn}`;
  } catch {
    return null;
  }
}

/** The match this server is currently writing, so the betting page can find live markets. */
export function activeGame(gameId?: number) {
  const g = gameId != null ? games.get(gameId) : [...games.values()].sort((a, b) => b.id - a.id)[0];
  if (!g) return null;
  const markets: MarketRef[] = Object.entries(g.markets).map(([question, index]) => ({
    index,
    pubkey: marketPda(g.id, index).toBase58(),
    question,
  }));
  return { gameId: g.id, erUrl: g.erUrl, baseUrl: BASE_RPC, delegated: g.delegated, markets };
}

export async function startOnChain(colours: string[], gameHashHex: string) {
  const k = keypair();
  const conn = new Connection(BASE_RPC, "confirmed");
  const id = Math.floor(Date.now() / 1000);
  const log: string[] = [];

  for (const c of colours) {
    try {
      await send(conn, ixRegisterAgent(k.publicKey, c));
    } catch (e) {
      // register_agent is init_if_needed, so a failure here is real (rent, RPC). Agent stats
      // must never stop a match from being recorded, so it is logged and skipped.
      log.push(`register ${c} failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  await send(conn, ixCreateGame(k.publicKey, id, gameHashHex, colours));
  log.push(`game ${id} created`);

  const markets: Record<string, number> = {};
  let idx = 0;
  const mk = async (key: string, q: string) => {
    idx++;
    markets[key] = idx;
    await send(conn, ixCreateMarket(k.publicKey, id, idx, q));
  };
  await mk("CREW_WINS", "Will the Crew win?");
  for (const c of colours) {
    await mk(`${c}_IS_IMPOSTER`, `Is ${c} the Imposter?`);
    await mk(`${c}_SURVIVES`, `Will ${c} survive?`);
  }
  log.push(`${idx} markets created`);

  // Delegate the game and every market to an ephemeral rollup. If delegation fails the match
  // still runs, on the base layer.
  let delegated = false;
  let erUrl = BASE_RPC;
  try {
    await send(conn, ixDelegateGame(k.publicKey, id));
    for (const i of Object.values(markets)) await send(conn, ixDelegateMarket(k.publicKey, id, i));
    const fqdn = await erEndpoint(gamePda(id).toBase58());
    if (!fqdn) throw new Error("router returned no fqdn for the delegated game");
    erUrl = fqdn;
    delegated = true;
    log.push(`delegated to ER ${erUrl}`);
  } catch (e) {
    log.push(`delegation failed (continuing on base layer): ${e instanceof Error ? e.message : e}`);
  }

  const er = new Connection(erUrl, "confirmed");
  // Once the game PDA is delegated it is owned by the delegation program on the base layer, so
  // start_game has to go to whichever layer currently owns it.
  await send(delegated ? er : conn, ixStartGame(k.publicKey, id));
  log.push(`game ${id} running on ${delegated ? "ER" : "base layer"}`);

  games.set(id, { id, conn, er, erUrl, delegated, markets, colours });
  return { gameId: id, markets, erUrl, delegated, log };
}

export async function tickOnChain(gameId: number, type: string, agent: string, data: unknown) {
  const g = games.get(gameId);
  if (!g) throw new Error("unknown game");
  return send(g.er, ixRecordTick(keypair().publicKey, gameId, type, agent, JSON.stringify(data ?? {})));
}

export async function endOnChain(gameId: number, winner: "CREW" | "IMPOSTER", imposter: string, alive: string[], replayHashHex: string) {
  const g = games.get(gameId);
  if (!g) throw new Error("unknown game");
  const k = keypair();
  const outcomes = new Map<number, boolean>();
  outcomes.set(g.markets.CREW_WINS, winner === "CREW");
  for (const c of g.colours) {
    outcomes.set(g.markets[`${c}_IS_IMPOSTER`], c === imposter);
    outcomes.set(g.markets[`${c}_SURVIVES`], alive.includes(c));
  }
  const indices = [...outcomes.keys()].sort((a, b) => a - b);

  // finish_game carries the replay hash, so the hash stored on chain is the one the downloaded
  // replay hashes to (src/chain/replay.ts) rather than the random commitment from create_game.
  await send(g.er, ixFinishGame(k.publicKey, gameId, imposter, winner, indices.map((i) => outcomes.get(i)!), replayHashHex));
  await send(g.er, ixCommitAndUndelegate(k.publicKey, gameId, indices));

  // wait for the GameState to be owned by the program on the base layer again
  let back = false;
  for (let n = 0; n < 60 && !back; n++) {
    const info = await g.conn.getAccountInfo(gamePda(gameId));
    back = !!info && info.owner.equals(PROGRAM_ID);
    if (!back) await new Promise((r) => setTimeout(r, 1000));
  }
  if (!back) throw new Error("GameState did not return to base layer within 60s");
  for (const i of indices) {
    await send(g.conn, ixResolveMarket(k.publicKey, gameId, i, outcomes.get(i)!));
  }

  // Per-colour records: a colour won if its side won the match.
  let agentsUpdated = 0;
  for (const c of g.colours) {
    const won = winner === "CREW" ? c !== imposter : c === imposter;
    try {
      await send(g.conn, ixUpdateAgent(k.publicKey, c, won));
      agentsUpdated++;
    } catch {
      /* stats are best-effort: the match result is already on chain */
    }
  }

  games.delete(gameId);
  return { resolved: indices.length, agentsUpdated, replayHash: replayHashHex, erUrl: g.erUrl, delegated: g.delegated };
}

/** Route a bet to whichever layer currently owns the market account. */
export async function betTarget(market: string) {
  const conn = new Connection(BASE_RPC, "confirmed");
  const info = await conn.getAccountInfo(new PublicKey(market));
  const delegated = !!info && !info.owner.equals(PROGRAM_ID);
  const fqdn = delegated ? await erEndpoint(market) : null;
  return { delegated, erUrl: fqdn ?? BASE_RPC };
}
