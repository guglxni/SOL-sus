import { NextRequest, NextResponse } from "next/server";
import { erEndpoint } from "~/server/chain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Proxy the MagicBlock router lookup so the browser does not have to call it cross-origin. */
export async function GET(req: NextRequest) {
  const account = req.nextUrl.searchParams.get("account");
  if (!account) return NextResponse.json({ error: "account required" }, { status: 400 });
  const erUrl = await erEndpoint(account);
  return NextResponse.json({ account, erUrl });
}
