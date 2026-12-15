"use client";

import { Connection, PublicKey } from "@solana/web3.js";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  BetRecord, LAMPORTS_PER_SOL, MarketState, PROGRAM_ID, accountDisc, betPda, claimIx, decodeBet, decodeMarket, fmtSol, placeBetIx,
} from "~/chain/program";
import { useWallet } from "~/hooks/useWallet";

const POLL_MS = 5000;
type Market = MarketState & { pubkey: PublicKey; userYes: bigint; userNo: bigint; claimed: boolean };
type Toast = { id: number; msg: string; type: "info" | "success" | "error" };

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export default function Betting() {
  const { connection, publicKey, connect, disconnect, sendTx, error } = useWallet();
  const [markets, setMarkets] = useState<Market[] | null>(null);
  const [balance, setBalance] = useState<number | null>(null);
  const [status, setStatus] = useState<{ text: string; color: "" | "green" | "red" | "pulse" }>({ text: "Connect Phantom to load live markets", color: "" });
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const loading = useRef(false);

  const toast = useCallback((msg: string, type: Toast["type"] = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, msg, type }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
  }, []);

  useEffect(() => {
    if (error) toast(error, "error");
  }, [error, toast]);

  const fetchMarkets = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    setStatus({ text: "Loading on-chain markets...", color: "pulse" });
    try {
      const disc = hex(accountDisc("MarketState"));
      const seen = new Set<string>();
      const live: Market[] = [];
      let layer = "base layer";

      const decorate = async (pubkey: PublicKey, data: Uint8Array): Promise<Market> => {
        const m = decodeMarket(data);
        let rec: BetRecord | null = null;
        if (publicKey) {
          try {
            const info = await connection.getAccountInfo(betPda(pubkey, publicKey));
            if (info) rec = decodeBet(info.data);
          } catch {}
        }
        return { ...m, pubkey, userYes: rec?.yesAmount ?? 0n, userNo: rec?.noAmount ?? 0n, claimed: rec?.claimed ?? false };
      };

      // 1) The match this server is writing. While it is delegated the markets only exist on the
      //    ephemeral rollup, where getProgramAccounts on the base layer cannot see them.
      try {
        const r = await fetch("/api/chain/markets", { cache: "no-store" });
        if (r.ok) {
          const { game } = await r.json();
          if (game?.markets?.length) {
            const erConn = new Connection(game.erUrl, "confirmed");
            for (const mk of game.markets as { pubkey: string }[]) {
              try {
                const info = await erConn.getAccountInfo(new PublicKey(mk.pubkey));
                if (!info) continue;
                live.push(await decorate(new PublicKey(mk.pubkey), info.data));
                seen.add(mk.pubkey);
              } catch {}
            }
            if (seen.size) layer = game.delegated ? "ephemeral rollup" : "base layer";
          }
        }
      } catch {
        /* server route unavailable: the base-layer scan below still works */
      }

      // 2) Settled markets are committed back to the base layer, which is where claims happen.
      const all = await connection.getProgramAccounts(PROGRAM_ID);
      for (const { pubkey, account } of all) {
        if (seen.has(pubkey.toBase58())) continue;
        if (account.data.length < 8 || hex(account.data.slice(0, 8)) !== disc) continue;
        live.push(await decorate(pubkey, account.data));
      }

      live.sort((a, b) => Number(b.gameId - a.gameId) || a.marketIndex - b.marketIndex);
      setMarkets(live);
      setStatus(
        live.length
          ? { text: `${live.length} live markets · ${layer} · last updated ${new Date().toLocaleTimeString()}`, color: "green" }
          : { text: "No markets on-chain yet — record a match (Record on Solana) or start one from the game", color: "red" },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setStatus({ text: "Load failed: " + msg, color: "red" });
      toast("Load failed: " + msg, "error");
    } finally {
      loading.current = false;
    }
  }, [connection, publicKey, toast]);

  // poll every 5 s while a wallet is connected
  useEffect(() => {
    if (!publicKey) return;
    connection.getBalance(publicKey).then((b) => setBalance(b / LAMPORTS_PER_SOL)).catch(() => {});
    fetchMarkets();
    const t = setInterval(fetchMarkets, POLL_MS);
    return () => clearInterval(t);
  }, [publicKey, connection, fetchMarkets]);

  const key = (m: Market) => `${m.gameId}-${m.marketIndex}`;

  const placeBet = async (m: Market, yes: boolean) => {
    if (!publicKey) return toast("Connect Phantom first", "error");
    const sol = parseFloat((amounts[key(m)] ?? "").replace(",", "."));
    if (!sol || sol <= 0) return toast("Enter a valid SOL amount (e.g. 0.1)", "error");
    setBusy(key(m));
    try {
      toast("Sending transaction...");
      // A delegated market only accepts place_bet on the rollup that owns it.
      let txConn = connection;
      try {
        const r = await fetch(`/api/chain/er?account=${m.pubkey.toBase58()}`);
        if (r.ok) {
          const j = (await r.json()) as { erUrl?: string | null };
          if (j.erUrl) txConn = new Connection(j.erUrl, "confirmed");
        }
      } catch {}
      const ix = await placeBetIx(m.gameId, m.marketIndex, yes, BigInt(Math.round(sol * LAMPORTS_PER_SOL)), publicKey);
      const sig = await sendTx([ix], txConn);
      toast(`${yes ? "YES" : "NO"} bet confirmed: ${sig.slice(0, 16)}...`, "success");
      setTimeout(fetchMarkets, 2000);
    } catch (e) {
      toast("Bet failed: " + (e instanceof Error ? e.message : String(e)), "error");
    } finally {
      setBusy(null);
    }
  };

  const claim = async (m: Market) => {
    if (!publicKey) return toast("Connect Phantom first", "error");
    setBusy(key(m));
    try {
      toast("Claiming reward...");
      const sig = await sendTx([await claimIx(m.gameId, m.marketIndex, publicKey)]);
      toast(`Reward claimed: ${sig.slice(0, 16)}...`, "success");
      setTimeout(fetchMarkets, 2000);
    } catch (e) {
      toast("Claim failed: " + (e instanceof Error ? e.message : String(e)), "error");
    } finally {
      setBusy(null);
    }
  };

  const list = markets ?? [];
  const volume = list.reduce((s, m) => s + m.yesPool + m.noPool, 0n);
  const open = list.filter((m) => !m.resolved).length;
  const myBets = list.filter((m) => m.userYes > 0n || m.userNo > 0n).length;
  const addr = publicKey?.toBase58();

  return (
    <div className="container">
      <header className="top">
        <div>
          <Link href="/" className="logo-img" aria-label="SolSus home">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/logo.png" alt="SolSus" />
          </Link>
          <span className="network-badge">Solana · MagicBlock devnet</span>
        </div>
        <div style={{ textAlign: "right" }}>
          <button className={"btn" + (publicKey ? " connected" : "")} onClick={publicKey ? disconnect : connect}>
            {publicKey ? "Disconnect" : "Connect Phantom"}
          </button>
          {addr && (
            <div style={{ fontSize: 14, color: "#aaa", marginTop: 5 }}>
              {addr.slice(0, 6)}...{addr.slice(-4)}
              {balance !== null && ` · ${balance.toFixed(4)} SOL`}
            </div>
          )}
        </div>
      </header>

      <div className="statusbar">
        <div className={"dot " + status.color} />
        <span>{status.text}</span>
        <Link href="/watch" style={{ marginLeft: "auto" }}>
          Watch a match →
        </Link>
      </div>

      <div className="stats-bar">
        <Stat label="Total Markets" value={markets ? String(list.length) : "-"} />
        <Stat label="Open Markets" value={markets ? String(open) : "-"} />
        <Stat label="Total Volume" value={markets ? `${fmtSol(volume)} SOL` : "-"} />
        <Stat label="Your Active Bets" value={markets ? String(myBets) : "-"} />
      </div>

      <div style={{ display: "flex", alignItems: "center", marginBottom: 20, gap: 16 }}>
        <h2 className="section-title">Live Markets</h2>
        <button className="btn ghost small" style={{ marginLeft: 0 }} onClick={fetchMarkets} disabled={!publicKey}>
          Refresh
        </button>
      </div>

      <div className="markets-grid">
        {!list.length && (
          <div className="empty-state">
            <h3>{publicKey ? "No live markets found" : "Connect Phantom to begin"}</h3>
            <p>Live on-chain markets will appear here once a game is running.</p>
          </div>
        )}
        {list.map((m) => {
          const tot = m.yesPool + m.noPool;
          const yPct = tot > 0n ? (Number(m.yesPool) * 100) / Number(tot) : 50;
          const hasBet = m.userYes > 0n || m.userNo > 0n;
          const canClaim = m.resolved && !m.claimed && ((m.outcome && m.userYes > 0n) || (!m.outcome && m.userNo > 0n));
          return (
            <div key={key(m)} className={"market-card" + (m.resolved ? " resolved" : "")}>
              <div className="market-header">
                <span className="market-id">
                  Game {String(m.gameId)} · Mkt #{m.marketIndex + 1}
                </span>
                <span className={"market-status " + (m.resolved ? "resolved" : "open")}>{m.resolved ? "Resolved" : "Open"}</span>
              </div>
              <div className="market-question">{m.question}</div>
              <div className="market-pools">
                <div className="pool yes">
                  <div className="pool-label">YES Pool</div>
                  <div className="pool-amount">{fmtSol(m.yesPool)} SOL</div>
                  <div className="pool-odds">{yPct.toFixed(1)}%</div>
                </div>
                <div className="pool no">
                  <div className="pool-label">NO Pool</div>
                  <div className="pool-amount">{fmtSol(m.noPool)} SOL</div>
                  <div className="pool-odds">{(100 - yPct).toFixed(1)}%</div>
                </div>
              </div>
              {!m.resolved ? (
                <>
                  <input
                    className="bet-input"
                    type="number"
                    step="0.001"
                    min="0.001"
                    placeholder="Amount (SOL)"
                    value={amounts[key(m)] ?? ""}
                    onChange={(e) => setAmounts((a) => ({ ...a, [key(m)]: e.target.value }))}
                  />
                  <div className="bet-buttons">
                    <button className="bet-btn yes" disabled={busy === key(m)} onClick={() => placeBet(m, true)}>Bet YES</button>
                    <button className="bet-btn no" disabled={busy === key(m)} onClick={() => placeBet(m, false)}>Bet NO</button>
                  </div>
                </>
              ) : (
                <>
                  <div className={"outcome-badge " + (m.outcome ? "yes" : "no")}>Outcome: {m.outcome ? "YES" : "NO"}</div>
                  {canClaim && (
                    <button className="claim-btn" disabled={busy === key(m)} onClick={() => claim(m)}>Claim Reward</button>
                  )}
                </>
              )}
              {hasBet && (
                <div style={{ marginTop: 10, fontSize: 12, color: "#888" }}>
                  Your bets: {m.userYes > 0n && `YES ${fmtSol(m.userYes)} SOL  `}
                  {m.userNo > 0n && `NO ${fmtSol(m.userNo)} SOL`}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={"toast " + t.type}>{t.msg}</div>
        ))}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat-card">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}
