import { NextRequest, NextResponse } from "next/server";
import { activeGame } from "~/server/chain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Live markets for the match this server is writing, with the ephemeral-rollup endpoint that
 * holds them. Delegated accounts are not returned by getProgramAccounts on the base layer, so the
 * betting page asks here first and falls back to the base layer for settled matches.
 */
export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("gameId");
  const game = activeGame(id ? Number(id) : undefined);
  return NextResponse.json({ game });
}
