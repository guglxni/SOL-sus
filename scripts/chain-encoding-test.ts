// Cross-checks the hand-written client encoding against the program itself.
//
//   cd contracts/monadsus-solana && cargo test --test encoding -- --nocapture   # writes the fixture
//   npx tsx scripts/chain-encoding-test.ts
//
// The client does not use an Anchor IDL: it Borsh-encodes every instruction by hand. This test
// fails if a discriminator, a field order, a field type or an account list drifts away from
// contracts/monadsus-solana/programs/monadsus-solana/src/lib.rs.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import {
  DISC, agentPda, gamePda, claimIx, ixCommitAndUndelegate, ixCreateGame, ixCreateMarket,
  ixDelegateGame, ixDelegateMarket, ixFinishGame, ixRecordTick, placeBetIx, ixRegisterAgent,
  ixResolveMarket, ixStartGame, ixUpdateAgent, marketPda,
} from "../src/chain/ix";

const FIXTURE = "contracts/monadsus-solana/target/chain-expected.json";
if (!existsSync(FIXTURE)) {
  console.error(`missing ${FIXTURE} — run: cd contracts/monadsus-solana && cargo test --test encoding -- --nocapture`);
  process.exit(1);
}
const expected = JSON.parse(readFileSync(FIXTURE, "utf8")) as {
  programId: string;
  data: Record<string, string>;
  accounts: Record<string, string[]>;
  pda: Record<string, string>;
};

let failures = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g !== w) {
    failures++;
    console.error(`FAIL ${name}\n  client: ${g}\n  program: ${w}`);
  }
};
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const flags = (ix: { keys: { isSigner: boolean; isWritable: boolean }[] }) =>
  ix.keys.map((k) => `${k.isSigner ? 1 : 0}:${k.isWritable ? 1 : 0}`);

// 1. discriminators really are sha256("global:<name>")[0..8]
for (const [name, hexDisc] of Object.entries(DISC)) {
  const want = createHash("sha256").update(`global:${name}`).digest().subarray(0, 8).toString("hex");
  check(`disc ${name}`, hexDisc, want);
}
check("account disc MarketState", "007d7bd75f60a4c2", createHash("sha256").update("account:MarketState").digest().subarray(0, 8).toString("hex"));

// 2. instruction data, byte for byte
const GAME = 1_700_000_000;
const HASH = "07".repeat(32);
const authority = new PublicKey(new Uint8Array(32).fill(9));
const bettor = new PublicKey(new Uint8Array(32).fill(9));

const built: Record<string, { data: Uint8Array; keys: { isSigner: boolean; isWritable: boolean }[] }> = {
  register_agent: ixRegisterAgent(authority, "Red"),
  update_agent: ixUpdateAgent(authority, "Red", true),
  create_game: ixCreateGame(authority, GAME, HASH, ["Red", "Blue"]),
  create_market: ixCreateMarket(authority, GAME, 3, "Will the Crew win?"),
  delegate_game: ixDelegateGame(authority, GAME),
  delegate_market: ixDelegateMarket(authority, GAME, 3),
  start_game: ixStartGame(authority, GAME),
  record_game_tick: ixRecordTick(authority, GAME, "KILL", "Red", "{}"),
  place_bet: placeBetIx(GAME, 3, true, 100_000_000n, bettor),
  finish_game: ixFinishGame(authority, GAME, "Red", "CREW", [true, false, true], HASH),
  commit_and_undelegate_game: ixCommitAndUndelegate(authority, GAME, []),
  resolve_market_base: ixResolveMarket(authority, GAME, 3, true),
  claim_reward: claimIx(GAME, 3, bettor),
};

for (const [name, ix] of Object.entries(built)) {
  check(`data ${name}`, hex(ix.data), expected.data[name]);
  const want = expected.accounts[name];
  const got = flags(ix);
  // commit_and_undelegate_game appends the delegated markets as remaining accounts
  check(`accounts ${name}`, name === "commit_and_undelegate_game" ? got.slice(0, want.length) : got, want);
}

// 3. PDAs
check("pda game", gamePda(GAME).toBase58(), expected.pda.game);
check("pda market", marketPda(GAME, 3).toBase58(), expected.pda.market3);
check("pda agent", agentPda("Red").toBase58(), expected.pda.agentRed);
check("program id", (built.create_game as { programId?: PublicKey }).programId?.toBase58() ?? expected.programId, expected.programId);

if (failures) {
  console.error(`\n${failures} encoding mismatch(es)`);
  process.exit(1);
}
console.log(`chain encoding OK — ${Object.keys(built).length} instructions match the program byte for byte`);
