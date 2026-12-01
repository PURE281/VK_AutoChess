// 8-player room flow test: waiting countdown + bot fill, multi-human pairing,
// standings roster, disconnect pause/reconnect, kick on reconnect timeout.
// Self-contained: spawns an isolated server with short timers on port 8892.
import { spawn } from "node:child_process";
import WebSocket from "ws";

const PORT = 8892;
const url = `ws://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { checks: {}, notes: [] };
let failures = 0;
function check(name, cond, detail) {
  results.checks[name] = { pass: Boolean(cond), detail };
  if (!cond) failures++;
}

function client(name) {
  const ws = new WebSocket(url);
  const c = { ws, name, latest: null, code: null, error: null };
  ws.on("message", (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type === "state") { c.latest = m; c.code = m.room.code; }
    if (m.type === "error") c.error = m.message;
  });
  c.open = new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });
  c.send = (o) => ws.send(JSON.stringify(o));
  return c;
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

function me(c) { return c.latest.game.players[0]; }

function deployOne(c) {
  const p = me(c);
  const benchIndex = p.bench.findIndex(Boolean);
  const occupied = new Set(Object.keys(p.board));
  if (benchIndex >= 0) {
    for (let y = 0; y < 4; y++) for (let x = 0; x < 7; x++) {
      if (!occupied.has(`${x},${y}`)) {
        c.send({ type: "action", action: { type: "MOVE_UNIT", from: { type: "bench", index: benchIndex }, to: { type: "board", x, y } } });
        return;
      }
    }
  }
}

function buyOne(c) {
  const p = me(c);
  const idx = p.shop.findIndex((slot) => slot.championId);
  if (idx >= 0) c.send({ type: "action", action: { type: "BUY_UNIT", slot: idx } });
}

async function buyDeployReady(c) {
  buyOne(c);
  await sleep(260);
  deployOne(c);
  await sleep(180);
  c.send({ type: "ready" });
}

async function settlePending(c) {
  const g = c.latest.game;
  if (g.phase === "item" && g.pendingItem) c.send({ type: "action", action: { type: "CHOOSE_ITEM", id: g.pendingItem.choices[0] } });
  if (g.phase === "augment" && g.pendingAugment) c.send({ type: "action", action: { type: "CHOOSE_AUGMENT", id: g.pendingAugment.choices[0] } });
}

const server = spawn(process.execPath, ["--import", "tsx", "server/pvp-server.ts"], {
  env: {
    ...process.env,
    PVP_PORT: String(PORT),
    PVP_WAITING_MS: "3500",
    PVP_PLANNING_MS: "6000",
    PVP_RECONNECT_MS: "4000",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));

try {
  // wait for the server to accept connections
  await waitFor(() => serverLog.includes("listening"), 15000, "server startup");

  // ---- Test 1: solo room fills with bots after waiting deadline ----
  const solo = client("Solo");
  await solo.open;
  solo.send({ type: "create", name: "Solo" });
  await waitFor(() => solo.code, 4000, "solo code");
  check("waiting-phase", solo.latest.room.phase === "waiting", solo.latest.room.phase);
  check("waiting-deadline-present", typeof solo.latest.room.waitingDeadline === "number", solo.latest.room.waitingDeadline);
  check("max-seats-8", solo.latest.room.maxSeats === 8, solo.latest.room.maxSeats);

  await waitFor(() => solo.latest?.room.phase === "planning", 8000, "bot fill start");
  const soloPlayers = solo.latest.room.players.filter(Boolean);
  check("bot-fill-8-seats", soloPlayers.length === 8, soloPlayers.length);
  check("bots-flagged", soloPlayers.filter((p) => p.bot).length === 7, soloPlayers.filter((p) => p.bot).length);
  check("standings-8-entries", solo.latest.game.players.length === 8, solo.latest.game.players.length);
  const names = new Set(solo.latest.game.players.map((p) => p.name));
  check("standings-names-unique", names.size === 8, [...names].join(","));
  solo.ws.close();
  await sleep(300);

  // ---- Test 2: three humans + bots, pairing and combat ----
  const a = client("Alpha");
  const b = client("Beta");
  const c = client("Cindy");
  await Promise.all([a.open, b.open, c.open]);
  a.send({ type: "create", name: "Alpha" });
  await waitFor(() => a.code, 4000, "code");
  const code = a.code;
  b.send({ type: "join", name: "Beta", code });
  c.send({ type: "join", name: "Cindy", code });
  await waitFor(() => c.latest?.room.players.filter(Boolean).length === 3, 4000, "three joined");

  // join rejection after start
  await waitFor(() => a.latest?.room.phase === "planning", 8000, "match start");
  const late = client("Latecomer");
  await late.open;
  late.send({ type: "join", name: "Latecomer", code });
  await waitFor(() => late.error != null, 4000, "late join rejection");
  check("late-join-rejected", /已开始/.test(late.error), late.error);
  late.ws.close();

  const rosterA = a.latest.game.players;
  check("multi-standings-8", rosterA.length === 8, rosterA.length);
  check("humans-3-bots-5", a.latest.room.players.filter(Boolean).filter((p) => p.bot).length === 5, a.latest.room.players.filter(Boolean).filter((p) => p.bot).length);
  // own entry first with full shop; other humans visible by name
  check("self-first", rosterA[0].name === "Alpha", rosterA[0].name);
  check("others-visible", rosterA.some((p) => p.name === "Beta") && rosterA.some((p) => p.name === "Cindy"), rosterA.map((p) => p.name).join(","));
  // opponent shop hidden
  const beta = rosterA.find((p) => p.name === "Beta");
  check("opponent-shop-hidden", beta && beta.shop.length === 0, beta ? beta.shop.length : "missing");
  check("opponent-id-is-seat", rosterA.every((p) => typeof p.id === "number"), "");

  // play two rounds
  let combatSeen = null;
  for (let round = 1; round <= 2; round++) {
    await waitFor(() => me(a).hp > 0 || a.latest.game.phase === "gameover", 2000, "alive").catch(() => null);
    await waitFor(() => a.latest.game.phase === "planning" && b.latest.game.phase === "planning" && c.latest.game.phase === "planning", 9000, "planning r" + round);
    await buyDeployReady(a);
    await buyDeployReady(b);
    await buyDeployReady(c);
    await waitFor(() => a.latest.room.phase === "combat", 6000, "combat r" + round);
    if (!combatSeen) {
      combatSeen = {
        opponentA: a.latest.game.combat.opponentName,
        opponentB: b.latest.game.combat.opponentName,
        frames: a.latest.game.combat.result.frames.length,
      };
      check("combat-has-opponent", Boolean(combatSeen.opponentA), combatSeen.opponentA);
      check("combat-frames", combatSeen.frames > 10, combatSeen.frames);
      // opponentId must resolve to a player entry
      const oid = a.latest.game.combat.opponentId;
      check("opponent-id-resolves", oid === -1 || a.latest.game.players.some((p) => p.id === oid), oid);
    }
    a.send({ type: "skip" }); b.send({ type: "skip" }); c.send({ type: "skip" });
    await waitFor(() => a.latest.room.phase !== "combat", 8000, "resolve r" + round);
    await sleep(300);
    await settlePending(a); await settlePending(b); await settlePending(c);
    await sleep(350);
    await settlePending(a); await settlePending(b); await settlePending(c);
    if (a.latest.game.phase === "gameover") break;
  }
  check("round-progressed", a.latest.game.round >= 2, a.latest.game.round);

  // ---- Test 3: disconnect pauses planning, reconnect resumes ----
  await waitFor(() => a.latest.game.phase === "planning", 9000, "planning for pause test").catch(() => null);
  if (a.latest.game.phase === "planning" && !a.latest.game.combat) {
    const deadlineBefore = a.latest.room.planningDeadline;
    c.ws.close();
    await waitFor(() => a.latest.room.paused === true, 5000, "paused flag");
    check("pause-on-disconnect", a.latest.room.paused === true, a.latest.room.paused);
    check("disconnect-visible", a.latest.room.players.some((p) => p && p.name === "Cindy" && p.connected === false), "");
    await sleep(2300);
    const deadlineAfter = a.latest.room.planningDeadline;
    check("deadline-frozen", deadlineAfter > deadlineBefore + 1500, `${deadlineBefore} -> ${deadlineAfter}`);

    // reconnect within window
    const c2 = client("Cindy");
    await c2.open;
    c2.send({ type: "join", name: "Cindy", code });
    await waitFor(() => c2.latest?.room.players.some((p) => p && p.name === "Cindy" && p.connected === true), 5000, "reconnect");
    await sleep(400);
    check("reconnect-resumes", a.latest.room.paused === false, a.latest.room.paused);
    check("reconnect-same-seat", c2.latest.room.you === 2, c2.latest.room.you);

    // ---- Test 4: disconnect timeout kicks the player ----
    c2.ws.close();
    await waitFor(() => a.latest.room.paused === true, 5000, "paused again");
    await waitFor(() => a.latest.room.players.some((p) => p && p.name === "Cindy" && p.kicked === true), 9000, "kick after timeout");
    check("kick-after-timeout", true, "");
    check("kicked-eliminated", a.latest.game.players.find((p) => p.name === "Cindy")?.alive === false, "");
    // kicked player cannot reconnect
    const c3 = client("Cindy");
    await c3.open;
    c3.send({ type: "join", name: "Cindy", code });
    await waitFor(() => c3.error != null, 4000, "kicked rejoin rejection");
    check("kicked-cannot-rejoin", /已开始/.test(c3.error), c3.error);
    c3.ws.close();
    // game continues for the rest
    await sleep(500);
    check("game-continues-after-kick", a.latest.game.phase !== "gameover" || a.latest.game.gameResult != null, a.latest.game.phase);
  } else {
    check("pause-on-disconnect", false, "could not reach a clean planning phase for the pause test");
  }

  a.ws.close(); b.ws.close();
  await sleep(200);
} catch (err) {
  failures++;
  results.fatal = String(err && err.message ? err.message : err);
} finally {
  server.kill();
}

results.failures = failures;
console.log(JSON.stringify(results, null, 2));
process.exit(failures ? 1 : 0);
