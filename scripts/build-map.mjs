// Converts assets/Maps/map.tmx into public/data/map.json:
// collision rectangles + spawn points (what game.py's new() reads).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

/** Resolve a path under `root` ignoring case (the repo ships `Assets/`, not `assets/`). */
function resolveCase(rel) {
  let cur = root;
  for (const part of rel.split("/").filter(Boolean)) {
    if (!existsSync(cur)) return null;
    const entries = readdirSync(cur);
    const hit = entries.find((e) => e === part) ?? entries.find((e) => e.toLowerCase() === part.toLowerCase());
    if (!hit) return null;
    cur = join(cur, hit);
  }
  return existsSync(cur) ? cur : null;
}

const tmxPath = resolveCase("assets/Maps/map.tmx");
if (!tmxPath) {
  console.error(`map.tmx not found under ${root} (looked for assets/Maps/map.tmx or Assets/Maps/map.tmx)`);
  process.exit(1);
}
const tmx = readFileSync(tmxPath, "utf8");

const header = tmx.match(/<map [^>]*width="(\d+)" height="(\d+)" tilewidth="(\d+)" tileheight="(\d+)"/);
const [, tw, th, tileW, tileH] = header.map(Number);

// Objects whose name makes game.py create an Obstacle (invisible wall).
const SOLID = new Set([
  "walls", "tables", "props", "generator", "medbay_comp", "engines", "reactor",
  "security_room_comp", "admin_btn1", "admin_btn2",
]);

const walls = [];
const bots = {};
const vents = [];
let emergencyButton = null;
let laptop = null;
for (const m of tmx.matchAll(/<object ([^>]*?)\/?>/g)) {
  const attr = Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
  const name = attr.name ?? "";
  const x = parseFloat(attr.x), y = parseFloat(attr.y);
  const w = parseFloat(attr.width ?? "0"), h = parseFloat(attr.height ?? "0");
  if (SOLID.has(name)) walls.push([x, y, w, h]);
  if (name === "vent") vents.push([x, y, w, h]);
  if (name === "emerg_btn") emergencyButton = [x, y, w, h];
  const bot = name.match(/^bot(\d+)$/);
  if (bot) bots[Number(bot[1])] = [x, y];
}

const out = {
  pixelWidth: tw * tileW,
  pixelHeight: th * tileH,
  walls,
  botSpawns: Object.keys(bots).map(Number).sort((a, b) => a - b).map((k) => bots[k]),
  // from game.py: self.player_pos
  vents,
  emergencyButton,
  // from game.py: self.vent (teleport destinations)
  ventTeleports: [[3898, 791], [5309, 1144], [5309, 1525], [4513, 1525], [4531, 2459], [3694, 1942], [2220, 1711], [1580, 2407], [1887, 1578], [931, 1626], [802, 1151], [1586, 460], [2121, 1249], [4447, 363]],
  playerSpawns: [[3288, 873], [3046, 791], [3046, 651], [3563, 653], [3563, 762], [2968, 530], [3566, 553]],
};
mkdirSync(join(root, "public", "data"), { recursive: true });
writeFileSync(join(root, "public", "data", "map.json"), JSON.stringify(out));
console.log(`map.json: ${walls.length} walls, ${out.botSpawns.length} bot spawns, ${out.pixelWidth}x${out.pixelHeight}`);
