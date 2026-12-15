import { NextRequest, NextResponse } from "next/server";
import { chainEnabled, endOnChain } from "~/server/chain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  if (!chainEnabled()) return NextResponse.json({ error: "on-chain writer disabled (set CHAIN_WRITER=1)" }, { status: 503 });
  const key = process.env.CHAIN_API_KEY;
  if (key && req.headers.get("x-api-key") !== key) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    const b = await req.json();
    if (b.winner !== "CREW" && b.winner !== "IMPOSTER") return NextResponse.json({ error: "winner required" }, { status: 400 });
    const hash = String(b.replayHash ?? "");
    if (!/^[0-9a-f]{64}$/i.test(hash)) return NextResponse.json({ error: "replayHash: 64-char sha256 hex required" }, { status: 400 });
    return NextResponse.json(await endOnChain(
      Number(b.gameId),
      b.winner,
      String(b.imposter ?? ""),
      Array.isArray(b.alive) ? b.alive.map(String) : [],
      hash,
    ));
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
