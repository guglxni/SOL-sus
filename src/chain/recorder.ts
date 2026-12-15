// Client side of the on-chain writer (/api/chain/*, src/server/chain.ts): mirrors what
// SolanaGameIntegration does for the Python game. Calls are serialised so ticks never overtake
// the game creation, and any failure is reported but never interrupts the match.
import type { SimEvent } from "~/engine/sim";
import type { Colour } from "~/engine/constants";

const TICK_KINDS: Partial<Record<SimEvent["kind"], string>> = { kill: "KILL", meeting: "MEETING_START", vote: "VOTE", eject: "EJECT" };

export class ChainRecorder {
  gameId: number | null = null;
  private q: Promise<unknown> = Promise.resolve();
  private failed = false;

  constructor(private onStatus: (s: string) => void) {}

  private async post(path: string, body: unknown) {
    const r = await fetch(`/api/chain/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
    return j;
  }
  private enqueue(label: string, fn: () => Promise<unknown>) {
    this.q = this.q.then(async () => {
      if (this.failed) return;
      try {
        await fn();
      } catch (e) {
        this.failed = true;
        this.onStatus(`chain ${label} failed: ${e instanceof Error ? e.message : e}`);
      }
    });
  }

  start(colours: Colour[]) {
    this.onStatus("chain: creating game + markets…");
    // Seed commitment stored by create_game. finish_game overwrites it with the real replay hash,
    // so the value that ends up on chain is the SHA-256 of the downloaded replay.
    const hash = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
    this.enqueue("start", async () => {
      const j = await this.post("start", { colours, hash });
      this.gameId = j.gameId;
      this.onStatus(`chain: game ${j.gameId} live (${Object.keys(j.markets).length} markets)`);
    });
  }

  event(e: SimEvent) {
    const type = TICK_KINDS[e.kind];
    if (!type) return;
    const d = (e.data ?? {}) as Record<string, unknown>;
    const agent = String(d.killer ?? d.trigger ?? d.voter ?? d.ejected ?? "");
    this.enqueue("tick", async () => {
      if (this.gameId != null) await this.post("tick", { gameId: this.gameId, type, agent, data: d });
    });
  }

  end(winner: "CREW" | "IMPOSTER", imposter: Colour, alive: Colour[], replayHash: string) {
    this.enqueue("end", async () => {
      if (this.gameId == null) return;
      this.onStatus("chain: settling markets (finish → commit → resolve)…");
      const j = await this.post("end", { gameId: this.gameId, winner, imposter, alive, replayHash });
      this.onStatus(`chain: game ${this.gameId} settled, ${j.resolved} markets resolved, replay ${replayHash.slice(0, 10)}…`);
    });
  }
}
