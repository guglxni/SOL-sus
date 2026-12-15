// Everything the betting UI needs from the on-chain program lives in ./ix; this module keeps the
// original import path working for the components.
export {
  ACCOUNT_DISC, DISC, LAMPORTS_PER_SOL, MAGIC_CONTEXT, MAGIC_PROGRAM, PROGRAM_ID, RPC_URL,
  accountDisc, agentPda, betPda, claimIx, decodeBet, decodeMarket, disc, fmtSol, gamePda,
  hash32, marketPda, placeBetIx,
} from "./ix";
export type { AccountName, BetRecord, IxName, MarketState } from "./ix";
