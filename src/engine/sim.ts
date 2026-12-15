// Headless port of game/autonomous_game.py (+ the bits of game.py it relies on:
// map obstacles, spawn points, sprite physics). No DOM access in here.
import {
  AUTO_MEETING_INTERVAL, BODY_DETECT_RANGE, COLOURS, Colour, DIRECTIONS, DT, EJECT_TICKS,
  KILL_COOLDOWN, KILL_RANGE, MAX_GAME_TICKS, MEETING_ALERT_TICKS, MEETING_COOLDOWN,
  MEETING_DIALOGUE_TICKS, MEETING_VOTE_TICKS, PLAYER_SPEED, PRE_GAME_TRADING_TICKS, SPRITE_H,
  SPRITE_W, Direction,
} from "./constants";
import { Action, AgentController, Observation, Role, SimpleAgent } from "./agents";
import { Rng, choice, mulberry32, shuffle } from "./rng";
import { LIGHTS_FIX, NO_OF_MISSIONS, REACTOR_FIX } from "./tasks";

export const SABOTAGE_COOLDOWN = 900; // 15 s
export const REACTOR_TICKS = 1200; // 20 s until meltdown
export const MEETING_BUTTON_COOLDOWN = 900; // 15 s

export interface MapData {
  pixelWidth: number;
  pixelHeight: number;
  walls: [number, number, number, number][]; // x, y, w, h
  botSpawns: [number, number][];
  playerSpawns: [number, number][];
  vents: [number, number, number, number][];
  ventTeleports: [number, number][];
  emergencyButton: [number, number, number, number];
}

export interface Entity {
  colour: Colour;
  x: number;
  y: number;
  vx: number;
  vy: number;
  alive: boolean;
  facing: "up" | "down" | "left" | "right";
  frame: { up: number; down: number; left: number; right: number };
  moving: boolean;
}

export type Phase = "pregame" | "playing" | "meeting" | "eject" | "over";
export type Winner = "CREW" | "IMPOSTER" | null;
export type SimEventKind =
  | "start" | "kill" | "meeting" | "speak" | "vote" | "eject" | "win" | "info" | "trading_locked"
  | "sabotage" | "fixed" | "task" | "vent";

export interface SimEvent {
  tick: number;
  kind: SimEventKind;
  text: string;
  data?: Record<string, unknown>;
}

export interface HumanInput {
  left: boolean;
  right: boolean;
  up: boolean;
  down: boolean;
  kill: boolean;
  /** Freeze movement while a task window is open. */
  frozen?: boolean;
}

export interface SimOptions {
  seed?: number;
  /** Colour the player controls; omit for spectator-only (autonomous) mode. */
  human?: Colour | null;
  /** Online matches: every colour controlled by a person (the host's `human` is included). */
  humans?: Colour[];
  /** Online matches: which colour is the imposter (otherwise random). */
  imposter?: Colour;
  /** Length of the pre-game trading countdown in ticks (0 to skip). */
  preGameTicks?: number;
  onEvent?: (e: SimEvent) => void;
}

// Walk-cycle frames per direction (settings.py: range(1,18) / range(1,19)). Only these five
// colours ship animated sprites; the rest have a single frame per direction, as in the Python game.
const ANIMATED = new Set<Colour>(["Blue", "Green", "Orange", "Red", "Yellow"]);
const FULL = { up: 17, down: 18, left: 17, right: 17 };
export const frameCount = (c: Colour, d: "up" | "down" | "left" | "right") => (ANIMATED.has(c) ? FULL[d] : 1);

const overlap = (ax: number, ay: number, bx: number, by: number, bw: number, bh: number) =>
  ax < bx + bw && ax + SPRITE_W > bx && ay < by + bh && ay + SPRITE_H > by;

export type SnapEnt = [Colour, number, number, number, Entity["facing"], number, number, number, number, number];
export interface Snapshot {
  tick: number; phase: Phase; winner: Winner; imposter: Colour; colours: Colour[]; ents: SnapEnt[];
  bodies: { x: number; y: number; colour: Colour }[];
  killCooldown: number; meetingCooldown: number; sabotageCd: number;
  meetingPhase: 0 | 1 | 2; meetingTimer: number; meetingTrigger: Colour | null;
  votes: [Colour, Colour | null][]; dialogue: { colour: Colour; text: string }[];
  ejectTimer: number; ejected: Colour | null;
  night: boolean; reactorCritical: boolean; reactorTimer: number;
  hidden: Colour[]; tasksDone: number; preGameTimer: number; log: number;
}

export class Sim {
  readonly rng: Rng;
  readonly map: MapData;
  readonly human: Colour | null;
  /** All human-controlled colours (one in freeplay, several online). */
  readonly humans = new Set<Colour>();
  private forcedImposter: Colour | null = null;
  readonly onEvent?: (e: SimEvent) => void;

  entities = new Map<Colour, Entity>();
  agents = new Map<Colour, AgentController>();
  allColours: Colour[] = [];
  imposter!: Colour;

  phase: Phase = "playing";
  tick = 0;
  winner: Winner = null;

  deadBodies: { x: number; y: number; colour: Colour }[] = [];
  killCooldown = 0;
  meetingCooldown = 0;
  ticksSinceMeeting = 0;

  meetingPhase: 0 | 1 | 2 = 0;
  meetingTimer = 0;
  meetingTrigger: Colour | null = null;
  votes = new Map<Colour, Colour | null>();
  dialogueOrder: Colour[] = [];
  dialogueMessages: { colour: Colour; text: string }[] = [];
  spoken = new Set<Colour>();

  ejectTimer = 0;
  ejected: Colour | null = null;

  preGameTimer = 0;
  preGameTicks: number;

  // ---- freeplay-only systems (tasks / sabotage / vents) — enabled when a human plays ----
  readonly freeplay: boolean;
  night = false; // lights sabotaged
  reactorCritical = false;
  reactorTimer = 0;
  sabotageCd = 0;
  hidden = new Set<Colour>(); // imposters currently inside a vent
  tasksDone = 0;
  private ventCd = 0;
  private aiFixTimer = 0;
  private aiReactorFix = true; // will the AI crew rescue this meltdown?

  /** Optional LLM hook (see engine/llm.ts): return an action, "wait" to skip this tick, or null for the default agent. */
  llm: ((c: Colour, obs: Observation) => Action | "wait" | null) | null = null;
  private agentAction(c: Colour): Action {
    const obs = this.observation(c);
    if (this.llm && obs.meeting_active) {
      const r = this.llm(c, obs);
      if (r === "wait") return { type: "NONE" };
      if (r) {
        const ag = this.agents.get(c);
        if (ag instanceof SimpleAgent) {
          if (r.type === "SPEAK") ag.hasSpoken = true;
          if (r.type === "VOTE") ag.hasVoted = true;
        }
        return r;
      }
    }
    return this.agents.get(c)!.getAction(obs);
  }

  eventLog: SimEvent[] = [];
  /** Full ordered log kept for the replay hash / export (eventLog is capped). */
  readonly fullLog: SimEvent[] = [];
  input: HumanInput = { left: false, right: false, up: false, down: false, kill: false };
  /** Per-colour inputs for online matches (the local `input` is used for `human`). */
  readonly inputs = new Map<Colour, HumanInput>();
  private killLatches = new Set<Colour>();
  /** Online guest mirror: never steps, only renders host snapshots. */
  mirror = false;

  constructor(map: MapData, opts: SimOptions = {}) {
    this.map = map;
    this.rng = mulberry32(opts.seed ?? (Math.random() * 2 ** 32) >>> 0);
    this.human = opts.human ?? null;
    if (opts.human) this.humans.add(opts.human);
    for (const h of opts.humans ?? []) this.humans.add(h);
    this.freeplay = this.humans.size > 0;
    this.forcedImposter = opts.imposter ?? null;
    this.onEvent = opts.onEvent;
    this.preGameTicks = opts.preGameTicks ?? PRE_GAME_TRADING_TICKS;
    this.setup();
  }

  // ---- setup (autonomous_game.setup + game.new) ---------------------------

  private setup() {
    const r = this.rng;
    const mk = (colour: Colour, x: number, y: number, facing: Entity["facing"]): Entity => ({
      colour, x, y, vx: 0, vy: 0, alive: true, facing,
      frame: { up: 0, down: 0, left: 0, right: 0 }, moving: false,
    });

    // 10 bot spawn objects each get a random colour; the Red bot is removed and
    // Red becomes the camera-target "player" at a cafeteria spawn point.
    const spawnColours = shuffle(r, [...COLOURS]);
    this.map.botSpawns.forEach(([x, y], i) => {
      const c = spawnColours[i];
      if (!c || c === "Red") return;
      this.entities.set(c, mk(c, x, y, choice(r, ["left", "right", "down", "up"] as const)));
    });
    const [px, py] = choice(r, this.map.playerSpawns);
    this.entities.set("Red", mk("Red", px, py, "down"));

    this.allColours = ["Red", ...[...this.entities.keys()].filter((c) => c !== "Red")];
    const pick = choice(r, this.allColours);
    this.imposter = this.forcedImposter && this.allColours.includes(this.forcedImposter) ? this.forcedImposter : pick;

    for (const c of this.allColours) {
      const role: Role = c === this.imposter ? "IMPOSTER" : "CREW";
      this.agents.set(c, new SimpleAgent(c, role, r));
    }

    if (this.preGameTicks > 0) this.phase = "pregame";
    if (this.freeplay) {
      // game.py: every cooldown starts counting from game start
      this.killCooldown = 900;
      this.sabotageCd = SABOTAGE_COOLDOWN;
      this.meetingCooldown = MEETING_BUTTON_COOLDOWN;
    }
    this.log("start", `Match started — ${this.allColours.length} agents`);
    this.log("info", `Imposter: ${this.imposter}`);
  }

  // ---- helpers ------------------------------------------------------------

  log(kind: SimEventKind, text: string, data?: Record<string, unknown>) {
    const e: SimEvent = { tick: this.tick, kind, text, data };
    this.eventLog.push(e);
    this.fullLog.push(e);
    if (this.eventLog.length > 200) this.eventLog.shift();
    this.onEvent?.(e);
  }

  ent(c: Colour) {
    return this.entities.get(c)!;
  }
  role(c: Colour): Role {
    return this.agents.get(c)!.role;
  }
  aliveColours(): Colour[] {
    return this.allColours.filter((c) => this.ent(c).alive);
  }
  private dist(a: Entity, b: Entity) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }
  private isHuman(c: Colour) {
    return this.humans.has(c);
  }

  private inputFor(c: Colour): HumanInput {
    if (c === this.human) return this.input;
    let i = this.inputs.get(c);
    if (!i) this.inputs.set(c, (i = { left: false, right: false, up: false, down: false, kill: false }));
    return i;
  }

  observation(c: Colour): Observation {
    const e = this.ent(c);
    const alive = this.aliveColours();
    const nearby = alive.filter((o) => o !== c && !this.hidden.has(o) && this.dist(e, this.ent(o)) <= KILL_RANGE);
    const inMeeting = this.phase === "meeting";
    return {
      position: [e.x, e.y],
      nearby_agents: nearby,
      alive_agents: alive.filter((o) => o !== c),
      dead_agents: this.allColours.filter((o) => !this.ent(o).alive),
      role: this.role(c),
      meeting_active: inMeeting,
      meeting_phase: inMeeting ? (this.meetingPhase === 1 ? "dialogue" : this.meetingPhase === 2 ? "voting" : "none") : "none",
      can_kill: this.role(c) === "IMPOSTER" && this.killCooldown <= 0 && !inMeeting && e.alive,
    };
  }

  // ---- physics ------------------------------------------------------------

  private applyMove(c: Colour, dir: Direction | "") {
    const e = this.ent(c);
    e.vx = 0;
    e.vy = 0;
    e.moving = true;
    const f = dir === "LEFT" ? "left" : dir === "RIGHT" ? "right" : dir === "UP" ? "up" : dir === "DOWN" ? "down" : null;
    if (!f) {
      e.moving = false;
      return;
    }
    if (f === "left") e.vx = -PLAYER_SPEED;
    if (f === "right") e.vx = PLAYER_SPEED;
    if (f === "up") e.vy = -PLAYER_SPEED;
    if (f === "down") e.vy = PLAYER_SPEED;
    e.facing = f;
    e.frame[f] = (e.frame[f] + 1) % frameCount(e.colour, f);
  }

  private firstWallHit(x: number, y: number) {
    for (const w of this.map.walls) if (overlap(x, y, w[0], w[1], w[2], w[3])) return w;
    return null;
  }

  /**
   * Sweep one axis of a sprite box from `from` to `to` and return the coordinate where it first
   * touches a wall, or null when the path is clear.
   *
   * The old code moved both axes and then snapped the sprite to whichever wall happened to come
   * first in the map file, which teleported it to the far side of a room whenever two walls were
   * in play and let diagonal movement cut corners. Sweeping the leading edge against the walls the
   * sprite actually crosses fixes both: a blocked axis stops at the wall face, the other axis keeps
   * its motion, so walking diagonally into a wall slides along it.
   */
  private sweepAxis(
    from: number,
    to: number,
    other: number,
    size: number,
    otherSize: number,
    axis: 0 | 1,
  ): number | null {
    const dir = Math.sign(to - from);
    if (!dir) return null;
    let best: number | null = null;
    for (const w of this.map.walls) {
      const wPos = axis === 0 ? w[0] : w[1];
      const wSize = axis === 0 ? w[2] : w[3];
      const wOther = axis === 0 ? w[1] : w[0];
      const wOtherSize = axis === 0 ? w[3] : w[2];
      // Only walls the sprite actually overlaps on the other axis can block it.
      if (other + otherSize <= wOther || other >= wOther + wOtherSize) continue;
      if (dir > 0) {
        const edge = wPos - size;
        if (edge >= from - 1e-6 && edge < to) best = best === null ? edge : Math.min(best, edge);
      } else {
        const edge = wPos + wSize;
        if (edge <= from + 1e-6 && edge > to) best = best === null ? edge : Math.max(best, edge);
      }
    }
    return best;
  }

  /** Push a sprite out of any wall it is already standing in (spawns, vent teleports). */
  private depenetrate(e: Entity) {
    for (let guard = 0; guard < 4; guard++) {
      const hit = this.firstWallHit(e.x, e.y);
      if (!hit) return;
      const pushLeft = e.x + SPRITE_W - hit[0];
      const pushRight = hit[0] + hit[2] - e.x;
      const pushUp = e.y + SPRITE_H - hit[1];
      const pushDown = hit[1] + hit[3] - e.y;
      const min = Math.min(pushLeft, pushRight, pushUp, pushDown);
      if (min === pushLeft) e.x = hit[0] - SPRITE_W;
      else if (min === pushRight) e.x = hit[0] + hit[2];
      else if (min === pushUp) e.y = hit[1] - SPRITE_H;
      else e.y = hit[1] + hit[3];
    }
  }

  private stepPhysics() {
    for (const e of this.entities.values()) {
      if (e.vx !== 0) {
        const from = e.x;
        const to = from + e.vx * DT;
        const stop = this.sweepAxis(from, to, e.y, SPRITE_W, SPRITE_H, 0);
        e.x = stop ?? to;
        if (stop !== null) e.vx = 0;
      }
      if (e.vy !== 0) {
        const from = e.y;
        const to = from + e.vy * DT;
        const stop = this.sweepAxis(from, to, e.x, SPRITE_H, SPRITE_W, 1);
        e.y = stop ?? to;
        if (stop !== null) e.vy = 0;
      }
      // The Tiled map has no boundary walls on its outer edge, so the Python game
      // lets agents wander off into the void; keep them inside the map here.
      e.x = Math.max(0, Math.min(this.map.pixelWidth - SPRITE_W, e.x));
      e.y = Math.max(0, Math.min(this.map.pixelHeight - SPRITE_H, e.y));
      this.depenetrate(e);
      e.x = Math.max(0, Math.min(this.map.pixelWidth - SPRITE_W, e.x));
      e.y = Math.max(0, Math.min(this.map.pixelHeight - SPRITE_H, e.y));
    }
  }

  // ---- kill / meeting / win ----------------------------------------------

  tryKill(killerC: Colour, victimC: Colour): boolean {
    const killer = this.ent(killerC);
    const victim = this.ent(victimC);
    if (this.phase !== "playing") return false;
    if (!victim.alive || !killer.alive || this.role(killerC) !== "IMPOSTER" || this.killCooldown > 0) return false;
    if (this.hidden.has(killerC) || this.hidden.has(victimC)) return false;
    if (killerC === victimC) return false;
    if (this.dist(killer, victim) > KILL_RANGE) return false;
    victim.alive = false;
    victim.vx = victim.vy = 0;
    victim.moving = false;
    this.deadBodies.push({ x: victim.x, y: victim.y, colour: victimC });
    this.killCooldown = KILL_COOLDOWN;
    this.log("kill", `${killerC} killed ${victimC}!`, { killer: killerC, victim: victimC });
    return true;
  }

  startMeeting(trigger: Colour) {
    if (this.phase === "meeting" || this.meetingCooldown > 0) return;
    this.phase = "meeting";
    this.meetingPhase = 0;
    this.meetingTimer = 0;
    this.meetingTrigger = trigger;
    this.votes = new Map();
    this.dialogueOrder = shuffle(this.rng, this.aliveColours());
    this.dialogueMessages = [];
    this.spoken = new Set();
    this.agents.forEach((a) => a.resetVote());
    this.hidden.clear();
    this.allColours.forEach((c) => {
      const e = this.ent(c);
      e.vx = e.vy = 0;
      e.moving = false;
    });
    this.log("meeting", `Meeting called by ${trigger}!`, { trigger, body: this.deadBodies.length > 0 });
  }

  /** Human clicked a candidate (or null for skip) during the voting phase. */
  humanVote(target: Colour | null, who: Colour | null = this.human) {
    if (!who || !this.humans.has(who) || this.phase !== "meeting" || this.meetingPhase !== 2) return;
    if (!this.ent(who).alive || this.votes.has(who)) return;
    if (target && !this.ent(target).alive) return;
    this.votes.set(who, target);
  }

  private processVotes(): Colour | null {
    const counts = new Map<Colour, number>();
    let skips = 0;
    for (const v of this.votes.values()) {
      if (v === null) skips++;
      else counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    if (!counts.size) return null;
    const max = Math.max(...counts.values());
    const top = [...counts.entries()].filter(([, n]) => n === max).map(([c]) => c);
    return top.length === 1 && max > skips ? top[0] : null;
  }

  private endMeeting() {
    const ejected = this.processVotes();
    const summary = [...this.votes.entries()].map(([v, t]) => `${v}->${t ?? "skip"}`).join(", ");
    this.log("info", `Votes: ${summary}`);
    this.votes.forEach((target, voter) => this.log("vote", `${voter} voted ${target ?? "skip"}`, { voter, target }));

    if (ejected) {
      this.phase = "eject";
      this.ejectTimer = 0;
      this.ejected = ejected;
      const e = this.ent(ejected);
      e.alive = false;
      e.vx = e.vy = 0;
      const imp = this.role(ejected) === "IMPOSTER";
      this.log("eject", `${ejected} was ejected! ${imp ? "They were the Imposter!" : "They were NOT the Imposter."}`, {
        ejected, wasImposter: imp,
      });
    } else {
      this.phase = "playing";
      this.log("info", "No one was ejected (tie or skip).");
    }

    this.deadBodies = [];
    this.aliveColours().forEach((c, i) => {
      const [sx, sy] = this.map.playerSpawns[i % this.map.playerSpawns.length];
      const e = this.ent(c);
      e.x = sx;
      e.y = sy;
    });
    this.meetingCooldown = MEETING_COOLDOWN;
    this.ticksSinceMeeting = 0;
    if (!ejected) this.checkWin();
  }

  private checkBodyDetection() {
    if (!this.deadBodies.length || this.phase === "meeting" || this.meetingCooldown > 0 || this.reactorCritical) return;
    for (const c of this.aliveColours()) {
      if (this.role(c) === "IMPOSTER") continue;
      const e = this.ent(c);
      for (const b of this.deadBodies) {
        if (Math.hypot(e.x - b.x, e.y - b.y) <= BODY_DETECT_RANGE) {
          this.startMeeting(c);
          return;
        }
      }
    }
  }

  private checkWin(): boolean {
    const humanCrew = [...this.humans].filter((h) => this.role(h) === "CREW").length;
    if (this.freeplay && humanCrew > 0 && this.tasksDone >= NO_OF_MISSIONS * humanCrew) {
      return this.finish("CREW", "CREW WINS — all tasks completed!");
    }
    const alive = this.aliveColours();
    const crew = alive.filter((c) => this.role(c) === "CREW");
    const imps = alive.filter((c) => this.role(c) === "IMPOSTER");
    if (!imps.length) return this.finish("CREW", "CREW WINS — the imposter was eliminated!");
    if (imps.length >= crew.length) return this.finish("IMPOSTER", "IMPOSTER WINS — crew is outnumbered!");
    return false;
  }

  private finish(w: "CREW" | "IMPOSTER", msg: string) {
    this.phase = "over";
    this.winner = w;
    this.log("win", msg, { winner: w, imposter: this.imposter, alive: this.aliveColours() });
    return true;
  }

  // ---- main step (one 1/60 s tick) ---------------------------------------

  step() {
    if (this.mirror || this.phase === "over") return;

    if (this.phase === "pregame") {
      this.preGameTimer++;
      if (this.preGameTimer >= this.preGameTicks) {
        this.phase = "playing";
        this.log("trading_locked", "TRADING LOCKED — GAME STARTING!");
      }
      return;
    }

    if (this.phase === "meeting") {
      this.stepMeeting();
    } else if (this.phase === "eject") {
      this.ejectTimer++;
      if (this.ejectTimer >= EJECT_TICKS) {
        this.phase = "playing";
        this.ejected = null;
        this.checkWin();
      }
    } else {
      this.stepPlaying();
    }

    this.tick++;
    if (this.tick >= MAX_GAME_TICKS && (this.phase as Phase) !== "over") {
      this.finish("CREW", "Time limit reached — crew wins by default.");
    }
  }

  private stepMeeting() {
    this.meetingTimer++;
    if (this.meetingPhase === 0) {
      if (this.meetingTimer >= MEETING_ALERT_TICKS) {
        this.meetingPhase = 1;
        this.meetingTimer = 0;
        this.log("info", "Dialogue phase started...");
      }
    } else if (this.meetingPhase === 1) {
      for (const c of this.dialogueOrder) {
        if (!this.spoken.has(c) && this.ent(c).alive) {
          const act = this.agentAction(c);
          if (act.type === "SPEAK") {
            this.dialogueMessages.push({ colour: c, text: act.data });
            this.spoken.add(c);
            this.log("speak", `[${c}]: ${act.data}`, { agent: c, message: act.data });
            break; // one speaker per tick
          }
        }
      }
      const alive = this.aliveColours();
      if (alive.every((c) => this.spoken.has(c)) || this.meetingTimer >= MEETING_DIALOGUE_TICKS) {
        this.meetingPhase = 2;
        this.meetingTimer = 0;
        this.log("info", "Voting phase started...");
      }
    } else {
      for (const c of this.aliveColours()) {
        if (this.votes.has(c) || this.isHuman(c)) continue; // humans vote by clicking
        const act = this.agentAction(c);
        if (act.type === "VOTE") this.votes.set(c, act.data);
      }
      const alive = this.aliveColours();
      if (alive.every((c) => this.votes.has(c)) || this.meetingTimer >= MEETING_VOTE_TICKS) this.endMeeting();
    }
  }

  private humanAction(c: Colour): Action {
    const i = this.inputFor(c);
    if (i.frozen) return { type: "NONE" };
    // Inside a vent the imposter stays put: no walking, no killing.
    if (this.hidden.has(c)) return { type: "NONE" };
    if (i.kill && !this.killLatches.has(c) && this.role(c) === "IMPOSTER" && this.killCooldown <= 0) {
      this.killLatches.add(c);
      const e = this.ent(c);
      let best: Colour | null = null;
      let bestD = Infinity;
      for (const o of this.aliveColours()) {
        if (o === c) continue;
        const d = this.dist(e, this.ent(o));
        if (d <= KILL_RANGE && d < bestD) {
          best = o;
          bestD = d;
        }
      }
      if (best) return { type: "KILL", data: best };
    }
    if (!i.kill) this.killLatches.delete(c);
    // Original player movement: one axis at a time, left/right take priority.
    if (i.left) return { type: "MOVE", data: "LEFT" };
    if (i.right) return { type: "MOVE", data: "RIGHT" };
    if (i.up) return { type: "MOVE", data: "UP" };
    if (i.down) return { type: "MOVE", data: "DOWN" };
    return { type: "NONE" };
  }

  // ---- freeplay systems (game.py: sabotage / vents / emergency button) --------

  private near(c: Colour, p: [number, number], r: number) {
    const e = this.ent(c);
    return Math.hypot(e.x - p[0], e.y - p[1]) <= r;
  }

  /** Ctrl: imposter blacks out the lights; anyone standing at the breaker fixes them. */
  toggleLights(c: Colour): "sabotage" | "fixed" | "denied" | "none" {
    if (!this.freeplay || this.phase !== "playing" || !this.ent(c).alive) return "none";
    if (!this.night && !this.reactorCritical && this.role(c) === "IMPOSTER" && this.sabotageCd <= 0) {
      this.night = true;
      this.log("sabotage", "Lights sabotaged!");
      return "sabotage";
    }
    if (this.night && this.near(c, LIGHTS_FIX.pos, LIGHTS_FIX.radius)) {
      this.night = false;
      this.sabotageCd = SABOTAGE_COOLDOWN;
      this.log("fixed", `${c} fixed the lights.`);
      return "fixed";
    }
    return this.role(c) === "IMPOSTER" ? "denied" : "none";
  }

  /** Shift: imposter starts a 20 s reactor meltdown; anyone at the reactor panel stops it. */
  toggleReactor(c: Colour): "sabotage" | "fixed" | "denied" | "none" {
    if (!this.freeplay || this.phase !== "playing" || !this.ent(c).alive) return "none";
    if (!this.reactorCritical && !this.night && this.role(c) === "IMPOSTER" && this.sabotageCd <= 0) {
      this.reactorCritical = true;
      this.reactorTimer = REACTOR_TICKS;
      this.aiFixTimer = 0;
      this.aiReactorFix = this.rng() < 0.5; // the crew bots may or may not get there in time
      this.log("sabotage", "REACTOR MELTDOWN in 20 seconds!");
      return "sabotage";
    }
    if (this.reactorCritical && this.near(c, REACTOR_FIX.pos, REACTOR_FIX.radius)) {
      this.reactorCritical = false;
      this.sabotageCd = SABOTAGE_COOLDOWN;
      this.log("fixed", `${c} stabilised the reactor.`);
      return "fixed";
    }
    return this.role(c) === "IMPOSTER" ? "denied" : "none";
  }

  private onVent(c: Colour) {
    const e = this.ent(c);
    return this.map.vents.some((v) => overlap(e.x, e.y, v[0], v[1], v[2], v[3]));
  }

  /** SPACE on a vent (imposter): hide / unhide. */
  toggleVent(c: Colour): boolean {
    if (!this.freeplay || this.phase !== "playing" || this.role(c) !== "IMPOSTER" || !this.ent(c).alive) return false;
    if (this.ventCd > 0) return false;
    if (this.hidden.has(c)) {
      this.hidden.delete(c);
    } else if (this.onVent(c)) {
      this.hidden.add(c);
    } else return false;
    this.ventCd = 30;
    this.log("vent", `${c} ${this.hidden.has(c) ? "entered" : "left"} a vent`);
    return true;
  }

  /** ALT while hidden: jump to another vent. */
  ventTeleport(c: Colour): boolean {
    if (!this.hidden.has(c) || this.ventCd > 0) return false;
    const [x, y] = choice(this.rng, this.map.ventTeleports);
    const e = this.ent(c);
    e.x = x;
    e.y = y;
    // Some vent destinations sit inside furniture on the Tiled map; never leave the imposter
    // stuck in geometry where they cannot be seen but also cannot move.
    this.depenetrate(e);
    this.ventCd = 45;
    return true;
  }

  /** SPACE on the cafeteria emergency button. */
  pressEmergencyButton(c: Colour): "ok" | "cooldown" | "blocked" {
    const e = this.ent(c);
    const b = this.map.emergencyButton;
    if (!this.freeplay || this.phase !== "playing" || !e.alive || this.reactorCritical || this.hidden.has(c)) return "blocked";
    if (!overlap(e.x, e.y, b[0], b[1], b[2], b[3])) return "blocked";
    if (this.meetingCooldown > 0) return "cooldown";
    this.startMeeting(c);
    return "ok";
  }

  /** What SPACE would do right now for the human (used for the on-screen prompt). */
  humanPrompt(who: Colour | null = this.human): { kind: "emergency" | "vent" | "none"; label: string } {
    const c = who;
    if (!c || !this.ent(c).alive || this.phase !== "playing") return { kind: "none", label: "" };
    const e = this.ent(c);
    const b = this.map.emergencyButton;
    if (overlap(e.x, e.y, b[0], b[1], b[2], b[3])) return { kind: "emergency", label: "SPACE: Emergency meeting" };
    if (this.role(c) === "IMPOSTER" && (this.hidden.has(c) || this.onVent(c))) {
      return { kind: "vent", label: this.hidden.has(c) ? "SPACE: leave vent · ALT: next vent" : "SPACE: enter vent" };
    }
    return { kind: "none", label: "" };
  }

  taskCompleted(id: string) {
    // Imposters have fake tasks: doing one must not count towards the crew's task win.
    if (this.human && this.role(this.human) === "IMPOSTER") {
      this.log("task", `Fake task done: ${id} (imposter)`, { id, fake: true });
      return;
    }
    this.tasksDone++;
    this.log("task", `Task complete: ${id} (${this.tasksDone}/${NO_OF_MISSIONS})`, { id });
    if (this.phase === "playing") this.checkWin();
  }

  /** Called every playing tick when a human is in the match. */
  private stepFreeplay() {
    if (this.sabotageCd > 0 && !this.night && !this.reactorCritical) this.sabotageCd--;
    if (this.ventCd > 0) this.ventCd--;

    if (this.reactorCritical) {
      this.reactorTimer--;
      if (this.reactorTimer <= 0) {
        this.finish("IMPOSTER", "IMPOSTER WINS — the reactor melted down!");
        return;
      }
    }

    // AI imposters sabotage now and then (the human can't fix what they can't find)
    const aiImp = this.aliveColours().find((c) => this.role(c) === "IMPOSTER" && !this.isHuman(c));
    if (aiImp && this.sabotageCd <= 0 && !this.night && !this.reactorCritical && this.rng() < 1 / 2400) {
      if (this.rng() < 0.8) {
        this.night = true;
        this.log("sabotage", "Lights sabotaged!");
      } else {
        this.reactorCritical = true;
        this.reactorTimer = REACTOR_TICKS;
        this.aiReactorFix = true;
        this.log("sabotage", "REACTOR MELTDOWN in 20 seconds!");
      }
      this.aiFixTimer = 0;
    }
    // AI crew repairs lights eventually; they only rescue the reactor if the human can't
    if (this.night || this.reactorCritical) {
      this.aiFixTimer++;
      const humanCanFix = [...this.humans].some((h) => this.ent(h).alive && this.role(h) === "CREW");
      const aiCrew = this.aliveColours().some((c) => this.role(c) === "CREW" && !this.isHuman(c));
      if (this.night && aiCrew && this.aiFixTimer > 60 * 25) {
        this.night = false;
        this.sabotageCd = SABOTAGE_COOLDOWN;
        this.aiFixTimer = 0;
        this.log("fixed", "The lights are back on.");
      } else if (this.reactorCritical && aiCrew && this.aiReactorFix && this.aiFixTimer > 60 * (humanCanFix ? 16 : 10)) {
        this.reactorCritical = false;
        this.sabotageCd = SABOTAGE_COOLDOWN;
        this.aiFixTimer = 0;
        this.log("fixed", "The crew stabilised the reactor.");
      }
    }
  }

  private stepPlaying() {
    if (this.freeplay) this.stepFreeplay();
    if (this.phase !== "playing") return;
    if (this.killCooldown > 0) this.killCooldown--;
    if (this.meetingCooldown > 0) this.meetingCooldown--;
    this.ticksSinceMeeting++;

    for (const c of this.aliveColours()) {
      const act = this.isHuman(c) ? this.humanAction(c) : this.agents.get(c)!.getAction(this.observation(c));
      if (act.type === "MOVE") this.applyMove(c, act.data);
      else if (act.type === "KILL") {
        if (!this.tryKill(c, act.data)) this.applyMove(c, choice(this.rng, DIRECTIONS));
      } else {
        const e = this.ent(c);
        e.vx = e.vy = 0;
        e.moving = false;
      }
    }

    this.stepPhysics();
    this.checkBodyDetection();

    if (this.ticksSinceMeeting >= AUTO_MEETING_INTERVAL && this.phase === "playing" && this.meetingCooldown <= 0 && !this.reactorCritical) {
      const alive = this.aliveColours();
      if (alive.length) this.startMeeting(choice(this.rng, alive));
    }
    if (this.phase === "playing") this.checkWin();
  }

  // ---- online multiplayer: host snapshots / guest mirror ------------------------

  /** Serialisable state for guests (roles included; this is a trust-the-host casual mode). */
  snapshot(): Snapshot {
    return {
      tick: this.tick, phase: this.phase, winner: this.winner, imposter: this.imposter,
      colours: this.allColours,
      ents: this.allColours.map((c) => {
        const e = this.ent(c);
        return [c, Math.round(e.x), Math.round(e.y), e.alive ? 1 : 0, e.facing, e.frame.up, e.frame.down, e.frame.left, e.frame.right, e.moving ? 1 : 0] as SnapEnt;
      }),
      bodies: this.deadBodies,
      killCooldown: this.killCooldown, meetingCooldown: this.meetingCooldown, sabotageCd: this.sabotageCd,
      meetingPhase: this.meetingPhase, meetingTimer: this.meetingTimer, meetingTrigger: this.meetingTrigger,
      votes: [...this.votes.entries()], dialogue: this.dialogueMessages,
      ejectTimer: this.ejectTimer, ejected: this.ejected,
      night: this.night, reactorCritical: this.reactorCritical, reactorTimer: this.reactorTimer,
      hidden: [...this.hidden], tasksDone: this.tasksDone, preGameTimer: this.preGameTimer,
      log: this.fullLog.length,
    };
  }

  applySnapshot(s: Snapshot) {
    this.allColours = s.colours;
    this.imposter = s.imposter;
    for (const c of [...this.entities.keys()]) if (!s.colours.includes(c)) { this.entities.delete(c); this.agents.delete(c); }
    for (const row of s.ents) {
      const [c, x, y, alive, facing, fu, fd, fl, fr, moving] = row;
      let e = this.entities.get(c);
      if (!e) {
        e = { colour: c, x, y, vx: 0, vy: 0, alive: true, facing, frame: { up: 0, down: 0, left: 0, right: 0 }, moving: false };
        this.entities.set(c, e);
      }
      e.x = x; e.y = y; e.alive = !!alive; e.facing = facing; e.moving = !!moving;
      e.frame = { up: fu, down: fd, left: fl, right: fr };
      e.vx = moving ? 1 : 0; e.vy = 0;
      const role: Role = c === s.imposter ? "IMPOSTER" : "CREW";
      const ag = this.agents.get(c);
      if (!ag) this.agents.set(c, new SimpleAgent(c, role, this.rng));
      else ag.role = role;
    }
    this.tick = s.tick; this.phase = s.phase; this.winner = s.winner;
    this.deadBodies = s.bodies;
    this.killCooldown = s.killCooldown; this.meetingCooldown = s.meetingCooldown; this.sabotageCd = s.sabotageCd;
    this.meetingPhase = s.meetingPhase; this.meetingTimer = s.meetingTimer; this.meetingTrigger = s.meetingTrigger;
    this.votes = new Map(s.votes); this.dialogueMessages = s.dialogue;
    this.ejectTimer = s.ejectTimer; this.ejected = s.ejected;
    this.night = s.night; this.reactorCritical = s.reactorCritical; this.reactorTimer = s.reactorTimer;
    this.hidden = new Set(s.hidden); this.tasksDone = s.tasksDone; this.preGameTimer = s.preGameTimer;
  }

  /** Guest side: feed events the host logged (sounds, match log, replay). */
  ingestEvents(evs: SimEvent[]) {
    for (const ev of evs) {
      this.eventLog.push(ev);
      this.fullLog.push(ev);
      if (this.eventLog.length > 200) this.eventLog.shift();
      this.onEvent?.(ev);
    }
  }

  /** Index of the next fullLog entry guests have not seen yet. */
  eventsSince(n: number): SimEvent[] {
    return this.fullLog.slice(n);
  }
}
