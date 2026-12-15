"use client";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { useCallback, useMemo, useState } from "react";
import { RPC_URL } from "~/chain/program";

interface Phantom {
  isPhantom?: boolean;
  connect(): Promise<{ publicKey: PublicKey }>;
  disconnect(): Promise<void>;
  signTransaction(tx: Transaction): Promise<Transaction>;
}
declare global {
  interface Window {
    solana?: Phantom;
  }
}

export function useWallet() {
  const connection = useMemo(() => new Connection(RPC_URL, "confirmed"), []);
  const [publicKey, setPublicKey] = useState<PublicKey | null>(null);
  const [error, setError] = useState<string | null>(null);

  const connect = useCallback(async () => {
    setError(null);
    const p = window.solana;
    if (!p?.isPhantom) {
      window.open("https://phantom.app/", "_blank");
      setError("Phantom not installed — get it at phantom.app");
      return;
    }
    try {
      const r = await p.connect();
      setPublicKey(r.publicKey);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const disconnect = useCallback(async () => {
    await window.solana?.disconnect().catch(() => {});
    setPublicKey(null);
  }, []);

  const sendTx = useCallback(
    async (ixs: Transaction["instructions"], conn: Connection = connection) => {
      if (!publicKey || !window.solana) throw new Error("Connect Phantom first");
      const { blockhash } = await conn.getLatestBlockhash();
      const tx = new Transaction({ recentBlockhash: blockhash, feePayer: publicKey }).add(...ixs);
      const signed = await window.solana.signTransaction(tx);
      const sig = await conn.sendRawTransaction(signed.serialize());
      await conn.confirmTransaction(sig, "confirmed");
      return sig;
    },
    [connection, publicKey],
  );

  return { connection, publicKey, connect, disconnect, sendTx, error };
}
