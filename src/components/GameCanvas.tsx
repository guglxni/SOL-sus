"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Assets, Audio_, loadAssets } from "~/engine/assets";
import { Colour, DT, HEIGHT, WIDTH } from "~/engine/constants";
import { HitRegion, render } from "~/engine/render";
import { Sim, SimEvent } from "~/engine/sim";
import {
  ADMIN_MAP, CAFE_COMP, GAS_CAN_POS, GAS_CAN_RADIUS, SECURITY_MONITOR, TASKS, TaskUI,
} from "~/engine/tasks";
import { buildReplay, downloadReplay } from "~/chain/replay";
import { useAgentBrain } from "~/engine/llm";
import { ChainRecorder } from "~/chain/recorder";

export type GameMode = "watch" | "play";
const HUMAN: Colour = "Red";
const near = (e: { x: number; y: number }, p: [number, number], r: number) => Math.hypot(e.x - p[0], e.y - p[1]) <= r;

export default function GameCanvas({ mode }: { mode: GameMode }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [progress, setProgress] = useState<[number, number]>([0, 1]);
  const [ready, setReady] = useState(false);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [log, setLog] = useState<SimEvent[]>([]);
  const [phase, setPhase] = useState("pregame");
  const [llm, setLlm] = useState(false);
  const [replayHash, setReplayHash] = useState<string | null>(null);
  const [chain, setChain] = useState(false);
  const [chainStatus, setChainStatus] = useState("");
  const chainOn = useRef(false);
  const recorder = useRef<ChainRecorder | null>(null);

  const assets = useRef<Assets | null>(null);
  const audio = useRef<Audio_ | null>(null);
  const sim = useRef<Sim | null>(null);
  const tasks = useRef<TaskUI | null>(null);
  const hits = useRef<HitRegion[]>([]);
  const camIdx = useRef(0);
  const keys = useRef(new Set<string>());
  const showMap = useRef(false);
  const paused = useRef(false);
  const llmOn = useRef(false);
  const brain = useAgentBrain();

  useEffect(() => {
    llmOn.current = llm;
  }, [llm]);
  useEffect(() => {
    chainOn.current = chain;
  }, [chain]);

  const newMatch = useCallback(() => {
    const a = assets.current!;
    const au = audio.current;
    setReplayHash(null);
    const s = new Sim(a.mapData, {
      human: mode === "play" ? HUMAN : null,
      preGameTicks: mode === "play" ? 0 : undefined,
      onEvent: (e) => {
        setLog((l) => [...l.slice(-60), e]);
        recorder.current?.event(e);
        if (!au) return;
        if (e.kind === "kill") au.play("kill");
        else if (e.kind === "meeting") {
          au.play(e.data?.body ? "body" : "alarm");
          tasks.current?.active && tasks.current.close();
          showMap.current = false;
        } else if (e.kind === "trading_locked") au.play("start");
        else if (e.kind === "sabotage" && String(e.text).includes("REACTOR")) au.play("crisis");
        else if (e.kind === "fixed" || e.kind === "win") au.stop("crisis");
        if (e.kind === "win") {
          au.stop("music");
          au.play(e.data?.winner === "CREW" ? "victory_crew" : "victory_imposter");
          buildReplay(s).then((r) => {
            setReplayHash(r.hash);
            recorder.current?.end(e.data?.winner as "CREW" | "IMPOSTER", s.imposter, s.aliveColours(), r.hash);
          });
        }
        if (e.kind === "vent") au.play("vent");
      },
    });
    sim.current = s;
    recorder.current = null;
    if (chainOn.current) {
      recorder.current = new ChainRecorder(setChainStatus);
      recorder.current.start(s.allColours);
    } else setChainStatus("");
    tasks.current = new TaskUI({
      sfx: (n) => au?.play(n),
      stop: (n) => au?.stop(n),
      complete: (id) => s.taskCompleted(id),
      toggleRole: () => {
        // Python "Become Imposter" cafeteria cheat: swap the player's role
        const ag = s.agents.get(HUMAN)!;
        ag.role = ag.role === "IMPOSTER" ? "CREW" : "IMPOSTER";
        if (ag.role === "IMPOSTER") s.imposter = HUMAN;
      },
    });
    // handle for debugging / automated tests
    (window as unknown as { __game: unknown }).__game = { sim: s, tasks: tasks.current };
    setLog([...s.eventLog]);
    showMap.current = false;
    paused.current = false;
    camIdx.current = mode === "play" ? s.allColours.indexOf(HUMAN) : s.allColours.indexOf(s.imposter);
    if (au && started) {
      au.stopAll();
      au.play("music");
      if (mode === "play") au.play("start");
    }
  }, [mode, started]);

  // ---- load assets once ----------------------------------------------------
  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        await new FontFace("RubikXB", "url(/assets/fonts/Rubik-ExtraBold.ttf)").load().then((f) => document.fonts.add(f)).catch(() => {});
        const a = await loadAssets((d, t) => !dead && setProgress([d, t]));
        if (dead) return;
        assets.current = a;
        audio.current = new Audio_();
        setReady(true);
      } catch (e) {
        if (!dead) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      dead = true;
      audio.current?.stopAll();
    };
  }, []);

  // ---- SPACE: context-sensitive interaction (game.py draw() trigger blocks) --
  const interact = useCallback(() => {
    const s = sim.current!;
    const t = tasks.current!;
    const au = audio.current;
    if (mode !== "play" || s.phase !== "playing" || t.open) return;
    const me = s.ent(HUMAN);
    if (!me.alive) return;
    const imp = s.role(HUMAN) === "IMPOSTER";

    const prompt = s.humanPrompt();
    if (prompt.kind === "vent") {
      s.toggleVent(HUMAN);
      return;
    }
    if (prompt.kind === "emergency") {
      if (s.pressEmergencyButton(HUMAN) === "cooldown") au?.play("kill_cooldown");
      return;
    }
    if (near(me, CAFE_COMP.pos, CAFE_COMP.radius)) return t.openOverlay("cafe");
    if (near(me, SECURITY_MONITOR.pos, SECURITY_MONITOR.radius)) return t.openOverlay("security");
    if (near(me, ADMIN_MAP.pos, ADMIN_MAP.radius)) return t.openOverlay("admin");
    if (imp) return;
    if (!t.hasGasCan && !t.done.has("fuel") && near(me, GAS_CAN_POS, GAS_CAN_RADIUS)) {
      t.hasGasCan = true;
      au?.play("pick_gas");
      return;
    }
    const def = TASKS.find((d) => near(me, d.pos, d.radius));
    if (def) t.openTask(def.id);
  }, [mode]);

  // ---- game loop -----------------------------------------------------------
  useEffect(() => {
    if (!ready || !started) return;
    newMatch();
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    let raf = 0;
    let last = performance.now();
    let acc = 0;
    let lastPhase = "";
    let stepSound = 0;

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const s = sim.current!;
      const tk = tasks.current!;
      acc += Math.min(0.25, (now - last) / 1000);
      last = now;

      const k = keys.current;
      s.input.left = k.has("ArrowLeft") || k.has("KeyA");
      s.input.right = k.has("ArrowRight") || k.has("KeyD");
      s.input.up = k.has("ArrowUp") || k.has("KeyW");
      s.input.down = k.has("ArrowDown") || k.has("KeyS");
      s.input.kill = k.has("Enter") || k.has("NumpadEnter");
      s.input.frozen = tk.open;

      while (acc >= DT) {
        if (!paused.current) {
          s.step();
          tk.step(assets.current!);
          if (llmOn.current) brain.tick(s);
          if (mode === "play" && s.phase === "playing" && (s.ent(HUMAN).vx || s.ent(HUMAN).vy) && ++stepSound % 14 === 0) audio.current?.play("step");
        }
        acc -= DT;
      }
      if (s.phase !== lastPhase) {
        lastPhase = s.phase;
        setPhase(s.phase);
      }

      const human = mode === "play" ? HUMAN : null;
      const target = human ?? s.allColours[camIdx.current % s.allColours.length];
      hits.current = render(ctx, s, assets.current!, {
        cameraTarget: target, human, revealImposter: mode === "watch", tasks: tk, showMap: showMap.current, paused: paused.current,
      });
    };
    raf = requestAnimationFrame(frame);

    const onKeyDown = (e: KeyboardEvent) => {
      if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab", "AltLeft", "AltRight"].includes(e.code)) e.preventDefault();
      const s = sim.current!;
      const tk = tasks.current!;
      if (e.repeat && e.code !== "ArrowLeft" && e.code !== "ArrowRight") {
        keys.current.add(e.code);
        return;
      }
      keys.current.add(e.code);
      tk.keyDown(e.code);

      if (e.code === "Space" && s.phase === "over") return newMatch();
      if (mode === "watch") {
        if (e.code === "Tab") {
          const alive = s.aliveColours();
          if (!alive.length) return;
          const cur = s.allColours[camIdx.current % s.allColours.length];
          const ni = (Math.max(0, alive.indexOf(cur)) + (alive.includes(cur) ? 1 : 0)) % alive.length;
          camIdx.current = s.allColours.indexOf(alive[ni]);
        }
        const m = e.code.match(/^Digit(\d)$/);
        if (m) {
          const n = Number(m[1]);
          const idx = n === 0 ? 9 : n - 1;
          if (idx < s.allColours.length) camIdx.current = idx;
        }
        return;
      }

      // ---- play mode ----
      if (e.code === "Escape" || e.code === "KeyP") {
        if (tk.open) tk.close();
        else if (s.phase !== "meeting") {
          paused.current = !paused.current;
          audio.current?.play("back");
        }
        return;
      }
      if (paused.current) return;
      if (e.code === "Tab" && !tk.open && s.ent(HUMAN).alive) {
        showMap.current = !showMap.current;
        audio.current?.play("pause");
      }
      if (e.code === "Space" && !tk.open) interact();
      if (e.code === "ControlLeft" || e.code === "ControlRight") {
        if (s.toggleLights(HUMAN) === "denied") audio.current?.play("kill_cooldown");
      }
      if (e.code === "ShiftLeft" || e.code === "ShiftRight") {
        if (s.toggleReactor(HUMAN) === "denied") audio.current?.play("kill_cooldown");
      }
      if (e.code === "AltLeft" || e.code === "AltRight") {
        if (s.ventTeleport(HUMAN)) audio.current?.play("swap");
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      keys.current.delete(e.code);
      tasks.current?.keyUp(e.code);
    };
    const onBlur = () => keys.current.clear();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, started, mode, newMatch, interact]);

  const onCanvasClick = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current!;
    const r = c.getBoundingClientRect();
    const x = ((ev.clientX - r.left) / r.width) * WIDTH;
    const y = ((ev.clientY - r.top) / r.height) * HEIGHT;
    if (tasks.current?.open && assets.current) {
      tasks.current.click(x, y, assets.current);
      return;
    }
    const h = hits.current.find((q) => x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h);
    if (h) {
      sim.current?.humanVote(h.target);
      audio.current?.play("selected");
    }
  };

  const start = () => {
    setStarted(true);
    audio.current?.play("music");
  };

  return (
    <div className="gamewrap">
      <div className="canvasbox">
        <canvas ref={canvasRef} width={WIDTH} height={HEIGHT} onClick={onCanvasClick} />
        {!ready && !error && (
          <div className="overlay">
            <h2>Loading assets…</h2>
            <progress value={progress[0]} max={progress[1]} />
          </div>
        )}
        {error && (
          <div className="overlay">
            <h2>Could not load the game</h2>
            <p>{error}</p>
            <p>
              Run <code>npm run sync</code> in the project root to copy assets and build the map data.
            </p>
          </div>
        )}
        {ready && !started && (
          <div className="overlay">
            <h2>{mode === "play" ? "Play as Red" : "Spectate an autonomous match"}</h2>
            <p>
              {mode === "play"
                ? "WASD/arrows move · SPACE interacts (tasks, vents, emergency button) · ENTER kills · TAB map · CTRL/SHIFT sabotage lights/reactor (imposter, or fix them at the panel) · ALT hops vents · P pauses. Crew win by finishing all 8 tasks or ejecting the imposter."
                : "Ten AI agents, one Imposter. TAB cycles the camera, 1–9 picks an agent."}
            </p>
            <button className="btn" onClick={start}>
              Start
            </button>
          </div>
        )}
      </div>

      <div className="toolbar">
        <Link href="/">← Home</Link>
        <Link href="/bet">Betting markets</Link>
        {phase === "pregame" && <span className="pill">Pre-game trading — bets close when the countdown ends</span>}
        <label className="pill" title="Let an LLM write dialogue and cast votes (needs OPENAI_API_KEY or ANTHROPIC_API_KEY on the server)">
          <input type="checkbox" checked={llm} onChange={(e) => setLlm(e.target.checked)} /> LLM agents
        </label>
        <label className="pill" title="Writes this match to Solana devnet via /api/chain (server needs CHAIN_WRITER=1 and a funded keypair). Applies from the next match.">
          <input type="checkbox" checked={chain} onChange={(e) => setChain(e.target.checked)} /> Record on Solana (next match)
        </label>
        {chainStatus && <span className="pill">{chainStatus}</span>}
        {phase === "over" && sim.current && (
          <button className="btn small ghost" style={{ marginLeft: 0 }} onClick={() => buildReplay(sim.current!).then(downloadReplay)}>
            Download replay{replayHash ? ` · ${replayHash.slice(0, 10)}…` : ""}
          </button>
        )}
        <button
          className="btn small"
          onClick={() => {
            const m = !muted;
            setMuted(m);
            audio.current?.setMuted(m);
          }}
        >
          {muted ? "Unmute" : "Mute"}
        </button>
      </div>

      <details className="chat" open>
        <summary>Match log</summary>
        <ul>
          {log.slice(-25).map((e, i) => (
            <li key={i} className={e.kind}>
              <span>{Math.floor(e.tick / 60)}s</span> {e.text}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
