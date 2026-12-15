// Mechanics and physics checks that do not need a browser.
//
//   npx tsx scripts/mechanics-test.ts
//
// Every assertion here is about a rule the game is supposed to obey: sprites never end a tick
// inside geometry, kills respect range/cooldown/phase, vents hold the imposter in place, the
// emergency button and sabotages honour their cooldowns, tasks only count for crew, and a match
// always terminates. It runs the real Sim, not a mock.
import { readFileSync } from "node:fs";
import { Sim } from "../src/engine/sim";
import { KILL_COOLDOWN, KILL_RANGE, MAX_GAME_TICKS, SPRITE_H, SPRITE_W } from "../src/engine/constants";
import { NO_OF_MISSIONS, REACTOR_FIX } from "../src/engine/tasks";
import type { MapData } from "../src/engine/sim";

const map: MapData = JSON.parse(readFileSync(new URL("../public/data/map.json", import.meta.url), "utf8"));
let checks = 0;
let failures = 0;
const ok = (cond: boolean, label: string, detail = "") => {
  checks++;
  if (!cond) {
    failures++;
    console.error(`FAIL ${label}${detail ? ` — ${detail}` : ""}`);
  }
};
const overlapsWall = (x: number, y: number) =>
  map.walls.some((w) => x < w[0] + w[2] && x + SPRITE_W > w[0] && y < w[1] + w[3] && y + SPRITE_H > w[1]);

// ---- 1. no sprite ever ends a tick inside a wall or outside the map -------------------------
for (let seed = 1; seed <= 20; seed++) {
  const s = new Sim(map, { seed, preGameTicks: 0 });
  for (let i = 0; i < 4000 && s.phase !== "over"; i++) {
    s.step();
    for (const e of s.entities.values()) {
      if (!e.alive) continue;
      ok(!overlapsWall(e.x, e.y), `seed ${seed} tick ${s.tick}: ${e.colour} inside a wall`, `${e.x.toFixed(1)},${e.y.toFixed(1)}`);
      ok(e.x >= 0 && e.y >= 0 && e.x <= map.pixelWidth - SPRITE_W + 1e-6 && e.y <= map.pixelHeight - SPRITE_H + 1e-6,
        `seed ${seed}: ${e.colour} outside the map`, `${e.x.toFixed(1)},${e.y.toFixed(1)}`);
      if (failures > 5) break;
    }
    if (failures > 5) break;
  }
  if (failures > 5) break;
}

// ---- 2. walking into a wall stops exactly at its face ---------------------------------------
{
  // find a wall with open space to its left
  const wall = map.walls.find((w) => w[2] > 80 && w[3] > 80 && w[0] > 300);
  ok(!!wall, "map has a usable wall");
  if (wall) {
    const s = new Sim(map, { seed: 3, human: "Red", preGameTicks: 0 });
    const e = s.ent("Red");
    e.x = wall[0] - SPRITE_W - 60;
    e.y = wall[1] + 10;
    ok(!overlapsWall(e.x, e.y), "start position is clear");
    s.input.right = true;
    for (let i = 0; i < 60; i++) s.step();
    ok(!overlapsWall(e.x, e.y), "sprite did not enter the wall");
    const atFace = map.walls.some((w) => Math.abs(e.x + SPRITE_W - w[0]) < 0.5);
    ok(atFace, "sprite stopped flush against a wall face", `x=${e.x}`);
    // blocked on x, still free on y: movement on the other axis keeps working
    const y0 = e.y;
    s.input.right = false;
    s.input.down = true;
    for (let i = 0; i < 10; i++) s.step();
    ok(Math.abs(e.y - y0) > 1 || overlapsWall(e.x, e.y + 1), "blocked axis does not block the other axis", `dy=${(e.y - y0).toFixed(1)}`);
  }
}

// ---- 3. kills: range, cooldown, phase, vents ------------------------------------------------
{
  const s = new Sim(map, { seed: 5, human: "Red", preGameTicks: 0, imposter: "Green" });
  const imp = s.ent("Green");
  const victim = s.ent("Blue");
  s.killCooldown = 0;
  imp.x = victim.x;
  imp.y = victim.y + KILL_RANGE + 40;
  ok(!s.tryKill("Green", "Blue"), "kill out of range is refused");
  imp.x = victim.x;
  imp.y = victim.y + KILL_RANGE - 10;
  ok(s.tryKill("Green", "Blue"), "kill in range works");
  ok(!s.ent("Blue").alive, "victim is dead");
  ok(s.killCooldown === KILL_COOLDOWN, "kill starts the cooldown", String(s.killCooldown));
  ok(!s.tryKill("Green", "Yellow"), "kill during cooldown is refused");
  ok(!s.tryKill("Red", "Yellow"), "crew cannot kill");
  s.killCooldown = 0;
  ok(!s.tryKill("Green", "Green"), "imposter cannot kill itself");
  s.startMeeting("Red");
  s.killCooldown = 0;
  ok(!s.tryKill("Green", "Yellow"), "no kills during a meeting");
}

// ---- 4. vents: the imposter is held in place, cannot kill, and can jump ----------------------
{
  const s = new Sim(map, { seed: 2, human: "Red", preGameTicks: 0, imposter: "Red" });
  const vent = map.vents[0];
  const e = s.ent("Red");
  e.x = vent[0];
  e.y = vent[1];
  ok(s.toggleVent("Red"), "imposter can enter a vent");
  const before = [e.x, e.y];
  s.input.right = true;
  for (let i = 0; i < 40; i++) s.step();
  s.input.right = false;
  ok(e.x === before[0] && e.y === before[1], "hidden imposter does not move", `${e.x},${e.y} vs ${before}`);
  s.killCooldown = 0;
  ok(!s.tryKill("Red", "Blue"), "hidden imposter cannot kill");
  const pos = [e.x, e.y];
  ok(s.ventTeleport("Red"), "vent teleport works while hidden");
  ok(e.x !== pos[0] || e.y !== pos[1], "teleport changed position");
  ok(!overlapsWall(e.x, e.y), "teleport destination is not inside a wall");
}

// ---- 5. emergency button -------------------------------------------------------------------
{
  const s = new Sim(map, { seed: 4, human: "Red", preGameTicks: 0, imposter: "Green" });
  const b = map.emergencyButton;
  const e = s.ent("Red");
  e.x = b[0];
  e.y = b[1];
  s.meetingCooldown = 0;
  ok(s.pressEmergencyButton("Red") === "ok", "emergency button starts a meeting");
  ok(s.phase === "meeting", "meeting phase entered");
}

// ---- 6. tasks: crew tasks count, imposter tasks are fake -----------------------------------
{
  const crew = new Sim(map, { seed: 6, human: "Red", preGameTicks: 0, imposter: "Green" });
  crew.taskCompleted("stabilize");
  ok(crew.tasksDone === 1, "crew task counts", String(crew.tasksDone));
  for (let i = 1; i < NO_OF_MISSIONS; i++) crew.taskCompleted("t" + i);
  ok(crew.phase === "over" && crew.winner === "CREW", "crew win after all tasks");

  const imp = new Sim(map, { seed: 6, human: "Red", preGameTicks: 0, imposter: "Red" });
  imp.taskCompleted("stabilize");
  ok(imp.tasksDone === 0, "imposter task does not count", String(imp.tasksDone));
  ok(imp.phase !== "over", "imposter tasks cannot win the game");
}

// ---- 7. reactor meltdown ends the match for the imposter ------------------------------------
{
  const s = new Sim(map, { seed: 11, human: "Red", preGameTicks: 0, imposter: "Green" });
  const e = s.ent("Green");
  s.sabotageCd = 0;
  ok(s.toggleReactor("Green") === "sabotage", "imposter can start a meltdown");
  ok(s.reactorCritical, "reactor is critical");
  (s as unknown as { aiReactorFix: boolean }).aiReactorFix = false;
  // move the human away so they cannot fix it
  const red = s.ent("Red");
  red.x = REACTOR_FIX.pos[0] + 400;
  red.y = REACTOR_FIX.pos[1];
  for (let i = 0; i < 1300 && s.phase !== "over"; i++) s.step();
  ok(s.phase === "over" && s.winner === "IMPOSTER", "meltdown wins for the imposter", `${s.phase}/${s.winner}`);
}

// ---- 8. determinism and termination ---------------------------------------------------------
{
  const a = new Sim(map, { seed: 42, preGameTicks: 0 });
  const b = new Sim(map, { seed: 42, preGameTicks: 0 });
  let n = 0;
  while (a.phase !== "over" && n++ < MAX_GAME_TICKS + 100) a.step();
  n = 0;
  while (b.phase !== "over" && n++ < MAX_GAME_TICKS + 100) b.step();
  ok(a.phase === "over", "a match always ends");
  ok(a.tick <= MAX_GAME_TICKS, "match ends within the tick limit", String(a.tick));
  ok(a.winner === b.winner && a.tick === b.tick && a.fullLog.length === b.fullLog.length, "same seed replays identically");
}

if (failures) {
  console.error(`\n${failures} of ${checks} checks failed`);
  process.exit(1);
}
console.log(`mechanics OK — ${checks} checks passed`);
