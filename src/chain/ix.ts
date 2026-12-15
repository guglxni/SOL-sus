// Instruction builders, PDA helpers and account decoders for the on-chain program.
//
// The web client does not ship an Anchor IDL: every instruction is Borsh-encoded here by hand and
// every account list mirrors the `#[derive(Accounts)]` struct in
// contracts/monadsus-solana/programs/monadsus-solana/src/lib.rs field for field.
// scripts/chain-encoding-test.ts recomputes the discriminators and compares the encoded bytes with
// the program's own `InstructionData` output, so drift between client and program fails a test.
//
// This module runs in the browser and on the server, so it keeps no Node-only imports.
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { Buffer } from "buffer";

export const PROGRAM_ID = new PublicKey(
  process.env.NEXT_PUBLIC_MONADSUS_PROGRAM_ID ?? "7jhhQhPfuJZVbB7CZmmcRBvXSKXBPf3J9fpnfcJhi2qi",
);
export const RPC_URL = process.env.NEXT_PUBLIC_SOLANA_RPC_URL ?? "https://rpc.magicblock.app/devnet";
export const LAMPORTS_PER_SOL = 1_000_000_000;

export const DLP = new PublicKey("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
export const MAGIC_PROGRAM = new PublicKey("Magic11111111111111111111111111111111111111");
export const MAGIC_CONTEXT = new PublicKey("MagicContext1111111111111111111111111111111");

/**
 * Anchor discriminators: the first 8 bytes of sha256("global:<instruction>").
 * Precomputed so the module stays synchronous and browser-safe;
 * scripts/chain-encoding-test.ts re-derives them from sha256 and fails if one is wrong.
 */
export const DISC = {
  register_agent: "879d42c30271af1e",
  update_agent: "5502b209778b66a4",
  create_game: "7c454b42b8dc48ce",
  delegate_game: "74b7466b70df7ad2",
  start_game: "f92ffcacb8a2f50e",
  record_game_tick: "d7d39becd57393eb",
  create_market: "67e261ebc8bcfbfe",
  delegate_market: "df7d6e9463b08f48",
  place_bet: "de3e43dc3fa67e21",
  finish_game: "a878567140740292",
  commit_and_undelegate_game: "6d63bc09c62c5997",
  resolve_market_base: "53b106f772e4c823",
  claim_reward: "955fb5f25e5a9ea2",
} as const;

/** Account discriminators, same recipe with "account:<name>". */
export const ACCOUNT_DISC = {
  AgentStats: "2bc01a70a2b04da4",
  GameState: "905ed0acf8638678",
  MarketState: "007d7bd75f60a4c2",
  BetRecord: "90d9666dc8a442b2",
} as const;

export type IxName = keyof typeof DISC;
export type AccountName = keyof typeof ACCOUNT_DISC;

const hexToBytes = (hex: string) => Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));
export const disc = (name: IxName) => hexToBytes(DISC[name]);
export const accountDisc = (name: AccountName) => hexToBytes(ACCOUNT_DISC[name]);

export const u8 = (v: number) => Uint8Array.of(v & 0xff);
export const bool = (v: boolean) => Uint8Array.of(v ? 1 : 0);
export function u64le(v: bigint | number): Uint8Array {
  const b = new Uint8Array(8);
  let n = BigInt(v);
  for (let i = 0; i < 8; i++) {
    b[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return b;
}
export function borshStr(s: string): Uint8Array {
  const d = new TextEncoder().encode(s);
  const out = new Uint8Array(4 + d.length);
  new DataView(out.buffer).setUint32(0, d.length, true);
  out.set(d, 4);
  return out;
}
export function borshVec(items: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(4 + items.reduce((n, i) => n + i.length, 0));
  new DataView(out.buffer).setUint32(0, items.length, true);
  let o = 4;
  for (const i of items) {
    out.set(i, o);
    o += i.length;
  }
  return out;
}
/** 32-byte value from a hex string (shorter input is right-padded, longer is truncated). */
export function hash32(hex: string): Uint8Array {
  const out = new Uint8Array(32);
  const clean = hex.replace(/^0x/, "").slice(0, 64);
  for (let i = 0; i < clean.length / 2; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return Buffer.from(out);
};

// ---- PDAs (seeds mirror lib.rs) ---------------------------------------------
export const pda = (seeds: (Buffer | Uint8Array)[], program = PROGRAM_ID) =>
  PublicKey.findProgramAddressSync(seeds.map((s) => Buffer.from(s)), program)[0];

export const agentPda = (colour: string) => pda([Buffer.from("agent"), Buffer.from(colour)]);
export const gamePda = (gameId: bigint | number) => pda([Buffer.from("game"), u64le(gameId)]);
export const marketPda = (gameId: bigint | number, index: number) => pda([Buffer.from("market"), u64le(gameId), u8(index)]);
export const betPda = (market: PublicKey, bettor: PublicKey) => pda([Buffer.from("bet"), market.toBytes(), bettor.toBytes()]);

const meta = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({ pubkey, isSigner, isWritable });
const ix = (keys: ReturnType<typeof meta>[], data: Buffer) => new TransactionInstruction({ programId: PROGRAM_ID, keys, data });
const data = (name: IxName, ...parts: Uint8Array[]) => cat(disc(name), ...parts);

// ---- instructions -----------------------------------------------------------

export const ixRegisterAgent = (authority: PublicKey, colour: string) =>
  ix([meta(agentPda(colour), false, true), meta(authority, true, true), meta(SystemProgram.programId, false, false)],
    data("register_agent", borshStr(colour)));

export const ixUpdateAgent = (authority: PublicKey, colour: string, won: boolean) =>
  ix([meta(agentPda(colour), false, true), meta(authority, true, false)],
    data("update_agent", borshStr(colour), bool(won)));

export const ixCreateGame = (authority: PublicKey, gameId: number | bigint, gameHashHex: string, colours: string[]) =>
  ix([meta(gamePda(gameId), false, true), meta(authority, true, true), meta(SystemProgram.programId, false, false)],
    data("create_game", u64le(gameId), hash32(gameHashHex), borshVec(colours.map(borshStr))));

export const ixCreateMarket = (authority: PublicKey, gameId: number | bigint, index: number, question: string) =>
  ix([meta(marketPda(gameId, index), false, true), meta(authority, true, true), meta(SystemProgram.programId, false, false)],
    data("create_market", u64le(gameId), u8(index), borshStr(question)));

/**
 * Accounts generated by the program's `#[delegate]` macro: buffer, delegation record and
 * delegation metadata are inserted before the delegated account, then owner_program,
 * delegation_program and system_program are appended after the declared fields.
 */
const delegateKeys = (target: PublicKey, payer: PublicKey) => [
  meta(pda([Buffer.from("buffer"), target.toBuffer()]), false, true),
  meta(pda([Buffer.from("delegation"), target.toBuffer()], DLP), false, true),
  meta(pda([Buffer.from("delegation-metadata"), target.toBuffer()], DLP), false, true),
  meta(target, false, true),
  meta(payer, true, true),
  meta(PROGRAM_ID, false, false),
  meta(DLP, false, false),
  meta(SystemProgram.programId, false, false),
];

export const ixDelegateGame = (payer: PublicKey, gameId: number | bigint) =>
  ix(delegateKeys(gamePda(gameId), payer), data("delegate_game", u64le(gameId)));

export const ixDelegateMarket = (payer: PublicKey, gameId: number | bigint, index: number) =>
  ix(delegateKeys(marketPda(gameId, index), payer), data("delegate_market", u64le(gameId), u8(index)));

export const ixStartGame = (resolver: PublicKey, gameId: number | bigint) =>
  ix([meta(gamePda(gameId), false, true), meta(resolver, true, false)], data("start_game", u64le(gameId)));

export const ixRecordTick = (authority: PublicKey, gameId: number | bigint, type: string, agent: string, json: string) =>
  ix([meta(gamePda(gameId), false, true), meta(authority, true, false)],
    data("record_game_tick", u64le(gameId), borshStr(type), borshStr(agent), borshStr(json)));

export const ixFinishGame = (
  authority: PublicKey,
  gameId: number | bigint,
  imposter: string,
  winner: string,
  outcomes: boolean[],
  replayHashHex: string,
) =>
  ix([meta(gamePda(gameId), false, true), meta(authority, true, false)],
    data("finish_game", u64le(gameId), borshStr(imposter), borshStr(winner), borshVec(outcomes.map(bool)), hash32(replayHashHex)));

/** CommitGame: declared accounts, the macro-appended magic_program and magic_context, then the delegated markets. */
export const ixCommitAndUndelegate = (payer: PublicKey, gameId: number | bigint, marketIndices: number[]) =>
  ix([
    meta(payer, true, true),
    meta(gamePda(gameId), false, true),
    meta(MAGIC_PROGRAM, false, false),
    meta(MAGIC_CONTEXT, false, true),
    ...marketIndices.map((i) => meta(marketPda(gameId, i), false, true)),
  ], data("commit_and_undelegate_game"));

export const ixResolveMarket = (authority: PublicKey, gameId: number | bigint, index: number, outcome: boolean) =>
  ix([meta(gamePda(gameId), false, false), meta(marketPda(gameId, index), false, true), meta(authority, true, false)],
    data("resolve_market_base", u64le(gameId), u8(index), bool(outcome)));

export const placeBetIx = (gameId: bigint | number, marketIndex: number, yes: boolean, lamports: bigint, bettor: PublicKey) => {
  const market = marketPda(gameId, marketIndex);
  return ix([
    meta(market, false, true),
    meta(betPda(market, bettor), false, true),
    meta(bettor, true, true),
    meta(SystemProgram.programId, false, false),
  ], data("place_bet", u64le(gameId), u8(marketIndex), bool(yes), u64le(lamports)));
};

export const claimIx = (gameId: bigint | number, marketIndex: number, bettor: PublicKey) => {
  const market = marketPda(gameId, marketIndex);
  return ix([
    meta(market, false, true),
    meta(betPda(market, bettor), false, true),
    meta(bettor, true, true),
  ], data("claim_reward", u64le(gameId), u8(marketIndex)));
};

// ---- Borsh decoding ---------------------------------------------------------

class Reader {
  o = 0;
  constructor(private b: Uint8Array) {}
  private need(n: number) {
    if (this.o + n > this.b.length) throw new Error("account data too short");
  }
  u8() { this.need(1); return this.b[this.o++]; }
  bool() { return this.u8() !== 0; }
  u64(): bigint {
    this.need(8);
    let v = 0n;
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(this.b[this.o + i]);
    this.o += 8;
    return v;
  }
  str(): string {
    this.need(4);
    const len = this.b[this.o] | (this.b[this.o + 1] << 8) | (this.b[this.o + 2] << 16) | (this.b[this.o + 3] << 24);
    this.o += 4;
    this.need(len);
    const s = new TextDecoder().decode(this.b.slice(this.o, this.o + len));
    this.o += len;
    return s;
  }
  pk() { this.need(32); const p = new PublicKey(this.b.slice(this.o, this.o + 32)); this.o += 32; return p; }
}

export interface MarketState {
  gameId: bigint;
  marketIndex: number;
  question: string;
  yesPool: bigint;
  noPool: bigint;
  resolved: boolean;
  outcome: boolean;
}
export interface BetRecord {
  bettor: PublicKey;
  yesAmount: bigint;
  noAmount: bigint;
  claimed: boolean;
}

export function decodeMarket(data: Uint8Array): MarketState {
  const r = new Reader(data.slice(8));
  return { gameId: r.u64(), marketIndex: r.u8(), question: r.str(), yesPool: r.u64(), noPool: r.u64(), resolved: r.bool(), outcome: r.bool() };
}
export function decodeBet(data: Uint8Array): BetRecord {
  const r = new Reader(data.slice(8));
  return { bettor: r.pk(), yesAmount: r.u64(), noAmount: r.u64(), claimed: r.bool() };
}

export const fmtSol = (lamports: bigint) => {
  const n = Number(lamports) / LAMPORTS_PER_SOL;
  return n < 0.001 && lamports > 0n ? "<0.001" : n.toFixed(3);
};
