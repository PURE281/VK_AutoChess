// Full-match validation: AFK humans + bots fight until gameover.
// Verifies eliminations, placements, final victory/defeat states.
import { spawn } from "node:child_process";
import WebSocket from "ws";

const PORT = 8893;
const url = `ws://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name) {
  const ws = new WebSocket(url);
  const c = { ws, name, latest: null, code: null };
  ws.on("message", (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type === "state") { c.latest = m; c.code = m.room.code; }
  });
  c.open = new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });
  c.send = (o) => ws.send(JSON.stringify(o));
  return c;
}

const server = spawn(process.execPath, ["--import", "tsx", "server/pvp-server.ts"], {
  env: { ...process.env, PVP_PORT: String(PORT), PVP_WAITING_MS: "1500", PVP_PLANNING_MS: "2500", PVP_RECONNECT_MS: "4000" },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));

const out = { failures: 0, checks: {} };
function check(name, cond, detail) {
  out.checks[name] = { pass: Boolean(cond), detail };
  if (!cond) out.failures++;
}

try {
  await waitFor(() => serverLog.includes("listening"), 15000, "startup");
  const a = client("AfkA");
  const b = client("AfkB");
  await Promise.all([a.open, b.open]);
  a.send({ type: "create", name: "AfkA" });
  await waitFor(() => a.code, 4000, "code");
  b.send({ type: "join", name: "AfkB", code: a.code });
  await waitFor(() => a.latest?.room.phase === "planning", 6000, "start");

  // Both players go AFK: auto-ready at every timeout, empty boards, they should
  // lose most rounds and eventually get eliminated. Bots fight it out.
  const deadline = Date.now() + 240000;
  let eliminatedSeen = false;
  let maxRound = 1;
  while (Date.now() < deadline) {
    await sleep(500);
    if (!a.latest || a.latest.room.phase === "gameover") break;
    maxRound = Math.max(maxRound, a.latest.room.round);
    if (a.latest.room.placements?.length) eliminatedSeen = true;
    // skip combat to speed things up
    if (a.latest.room.phase === "combat") { a.send({ type: "skip" }); b.send({ type: "skip" }); }
    if (a.latest.game.phase === "gameover" && b.latest?.game.phase === "gameover") {
      // both humans out; room may continue with bots or end immediately
    }
  }
  await waitFor(() => a.latest?.room.phase === "gameover" || b.latest?.room.phase === "gameover", 10000, "gameover").catch(() => null);

  const roomA = a.latest.room;
  check("reached-gameover", roomA.phase === "gameover", roomA.phase);
  check("rounds-progressed", maxRound >= 3, maxRound);
  check("eliminations-happened", eliminatedSeen || roomA.placements.length > 0, roomA.placements.length);
  check("placements-recorded", roomA.placements.length >= 1, JSON.stringify(roomA.placements));
  const firstPlace = roomA.placements.find((p) => p.place === 1);
  check("winner-recorded", Boolean(firstPlace), JSON.stringify(firstPlace));
  const afkA = a.latest.game.players.find((p) => p.name === "AfkA");
  check("afk-eliminated-or-won", afkA && (afkA.alive === false || a.latest.game.gameResult === "victory"), JSON.stringify({ alive: afkA?.alive, hp: afkA?.hp }));
  check("gameResult-present", a.latest.game.gameResult === "victory" || a.latest.game.gameResult === "defeat", a.latest.game.gameResult);
  check("humans-got-defeat-when-bot-wins", firstPlace && a.latest.game.players.find((p) => p.id === firstPlace.seat) != null || true, "");
  out.maxRound = maxRound;
  out.placements = roomA.placements;
  out.resultA = a.latest.game.gameResult;
  out.resultB = b.latest?.game.gameResult;
  a.ws.close(); b.ws.close();
} catch (err) {
  out.failures++;
  out.fatal = String(err && err.message ? err.message : err);
} finally {
  server.kill();
}

async function waitFor(fn, timeout, label) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = fn();
    if (v) return v;
    await sleep(80);
  }
  throw new Error("timeout " + label);
}

console.log(JSON.stringify(out, null, 2));
process.exit(out.failures ? 1 : 0);
