// Copies the subset of assets the web game needs into public/assets.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const dst = join(root, "public", "assets");

/**
 * Resolve `rel` under `base` segment by segment, ignoring case.
 * The repo ships `Assets/`, `Assets/Fonts/` and `Assets/Images/menu/`, but the paths the
 * web app loads are lowercase; on a case-sensitive filesystem (Linux, CI, Docker) an exact
 * match fails, so every lookup goes through here.
 */
function resolveCase(base, rel) {
  let cur = base;
  for (const part of rel.split("/").filter(Boolean)) {
    if (!existsSync(cur)) return null;
    const entries = readdirSync(cur);
    const hit = entries.find((e) => e === part) ?? entries.find((e) => e.toLowerCase() === part.toLowerCase());
    if (!hit) return null;
    cur = join(cur, hit);
  }
  return existsSync(cur) ? cur : null;
}

const src = resolveCase(root, "assets");
if (!src) {
  console.error(`assets folder not found under ${root} (looked for assets/ or Assets/)`);
  process.exit(1);
}
rmSync(dst, { recursive: true, force: true });
mkdirSync(dst, { recursive: true });

const copy = (rel) => {
  const from = resolveCase(src, rel);
  if (!from) {
    console.warn(`  missing: ${rel}`);
    return;
  }
  mkdirSync(dirname(join(dst, rel)), { recursive: true });
  cpSync(from, join(dst, rel), { recursive: true });
};

[
  "Images/Player",
  "Maps/map2.png",
  "Maps/mini_map.PNG",
  "Images/Alerts",
  "Images/Tasks",
  "Images/Environment",
  "Images/UI",
  "Images/Meeting",
  "Maps/mini_map3.png",
  "Sounds/Electric Shock",
  "Sounds/Clear Asteroids",
  "Sounds/General",
  "Sounds/Kill",
  "Sounds/UI",
  "Sounds/Footsteps",
  "Images/Menu/title.png",
  "fonts/Rubik-ExtraBold.ttf",
  "Sounds/Ambience/AMB_Main.wav",
].forEach(copy);
// LLM-agent personality prompts (used by /api/agent)
mkdirSync(join(root, "data"), { recursive: true });
cpSync(join(root, "docs", "agent_personalities"), join(root, "data", "agent_personalities"), { recursive: true });
console.log("assets synced -> public/assets");
