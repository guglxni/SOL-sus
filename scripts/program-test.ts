// Runs the real SBF build of the program in LiteSVM and drives it through the same instruction
// builders the server and the betting page use (src/chain/ix.ts):
//
//   bash scripts/build-sbf.sh          # builds solsus_solana.so and MagicBlock's gpl_session from source
//   npx tsx scripts/program-test.ts
//
// Covers the base-layer side of betting: tickets (deposit vault), bets signed by the owner or a
// MagicBlock session key, the betting lock, payouts, refunds, cancel, and the rejections in between.
// The rollup itself (delegation, commits, VRF) cannot run in LiteSVM; the VRF pick is simulated by
// writing the game account the way callback_pick_imposter would. scripts/e2e-test.ts covers devnet.
import { existsSync } from "node:fs";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { address, getTransactionDecoder, lamports as asLamports, type Address } from "@solana/kit";
import { Clock, FailedTransactionMetadata, LiteSVM, TransactionMetadata } from "litesvm";
import {
  PROGRAM_ID, SESSION_PROGRAM_ID, CANCEL_AFTER_SECS, MAX_POSITIONS, accountDisc, configPda, decodeGameState, decodeMarket,
  decodeTicket, gamePda, ixCancelGame, ixClaimTicket, ixCreateGame, ixCreateMarket, ixCreateSession, ixFinishGame,
  ixOpenTicket, ixPlaceBet, ixResolveMarket, ixRevokeSession, marketPda, sessionTokenPda, ticketPda,
} from "../src/chain/ix";

const PROGRAM_SO = "contracts/solsus-solana/target/deploy/solsus_solana.so";
const SESSION_SO = "contracts/solsus-solana/target/gpl-session/session_keys.so";
for (const f of [PROGRAM_SO, SESSION_SO]) {
  if (!existsSync(f)) {
    console.error(`missing ${f}: run bash scripts/build-sbf.sh`);
    process.exit(1);
  }
}

// LiteSVM 1.x (SBPF v3 support, which devnet requires) speaks @solana/kit types; the instruction
// builders and keypairs stay web3.js, so these adapters convert at the edge.
const SOL = BigInt(LAMPORTS_PER_SOL);
const A = (k: PublicKey): Address => address(k.toBase58());
const svm = new LiteSVM();
svm.addProgramFromFile(A(PROGRAM_ID), PROGRAM_SO);
svm.addProgramFromFile(A(SESSION_PROGRAM_ID), SESSION_SO);
const txDecoder = getTransactionDecoder();

interface Acc { data: Uint8Array; owner: PublicKey; lamports: bigint }
function getAccount(k: PublicKey): Acc | null {
  const a = svm.getAccount(A(k));
  if (!a.exists) return null;
  return { data: a.data, owner: new PublicKey(a.programAddress), lamports: a.lamports };
}
function setAccount(k: PublicKey, owner: PublicKey, data: Uint8Array, lamports: bigint) {
  svm.setAccount({
    address: A(k), programAddress: A(owner), data, lamports: asLamports(lamports), executable: false, space: BigInt(data.length),
  });
}

let passed = 0;
const cu: Record<string, bigint> = {};
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`assert: ${msg}`);
  passed++;
}
const wallet = (sol = 10n) => {
  const k = Keypair.generate();
  svm.airdrop(A(k.publicKey), asLamports(sol * SOL));
  return k;
};
const lamports = (k: PublicKey): bigint => svm.getBalance(A(k)) ?? 0n;

function send(signers: Keypair[], ...ixs: TransactionInstruction[]) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signers[0].publicKey;
  tx.recentBlockhash = svm.latestBlockhash();
  tx.sign(...signers);
  const r = svm.sendTransaction(txDecoder.decode(tx.serialize()));
  svm.expireBlockhash(); // identical retries get a fresh signature
  return r;
}
function ok(label: string, signers: Keypair[], ...ixs: TransactionInstruction[]) {
  const r = send(signers, ...ixs);
  if (r instanceof FailedTransactionMetadata) {
    throw new Error(`${label} failed: ${r.err()}\n${r.meta().logs().join("\n")}`);
  }
  cu[label] = (r as TransactionMetadata).computeUnitsConsumed();
  passed++;
  return r;
}
function fails(label: string, errorName: string, signers: Keypair[], ...ixs: TransactionInstruction[]) {
  const r = send(signers, ...ixs);
  if (!(r instanceof FailedTransactionMetadata)) throw new Error(`${label}: expected ${errorName}, it succeeded`);
  const logs = r.meta().logs().join("\n");
  if (!logs.includes(errorName)) throw new Error(`${label}: expected ${errorName}, got ${r.err()}\n${logs}`);
  passed++;
}

// ---- state helpers ----------------------------------------------------------
const game = (id: number) => decodeGameState(getAccount(gamePda(id))!.data);
const market = (id: number, i: number) => decodeMarket(getAccount(marketPda(id, i))!.data);
const ticket = (id: number, owner: PublicKey) => decodeTicket(getAccount(ticketPda(id, owner))!.data);

/** Patch GameState the way callback_pick_imposter does (VRF cannot run here): status + imposter_index. */
function simulateVrfPick(id: number, imposterIndex: number) {
  const acc = getAccount(gamePda(id))!;
  const d = Buffer.from(acc.data);
  let o = 8 + 8 + 32;
  const statusAt = o;
  o += 1 + 32;
  const n = d.readUInt32LE(o);
  o += 4;
  for (let i = 0; i < n; i++) o += 4 + d.readUInt32LE(o);
  o += 4 + d.readUInt32LE(o); // imposter_colour
  o += 4 + d.readUInt32LE(o); // winner
  o += 8 + 1; // tick_count, bump
  d[statusAt] = 1; // Running
  d[o] = imposterIndex;
  setAccount(gamePda(id), acc.owner, d, acc.lamports);
}
function setTime(unix: bigint) {
  const c = svm.getClock();
  svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, unix));
}

// ---- setup: admin config (initialize_config needs the upgradeable loader, so write it directly) ----
const admin = wallet(100n);
{
  const [cfg, bump] = PublicKey.findProgramAddressSync([Buffer.from("config")], PROGRAM_ID);
  assert(cfg.equals(configPda()), "config pda");
  const data = Buffer.concat([Buffer.from(accountDisc("Config")), admin.publicKey.toBuffer(), Buffer.from([bump])]);
  setAccount(cfg, PROGRAM_ID, data, svm.minimumBalanceForRentExemption(BigInt(data.length)));
}
setTime(1_800_000_000n);

const COLOURS = ["Red", "Blue", "Lime"];
const G = 1_800_000_001;
const validator = new PublicKey("MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57");
ok("create_game", [admin], ixCreateGame(admin.publicKey, G, "ab".repeat(32), COLOURS, validator));
{
  const g = game(G);
  assert(g.status === "Created" && g.erValidator.equals(validator) && g.createdAt === 1_800_000_000, "game created, pinned, timestamped");
}
ok("create_market admin #1", [admin], ixCreateMarket(admin.publicKey, G, 1, "Will the Crew win?"));
const alice = wallet();
const bob = wallet();
const mallory = wallet();
ok("create_market user #130", [bob], ixCreateMarket(bob.publicKey, G, 130, "Will Blue call a meeting?"));
fails("user cannot take an admin index", "NotAdmin", [bob], ixCreateMarket(bob.publicKey, G, 2, "squat"));

// ---- tickets ---------------------------------------------------------------
ok("open_ticket", [alice], ixOpenTicket(alice.publicKey, G, SOL));
ok("open_ticket top-up", [alice], ixOpenTicket(alice.publicKey, G, SOL / 2n));
ok("open_ticket bob", [bob], ixOpenTicket(bob.publicKey, G, SOL));
{
  const t = ticket(G, alice.publicKey);
  assert(t.balance === (3n * SOL) / 2n && t.deposited === (3n * SOL) / 2n && t.owner.equals(alice.publicKey), "ticket funded");
}

// ---- bets signed by the owner ------------------------------------------------
ok("place_bet (owner)", [alice], ixPlaceBet(G, 1, true, (3n * SOL) / 10n, alice.publicKey));
fails("someone else's ticket", "NotTicketOwner", [mallory], ixPlaceBet(G, 1, true, 1n, alice.publicKey, mallory.publicKey, false));
fails("more than the balance", "InsufficientBalance", [alice], ixPlaceBet(G, 1, true, 5n * SOL, alice.publicKey));
fails("zero bet", "ZeroAmount", [alice], ixPlaceBet(G, 1, true, 0n, alice.publicKey));

// ---- bets signed by a MagicBlock session key (no wallet popup) ---------------------
const bobSession = Keypair.generate();
const now = Number(svm.getClock().unixTimestamp);
ok("create_session_v2", [bob, bobSession], ixCreateSession(bobSession.publicKey, bob.publicKey, now + 3600, SOL / 100n));
assert(lamports(bobSession.publicKey) === SOL / 100n, "session key topped up");
assert(getAccount(sessionTokenPda(bobSession.publicKey, bob.publicKey))?.owner.equals(SESSION_PROGRAM_ID), "session token created");
ok("place_bet (session key)", [bobSession], ixPlaceBet(G, 1, false, (2n * SOL) / 10n, bob.publicKey, bobSession.publicKey));
ok("place_bet (session, user market)", [bobSession], ixPlaceBet(G, 130, true, SOL / 10n, bob.publicKey, bobSession.publicKey));
{
  // Bob's valid session token presented against Alice's ticket
  const ix = ixPlaceBet(G, 1, true, 1n, alice.publicKey, bobSession.publicKey);
  ix.keys[4] = { pubkey: sessionTokenPda(bobSession.publicKey, bob.publicKey), isSigner: false, isWritable: false };
  fails("session key on another bettor's ticket", "InvalidSession", [bobSession], ix);
}
fails("session key without its token", "NotTicketOwner", [bobSession], ixPlaceBet(G, 1, true, 1n, bob.publicKey, bobSession.publicKey, false));
{
  const t = ticket(G, bob.publicKey);
  assert(t.positions.length === 2 && t.positions[0].no === (2n * SOL) / 10n && t.positions[1].yes === SOL / 10n, "positions recorded");
  assert(t.balance === (7n * SOL) / 10n, "bob balance after bets");
  const m = market(G, 1);
  assert(m.yesPool === (3n * SOL) / 10n && m.noPool === (2n * SOL) / 10n, "pools updated");
}
// expiry is enforced on the program's clock
setTime(BigInt(now + 3601));
fails("expired session", "InvalidSession", [bobSession], ixPlaceBet(G, 1, true, 1n, bob.publicKey, bobSession.publicKey));
setTime(BigInt(now + 10));
ok("revoke_session_v2", [bob], ixRevokeSession(bobSession.publicKey, bob.publicKey));
fails("revoked session", "AccountNotInitialized", [bobSession], ixPlaceBet(G, 1, true, 1n, bob.publicKey, bobSession.publicKey));

// ---- MAX_POSITIONS ---------------------------------------------------------------
const carol = wallet();
ok("open_ticket carol", [carol], ixOpenTicket(carol.publicKey, G, SOL));
for (let i = 0; i < MAX_POSITIONS; i++) {
  ok(`create_market #${140 + i}`, [carol], ixCreateMarket(carol.publicKey, G, 140 + i, `q${i}`));
  ok(`carol bet ${i}`, [carol], ixPlaceBet(G, 140 + i, true, 1_000n, carol.publicKey));
}
ok("create_market #150", [carol], ixCreateMarket(carol.publicKey, G, 150, "one too many"));
fails("ninth market", "TooManyPositions", [carol], ixPlaceBet(G, 150, true, 1_000n, carol.publicKey));
ok("same market again is not a new position", [carol], ixPlaceBet(G, 140, false, 1_000n, carol.publicKey));

// ---- betting lock + VRF pick ------------------------------------------------------
fails("claim before the game is over", "WrongStatus", [alice], ixClaimTicket(G, alice.publicKey, [1]));
simulateVrfPick(G, 1); // Blue
fails("bet after the lock", "BettingClosed", [alice], ixPlaceBet(G, 1, true, 1n, alice.publicKey));
fails("open ticket after the lock", "BettingClosed", [mallory], ixOpenTicket(mallory.publicKey, G, SOL));
fails("finish with a different Imposter", "ImposterMismatch", [admin], ixFinishGame(admin.publicKey, G, "Red", "CREW", [true], "cd".repeat(32)));
fails("finish by someone else", "NotResolver", [mallory], ixFinishGame(mallory.publicKey, G, "Blue", "CREW", [true], "cd".repeat(32)));
ok("finish_game", [admin], ixFinishGame(admin.publicKey, G, "Blue", "CREW", [true], "cd".repeat(32)));
ok("resolve market #1 YES", [admin], ixResolveMarket(admin.publicKey, G, 1, true));
fails("cancel a finished game", "WrongStatus", [admin], ixCancelGame(admin.publicKey, G));

// ---- claims --------------------------------------------------------------------
fails("claim with the wrong markets", "WrongMarketAccounts", [alice], ixClaimTicket(G, alice.publicKey, [130]));
fails("claim with missing markets", "WrongMarketAccounts", [bob], ixClaimTicket(G, bob.publicKey, [1]));
{
  const before = lamports(alice.publicKey);
  const rent = lamports(ticketPda(G, alice.publicKey)) - ticket(G, alice.publicKey).balance;
  // a third party may trigger the claim: the payout can only go to the owner
  ok("claim_ticket alice (winner, sent by a third party)", [mallory], ixClaimTicket(G, alice.publicKey, [1]));
  // won: 0.3 × 0.5 / 0.3 = 0.5 SOL, plus 1.2 unspent, plus the ticket rent
  assert(lamports(alice.publicKey) - before === SOL / 2n + (12n * SOL) / 10n + rent, "alice paid pool share + refund + rent");
  assert(getAccount(ticketPda(G, alice.publicKey)) === null || lamports(ticketPda(G, alice.publicKey)) === 0n, "ticket closed");
}
{
  const before = lamports(bob.publicKey);
  const rent = lamports(ticketPda(G, bob.publicKey)) - ticket(G, bob.publicKey).balance;
  ok("claim_ticket bob (lost #1, #130 unresolved)", [bob], ixClaimTicket(G, bob.publicKey, [1, 130]));
  // lost #1 (0); #130 unresolved → 0.1 back at face value; 0.7 unspent
  assert(lamports(bob.publicKey) - before + 5000n === (8n * SOL) / 10n + rent, "bob refunded stake on unresolved market + balance");
  assert(market(G, 130).yesPool === 0n, "refund shrinks the unresolved pool");
}
fails("claim twice", "AccountNotInitialized", [alice], ixClaimTicket(G, alice.publicKey, [1]));
{
  const m = market(G, 1);
  const rent = svm.minimumBalanceForRentExemption(BigInt(getAccount(marketPda(G, 1))!.data.length));
  assert(lamports(marketPda(G, 1)) === rent, `market #1 paid out exactly its pools (${lamports(marketPda(G, 1)) - rent} left over)`);
  assert(m.resolved && m.outcome, "market resolved YES");
}

// ---- cancel: refunds at face value ---------------------------------------------
const G2 = G + 1;
ok("create_game 2", [admin], ixCreateGame(admin.publicKey, G2, "ef".repeat(32), COLOURS));
ok("create_market g2", [admin], ixCreateMarket(admin.publicKey, G2, 1, "Will the Crew win?"));
ok("open_ticket g2", [alice], ixOpenTicket(alice.publicKey, G2, SOL));
ok("bet g2", [alice], ixPlaceBet(G2, 1, true, (4n * SOL) / 10n, alice.publicKey));
simulateVrfPick(G2, 0);
fails("anyone cancels too early", "NotResolver", [mallory], ixCancelGame(mallory.publicKey, G2));
setTime(BigInt(game(G2).createdAt + CANCEL_AFTER_SECS - 1));
fails("anyone cancels one second early", "NotResolver", [mallory], ixCancelGame(mallory.publicKey, G2));
setTime(BigInt(game(G2).createdAt + CANCEL_AFTER_SECS));
ok("anyone cancels after CANCEL_AFTER_SECS", [mallory], ixCancelGame(mallory.publicKey, G2));
assert(game(G2).status === "Cancelled", "game cancelled");
fails("finish a cancelled game", "GameNotRunning", [admin], ixFinishGame(admin.publicKey, G2, "Red", "CREW", [true], "00"));
{
  const before = lamports(alice.publicKey);
  const rent = lamports(ticketPda(G2, alice.publicKey)) - ticket(G2, alice.publicKey).balance;
  ok("claim_ticket after cancel", [mallory], ixClaimTicket(G2, alice.publicKey, [1]));
  assert(lamports(alice.publicKey) - before === SOL + rent, "full deposit back after cancel");
}

console.log(`program checks passed: ${passed}`);
console.log("compute units:", Object.fromEntries(
  ["create_game", "open_ticket", "place_bet (owner)", "place_bet (session key)", "claim_ticket bob (lost #1, #130 unresolved)", "finish_game"]
    .map((k) => [k, Number(cu[k])]),
));
