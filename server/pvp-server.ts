import { readFileSync } from "node:fs";
import { WebSocketServer, WebSocket } from "ws";
import type { Champion, CombatResult, GameState, PlayerState, RosterDataset } from "../src/types";
import type { DataStore } from "../src/data";
import { createGameReducer, createInitialState, type GameAction } from "../src/game/engine";
import { simulateCombat, type CombatEntry, type CombatTeamInput } from "../src/game/combat";
import { XP_TO_NEXT } from "../src/game/definitions";
import { boardCount, createPool, deployLimit, rollShop } from "../src/game/roster";
import { combatTraitLevels } from "../src/game/synergies";
import { mulberry32, shuffle, pickOne } from "../src/game/random";
import { chooseBalancedAugments, chooseBalancedItems, hpComebackGoldBonus, lossStreakGoldBonus, winStreakGoldBonus } from "../src/game/balance";
import { championsForPoolGroups, normalizePoolGroups } from "../src/game/poolGroups";
import { createBots, runBotTurn } from "../src/game/bots";

const PORT = Number(process.env.PVP_PORT ?? 8787);

const dataset = JSON.parse(readFileSync(new URL("../public/data/roster.json", import.meta.url), "utf8")) as RosterDataset;
const champions = new Map<number, Champion>();
for (const champion of dataset.characters) champions.set(champion.id, champion);
const store: DataStore = {
  dataset,
  champions,
  season1: dataset.seasons.season1.map((id) => champions.get(id)).filter((c): c is Champion => Boolean(c)),
  costumes: { version: 1, groups: {}, byUnit: {} },
  customSkins: { version: 1, skins: {} },
};
const reducer = createGameReducer(store);

interface HumanSeat {
  kind: "human";
  ws: WebSocket;
  seat: number;
  name: string;
  state: GameState;
  ready: boolean;
  skip: boolean;
  connected: boolean;
  disconnectedAt?: number;
  kicked: boolean;
}

interface BotSeat {
  kind: "bot";
  seat: number;
  name: string;
  player: PlayerState;
}

type Seat = HumanSeat | BotSeat | null;

interface Pairing {
  a: number;
  b: number | null; // null = ghost fight
  ghostOf?: number;
  result: CombatResult;
}

interface Room {
  code: string;
  seats: Seat[];
  round: number;
  phase: "waiting" | "planning" | "combat" | "gameover";
  seed: number;
  pool: Record<number, number>;
  poolGroups: string[];
  poolSize: number;
  resolving: boolean;
  planningDeadline?: number;
  waitingDeadline?: number;
  pairings: Pairing[];
  placements: Array<{ seat: number; place: number; name: string }>;
}

// Seat count is configurable mainly so the legacy 1v1 verification suite can run
// with PVP_MAX_SEATS=2 (two seats fill instantly and the match starts at once).
const MAX_SEATS = Math.max(2, Number(process.env.PVP_MAX_SEATS ?? 8));
const rooms = new Map<string, Room>();
const PLANNING_TIME_MS = Number(process.env.PVP_PLANNING_MS ?? 60_000);
const WAITING_TIME_MS = Number(process.env.PVP_WAITING_MS ?? 90_000);
const RECONNECT_TIME_MS = Number(process.env.PVP_RECONNECT_MS ?? 60_000);

function send(ws: WebSocket, message: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function roomCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (;;) {
    let code = "";
    for (let i = 0; i < 5; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
    if (!rooms.has(code)) return code;
  }
}

function seatPlayer(seat: Exclude<Seat, null>): PlayerState {
  return seat.kind === "human" ? seat.state.players[0] : seat.player;
}

function seatAlive(seat: Seat): boolean {
  return Boolean(seat) && seatPlayer(seat!).alive;
}

function humansIn(room: Room): HumanSeat[] {
  return room.seats.filter((s): s is HumanSeat => Boolean(s && s.kind === "human"));
}

function publicSeat(seat: Seat, index: number) {
  if (!seat) return null;
  const me = seatPlayer(seat);
  return {
    name: seat.name,
    seat: index,
    hp: me.hp,
    level: me.level,
    gold: me.gold,
    board: boardCount(me),
    deployLimit: deployLimit(me),
    ready: seat.kind === "bot" ? true : seat.ready,
    connected: seat.kind === "bot" ? true : seat.connected,
    bot: seat.kind === "bot",
    alive: me.alive,
    kicked: seat.kind === "human" ? seat.kicked : false,
    winStreak: me.winStreak,
    lossStreak: me.lossStreak,
    phase: seat.kind === "human" ? seat.state.phase : "planning",
  };
}

function lightCopy(player: PlayerState, seatIndex: number): PlayerState {
  const copy = structuredClone(player);
  copy.id = seatIndex;
  // Clients render the isHuman entry as "你" — only the viewer's own copy may keep it.
  copy.isHuman = false;
  copy.shop = [];
  copy.bench = copy.bench.map(() => null);
  copy.itemInventory = [];
  return copy;
}

/// Builds the client-facing players array: own entry first (full detail),
/// then every other occupied seat in seat order with hidden shop/bench/inventory.
/// All entries carry id = seat index so combat.opponentId lookups stay consistent.
/// The authoritative self entry already has id = seat (assigned at creation), so
/// it can be shared by reference — serialization never mutates.
function clientPlayersArray(room: Room, viewer: HumanSeat): PlayerState[] {
  const out: PlayerState[] = [viewer.state.players[0]];
  for (let i = 0; i < room.seats.length; i++) {
    const seat = room.seats[i];
    if (!seat || i === viewer.seat) continue;
    out.push(lightCopy(seatPlayer(seat), i));
  }
  return out;
}

function disconnectedAlive(room: Room): HumanSeat[] {
  return humansIn(room).filter((h) => !h.connected && !h.kicked && seatPlayer(h).alive && room.phase !== "waiting");
}

function roomPaused(room: Room): boolean {
  return disconnectedAlive(room).length > 0;
}

function broadcast(room: Room): void {
  const disconnected = disconnectedAlive(room);
  const reconnectDeadline = disconnected.length
    ? Math.min(...disconnected.map((h) => (h.disconnectedAt ?? Date.now()) + RECONNECT_TIME_MS))
    : undefined;
  for (const player of humansIn(room)) {
    if (!player.connected) continue;
    const clientState = { ...player.state, players: clientPlayersArray(room, player) };
    send(player.ws, {
      type: "state",
      room: {
        code: room.code,
        round: room.round,
        phase: room.phase,
        you: player.seat,
        maxSeats: MAX_SEATS,
        players: room.seats.map((s, i) => publicSeat(s, i)),
        poolGroups: room.poolGroups,
        poolSize: room.poolSize,
        planningDeadline: room.phase === "planning" ? room.planningDeadline : undefined,
        waitingDeadline: room.phase === "waiting" ? room.waitingDeadline : undefined,
        paused: roomPaused(room),
        reconnectDeadline,
        placements: room.placements,
        serverNow: Date.now(),
      },
      game: clientState,
    });
  }
}

function entriesFromPlayer(player: PlayerState, side: "player" | "enemy"): CombatEntry[] {
  const entries: CombatEntry[] = [];
  for (const [key, unit] of Object.entries(player.board)) {
    const [x, localY] = key.split(",").map(Number);
    const champion = champions.get(unit.championId);
    if (!champion) continue;
    entries.push({ unit, champion, x, y: side === "player" ? 4 + localY : 3 - localY });
  }
  return entries;
}

function inputFromPlayer(player: PlayerState, side: "player" | "enemy", powerBonus = 1): CombatTeamInput {
  return {
    entries: entriesFromPlayer(player, side),
    traits: combatTraitLevels(player, champions),
    augments: player.augments,
    powerBonus,
    lowHp: player.hp <= 35,
  };
}

function mirrorCombat(result: CombatResult): CombatResult {
  const flipY = (y?: number) => y == null ? y : 7 - y;
  const mirror: CombatResult = structuredClone(result);
  mirror.winner = result.winner === "player" ? "enemy" : result.winner === "enemy" ? "player" : "draw";
  mirror.survivingPlayer = result.survivingEnemy;
  mirror.survivingEnemy = result.survivingPlayer;
  mirror.playerUnitsLeft = result.enemyUnitsLeft;
  mirror.enemyUnitsLeft = result.playerUnitsLeft;
  for (const frame of mirror.frames) for (const unit of frame.units) unit.y = 7 - unit.y;
  for (const event of mirror.events) {
    event.y = flipY(event.y);
    event.y2 = flipY(event.y2);
  }
  for (const label of Object.values(mirror.unitLabels)) label.side = label.side === "player" ? "enemy" : "player";
  return mirror;
}

function playerDamageFor(round: number, unitsLeft: number, survivingPct: number): number {
  return Math.max(1, Math.round(2 + round * 0.48 + unitsLeft * 1.35 + survivingPct * 2.2));
}

function levelUp(player: PlayerState, amount: number): string[] {
  const messages: string[] = [];
  player.xp += amount;
  while (player.level < 9) {
    const need = XP_TO_NEXT[player.level] ?? 999;
    if (player.xp < need) break;
    player.xp -= need;
    player.level += 1;
    messages.push(`等级提升到 ${player.level}`);
  }
  return messages;
}

function pushLog(state: GameState, message: string): void {
  state.log.unshift(message);
  state.log = state.log.slice(0, 90);
}

function pushLogAll(room: Room, message: string): void {
  for (const human of humansIn(room)) pushLog(human.state, message);
}

function syncPoolToHumans(room: Room): void {
  for (const human of humansIn(room)) human.state.pool = structuredClone(room.pool);
}

function makePairs(room: Room, rng: () => number): Array<{ a: number; b: number | null; ghostOf?: number }> {
  const alive: number[] = [];
  for (let i = 0; i < room.seats.length; i++) if (seatAlive(room.seats[i])) alive.push(i);
  // Greedy shuffle pairing, retrying to avoid immediate rematches where possible.
  let best: number[] = alive.slice();
  for (let attempt = 0; attempt < 12; attempt++) {
    const order = shuffle(rng, alive);
    let conflicts = 0;
    for (let i = 0; i + 1 < order.length; i += 2) {
      const pa = seatPlayer(room.seats[order[i]]!);
      if (pa.lastOpponentId === order[i + 1]) conflicts++;
    }
    best = order;
    if (conflicts === 0) break;
  }
  const pairs: Array<{ a: number; b: number | null; ghostOf?: number }> = [];
  for (let i = 0; i + 1 < best.length; i += 2) pairs.push({ a: best[i], b: best[i + 1] });
  if (best.length % 2 === 1) {
    const odd = best[best.length - 1];
    const ghosts = alive.filter((i) => i !== odd);
    pairs.push({ a: odd, b: null, ghostOf: ghosts.length ? pickOne(rng, ghosts) : undefined });
  }
  return pairs;
}

function runBotTurns(room: Room): void {
  const roster = championsForPoolGroups(dataset, room.poolGroups);
  const rng = mulberry32(room.seed + room.round * 54767);
  for (const seat of room.seats) {
    if (!seat || seat.kind !== "bot") continue;
    if (!seat.player.alive) continue;
    runBotTurn(seat.player, room.pool, roster, champions, rng, room.round);
  }
  syncPoolToHumans(room);
}

function beginCombatIfReady(room: Room): void {
  if (room.phase !== "planning" || room.resolving) return;
  const aliveHumans = humansIn(room).filter((h) => seatPlayer(h).alive);
  if (!aliveHumans.length) return;
  // Disconnected players block combat start: the global pause gives them the
  // reconnect window instead of silently fighting with a stale board.
  for (const human of aliveHumans) {
    if (!human.connected) return;
    if (!human.ready) return;
    if (human.state.phase !== "planning") return;
  }
  const timedOut = Boolean(room.planningDeadline && Date.now() >= room.planningDeadline);
  if (!timedOut) {
    for (const human of aliveHumans) {
      if (!boardCount(seatPlayer(human))) return;
    }
  }

  room.phase = "combat";
  room.planningDeadline = undefined;
  room.resolving = true;
  const seed = room.seed + room.round * 131071;
  const rng = mulberry32(seed);
  const pairs = makePairs(room, rng);
  const startedAt = Date.now();
  room.pairings = [];
  let maxDuration = 0;

  for (const pair of pairs) {
    const seatA = room.seats[pair.a]!;
    const playerA = seatPlayer(seatA);
    let enemyInput: CombatTeamInput;
    let enemyName = "幻影镜像";
    if (pair.b != null) {
      const seatB = room.seats[pair.b]!;
      const playerB = seatPlayer(seatB);
      enemyInput = inputFromPlayer(playerB, "enemy", playerB.botPowerBonus || 1);
      enemyName = seatB.name;
      playerA.lastOpponentId = pair.b;
      playerB.lastOpponentId = pair.a;
    } else if (pair.ghostOf != null) {
      const ghostPlayer = structuredClone(seatPlayer(room.seats[pair.ghostOf]!));
      enemyInput = inputFromPlayer(ghostPlayer, "enemy", ghostPlayer.botPowerBonus || 1);
      enemyName = `${room.seats[pair.ghostOf]!.name} 的幻影`;
      playerA.lastOpponentId = pair.ghostOf;
    } else {
      continue;
    }
    const result = simulateCombat(inputFromPlayer(playerA, "player", playerA.botPowerBonus || 1), enemyInput, seed + pair.a * 977 + (pair.b ?? 0) * 131);
    maxDuration = Math.max(maxDuration, result.duration);
    const pairing: Pairing = { a: pair.a, b: pair.b, ghostOf: pair.ghostOf, result };
    room.pairings.push(pairing);

    const assignCombat = (seatIndex: number, opponentSeat: number | null, opponentName: string, oriented: CombatResult) => {
      const seat = room.seats[seatIndex];
      if (!seat || seat.kind !== "human") return;
      seat.state.combat = {
        round: room.round,
        roundType: "pvp",
        opponentId: opponentSeat ?? -1,
        opponentName,
        result: oriented,
        startedAt,
      };
      seat.state.phase = "combat";
      seat.skip = false;
      pushLog(seat.state, `第 ${room.round} 回合开战：对阵 ${opponentName}`);
    };
    assignCombat(pair.a, pair.b, enemyName, result);
    if (pair.b != null) {
      assignCombat(pair.b, pair.a, seatA.name, mirrorCombat(result));
    }
  }

  if (!room.pairings.length) {
    // Nobody can fight (e.g. single survivor) — resolution will end the game.
    room.resolving = false;
    resolveCombats(room);
    return;
  }

  const waitMs = Math.min(48000, maxDuration * 1000 + 1700);
  setTimeout(() => resolveCombats(room), waitMs);
}

function eliminate(room: Room, seatIndex: number, round: number, reason: string): void {
  const seat = room.seats[seatIndex];
  if (!seat) return;
  const me = seatPlayer(seat);
  if (!me.alive) return;
  me.hp = 0;
  me.alive = false;
  me.eliminatedRound = round;
  const stillAlive = room.seats.filter((s) => seatAlive(s)).length;
  room.placements.push({ seat: seatIndex, place: stillAlive + 1, name: seat.name });
  pushLogAll(room, `${seat.name} ${reason}（第 ${stillAlive + 1} 名）`);
  if (seat.kind === "human") {
    seat.state.phase = "gameover";
    seat.state.gameResult = "defeat";
    seat.state.combat = null;
    pushLog(seat.state, "你的英灵殿之旅到此结束。");
  }
}

function resolveCombats(room: Room): void {
  if (!rooms.has(room.code) || room.phase !== "combat") return;
  const completedRound = room.round;
  const outcomes = new Map<number, { won: boolean; draw: boolean; damage: number }>();

  for (const pairing of room.pairings) {
    const { result } = pairing;
    const aWon = result.winner === "player";
    const bWon = result.winner === "enemy";
    const draw = result.winner === "draw";
    outcomes.set(pairing.a, {
      won: aWon,
      draw,
      damage: draw ? 3 : aWon ? 0 : playerDamageFor(completedRound, result.enemyUnitsLeft, result.survivingEnemy),
    });
    if (pairing.b != null) {
      outcomes.set(pairing.b, {
        won: bWon,
        draw,
        damage: draw ? 3 : bWon ? 0 : playerDamageFor(completedRound, result.playerUnitsLeft, result.survivingPlayer),
      });
    }
  }



  for (const [seatIndex, outcome] of outcomes) {
    const seat = room.seats[seatIndex];
    if (!seat) continue;
    const me = seatPlayer(seat);
    if (!me.alive) continue;
    if (outcome.won) {
      me.winStreak += 1;
      me.lossStreak = 0;
    } else if (!outcome.draw) {
      me.lossStreak += 1;
      me.winStreak = 0;
      me.hp = Math.max(0, me.hp - outcome.damage);
    } else {
      me.hp = Math.max(0, me.hp - outcome.damage);
    }
    const interest = Math.min(me.augments.includes("gold_flow") ? 7 : 5, Math.floor(me.gold / 10));
    const winGold = winStreakGoldBonus(me.winStreak);
    const lossGold = lossStreakGoldBonus(me.lossStreak);
    me.gold += 5 + interest + winGold + lossGold + (me.augments.includes("gold_flow") ? 1 : 0);
    if (outcome.won) {
      if (me.augments.includes("war_treasury")) me.gold += 2;
      const humanRaceLevel = combatTraitLevels(me, champions).races[2] ?? 0;
      if (humanRaceLevel > 0) me.gold += humanRaceLevel;
    }
    const levelMessages = levelUp(me, 2);
    if (seat.kind === "human") for (const message of levelMessages) pushLog(seat.state, message);
  }

  // HP comeback bonus compares against the healthiest opponent.
  const maxHp = Math.max(...room.seats.filter((s) => seatAlive(s)).map((s) => seatPlayer(s!).hp), 100);
  for (let i = 0; i < room.seats.length; i++) {
    const seat = room.seats[i];
    if (!seat || !seatAlive(seat)) continue;
    const me = seatPlayer(seat);
    const bonus = hpComebackGoldBonus(me.hp, maxHp);
    if (bonus) me.gold += bonus;
  }

  // Eliminations after all damage is applied.
  for (const [seatIndex] of outcomes) {
    const seat = room.seats[seatIndex];
    if (!seat) continue;
    const me = seatPlayer(seat);
    if (me.hp <= 0 && me.alive) eliminate(room, seatIndex, completedRound, "被淘汰");
  }

  const aliveAfter = room.seats.filter((s) => seatAlive(s)).length;
  const humansAlive = humansIn(room).filter((h) => seatPlayer(h).alive).length;


  if (aliveAfter <= 1 || humansAlive === 0) {
    room.phase = "gameover";
    let winnerSeat = -1;
    for (let i = 0; i < room.seats.length; i++) if (seatAlive(room.seats[i])) winnerSeat = i;
    if (winnerSeat >= 0) room.placements.push({ seat: winnerSeat, place: 1, name: room.seats[winnerSeat]!.name });
    for (const human of humansIn(room)) {
      const won = human.seat === winnerSeat;
      human.state.phase = "gameover";
      human.state.combat = null;
      human.state.gameResult = won ? "victory" : "defeat";
      if (won) pushLog(human.state, "所有对手都被淘汰。你赢得了真人对决！");
    }
    broadcast(room);
    return;
  }

  room.round += 1;
  room.phase = "planning";
  room.planningDeadline = Date.now() + PLANNING_TIME_MS;
  room.resolving = false;
  room.pairings = [];

  runBotTurns(room);

  const augmentRound = [3, 8, 13].includes(completedRound);
  for (const human of humansIn(room)) {
    const me = seatPlayer(human);
    if (!me.alive) continue;
    human.state.combat = null;
    human.state.round = room.round;
    human.state.roundType = "pvp";
    human.ready = false;
    human.skip = false;
    human.state.pendingItem = { choices: chooseBalancedItems(mulberry32(room.seed + completedRound * 171717 + human.seat * 37), me.lossStreak, 3, me.winStreak).map((item) => item.id), round: completedRound };
    const augmentChoices = augmentRound ? chooseBalancedAugments(mulberry32(room.seed + completedRound * 424243 + human.seat * 91), completedRound, me.augments, me.lossStreak, 3, me.winStreak).map((augment) => augment.id) : [];
    human.state.pendingAugment = augmentChoices.length ? { choices: augmentChoices, round: completedRound } : null;
    human.state.phase = "item";
    const rewardLog = human.state.pendingAugment ? "战后奖励：选择 1 件神器，随后选择 1 个强化符文。" : "战后奖励：选择 1 件神器。";
    pushLog(human.state, me.lossStreak >= 2 ? `${rewardLog}连败补给已提高高品质奖励权重。` : rewardLog);
    const outcome = outcomes.get(human.seat);
    if (outcome?.won) pushLog(human.state, `第 ${completedRound} 回合胜利。`);
    else if (outcome && !outcome.draw && !outcome.won) pushLog(human.state, `第 ${completedRound} 回合战败，受到 ${outcome.damage} 点伤害。`);
    if (!outcome?.won && outcome && !outcome.draw && lossStreakGoldBonus(me.lossStreak) > 0) {
      pushLog(human.state, "连败追赶加成生效：神器/符文高品质权重提升。");
    }
  }
  broadcast(room);
}

function createHumanSeat(ws: WebSocket, seat: number, name: string, seed: number, sharedPool: Record<number, number> | undefined, poolGroups: string[]): { player: HumanSeat; pool: Record<number, number> } {
  const state = createInitialState(store, seed + seat * 7919, "trial");
  const roster = championsForPoolGroups(dataset, poolGroups);
  const rng = mulberry32(seed + seat * 7919 + 404);
  state.activeRoster = roster.map((champion) => champion.id);
  state.pool = createPool(roster);
  state.players[0].shop = rollShop(state.players[0], state.pool, roster, rng);
  state.players[0].name = name;
  // Opponent lookups in every client resolve combat.opponentId against player ids,
  // so the seat index — not the engine's default 0 — must be the authoritative id.
  state.players[0].id = seat;
  state.mode = "pvp";
  state.roundType = "pvp";
  state.log = [`真人${MAX_SEATS}人棋境房间。等待玩家到齐或倒计时结束，空位将由人机填补。`];
  let pool = sharedPool ? structuredClone(sharedPool) : structuredClone(state.pool);
  if (sharedPool) {
    // The initial shop was rolled before the shared pool existed. Remove those
    // five held copies so all players compete over one authoritative card pool.
    for (const slot of state.players[0].shop) {
      if (slot.championId) pool[slot.championId] = Math.max(0, (pool[slot.championId] ?? 0) - 1);
    }
    state.pool = structuredClone(pool);
  }
  return { player: { kind: "human", ws, seat, name, state, ready: false, skip: false, connected: true, kicked: false }, pool };
}

function firstEmptySeat(room: Room): number {
  for (let i = 0; i < MAX_SEATS; i++) if (!room.seats[i]) return i;
  return -1;
}

function joinRoom(ws: WebSocket, rawCode: string, name: string): void {
  const code = rawCode.trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    send(ws, { type: "error", message: "房间不存在。" });
    return;
  }
  const reconnecting = humansIn(room).find((player) => !player.connected && !player.kicked && player.name === name);
  if (reconnecting) {
    reconnecting.ws = ws;
    reconnecting.connected = true;
    reconnecting.disconnectedAt = undefined;
    pushLogAll(room, `${name} 已重新连接，对局继续。`);
    broadcast(room);
    return;
  }
  if (room.phase !== "waiting") {
    send(ws, { type: "error", message: "对局已开始，仅掉线玩家可按原昵称重连。" });
    return;
  }
  const seatIndex = firstEmptySeat(room);
  if (seatIndex < 0) {
    send(ws, { type: "error", message: "房间已满。" });
    return;
  }
  const created = createHumanSeat(ws, seatIndex, name, room.seed, room.pool, room.poolGroups);
  room.pool = created.pool;
  room.seats[seatIndex] = created.player;
  syncPoolToHumans(room);
  pushLogAll(room, `${name} 加入了房间（${humansIn(room).length}/${MAX_SEATS}）。`);
  if (firstEmptySeat(room) < 0) startMatch(room);
  broadcast(room);
}

function createRoom(ws: WebSocket, name: string, selectedPoolGroups: unknown): void {
  const code = roomCode();
  const seed = Date.now() % 1000000000;
  const poolGroups = normalizePoolGroups(selectedPoolGroups);
  const roster = championsForPoolGroups(dataset, poolGroups);
  const created = createHumanSeat(ws, 0, name, seed, undefined, poolGroups);
  const room: Room = {
    code,
    seats: Array.from({ length: MAX_SEATS }, () => null),
    round: 1,
    phase: "waiting",
    seed,
    pool: created.pool,
    poolGroups,
    poolSize: roster.length,
    resolving: false,
    pairings: [],
    placements: [],
    waitingDeadline: Date.now() + WAITING_TIME_MS,
  };
  room.seats[0] = created.player;
  rooms.set(code, room);
  broadcast(room);
}

function startMatch(room: Room): void {
  if (room.phase !== "waiting") return;
  // Fill every empty seat with a server-driven bot.
  const rng = mulberry32(room.seed + 991);
  const botsNeeded = firstEmptySeat(room) >= 0 ? MAX_SEATS - humansIn(room).length : 0;
  if (botsNeeded > 0) {
    const bots = createBots(botsNeeded, rng);
    let botIndex = 0;
    for (let i = 0; i < MAX_SEATS && botIndex < bots.length; i++) {
      if (room.seats[i]) continue;
      const bot = bots[botIndex++];
      bot.id = i;
      room.seats[i] = { kind: "bot", seat: i, name: bot.name, player: bot };
    }
  }
  room.phase = "planning";
  room.round = 1;
  room.waitingDeadline = undefined;
  runBotTurns(room);
  room.planningDeadline = Date.now() + PLANNING_TIME_MS;
  pushLogAll(room, `对局开始！${humansIn(room).length} 名玩家 + ${MAX_SEATS - humansIn(room).length} 名人机。准备阶段倒计时 ${Math.round(PLANNING_TIME_MS / 1000)} 秒。`);
  broadcast(room);
}

function applyPlayerAction(room: Room, player: HumanSeat, action: GameAction): void {
  player.state.pool = structuredClone(room.pool);
  player.state = reducer(player.state, action);
  room.pool = structuredClone(player.state.pool);
  syncPoolToHumans(room);
}

function autoResolveRewards(room: Room, player: HumanSeat): void {
  for (let guard = 0; guard < 4; guard++) {
    let action: GameAction | null = null;
    if (player.state.phase === "item" && player.state.pendingItem?.choices.length) {
      const choices = player.state.pendingItem.choices;
      const rng = mulberry32(room.seed + room.round * 811 + player.seat * 97 + guard);
      action = { type: "CHOOSE_ITEM", id: choices[Math.floor(rng() * choices.length)] };
    } else if (player.state.phase === "augment" && player.state.pendingAugment?.choices.length) {
      const choices = player.state.pendingAugment.choices;
      const rng = mulberry32(room.seed + room.round * 1429 + player.seat * 131 + guard);
      action = { type: "CHOOSE_AUGMENT", id: choices[Math.floor(rng() * choices.length)] };
    }
    if (!action) return;
    applyPlayerAction(room, player, action);
  }
}

const allowedActions = new Set(["BUY_UNIT", "REROLL", "TOGGLE_LOCK", "BUY_XP", "MOVE_UNIT", "SELL_UNIT", "EQUIP_ITEM", "UNEQUIP_ITEM", "CHOOSE_AUGMENT", "CHOOSE_ITEM", "SET_COMBAT_SPEED"]);

function playerForWs(ws: WebSocket): { room: Room; player: HumanSeat } | null {
  for (const room of rooms.values()) {
    for (const seat of room.seats) if (seat && seat.kind === "human" && seat.ws === ws) return { room, player: seat };
  }
  return null;
}

const wss = new WebSocketServer({ host: "0.0.0.0", port: PORT });
console.log(`[pvp] websocket server listening on 0.0.0.0:${PORT} (${MAX_SEATS}-seat rooms, waiting ${Math.round(WAITING_TIME_MS / 1000)}s, reconnect window ${Math.round(RECONNECT_TIME_MS / 1000)}s)`);

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    // Reconnect window expiry: kick disconnected players out of the match.
    for (const human of humansIn(room)) {
      if (human.connected || human.kicked || !human.disconnectedAt) continue;
      if (room.phase === "waiting") continue; // waiting-phase leaves are handled at close time
      if (now >= human.disconnectedAt + RECONNECT_TIME_MS) {
        human.kicked = true;
        if (seatPlayer(human).alive && room.phase !== "gameover") {
          pushLogAll(room, `${human.name} 掉线超时，已被移出对局。`);
          eliminate(room, human.seat, room.round, "掉线超时被移出对局");
        }
        // A kick can unblock combat start for the remaining players.
        if (room.phase === "planning") beginCombatIfReady(room);
        broadcast(room);
      }
    }

    if (room.phase === "waiting") {
      if (room.waitingDeadline && now >= room.waitingDeadline) startMatch(room);
      continue;
    }
    if (room.phase !== "planning" || room.resolving || !room.planningDeadline) continue;

    if (roomPaused(room)) {
      // Global pause: the planning countdown is frozen while anyone is in their
      // reconnect window. Players may still move pieces; time simply does not pass.
      // Broadcast every tick so clients see the frozen countdown and the reconnect
      // window ticking down in real time.
      room.planningDeadline += 1000;
      broadcast(room);
      continue;
    }
    if (now < room.planningDeadline) continue;
    for (const seat of room.seats) {
      if (!seat || seat.kind !== "human") continue;
      autoResolveRewards(room, seat);
      if (seat.ready || seat.state.phase !== "planning" || !seatPlayer(seat).alive) continue;
      seat.ready = true;
      pushLog(seat.state, "准备倒计时结束：已自动准备。若未上阵棋子，本回合将按空阵判负。");
    }
    beginCombatIfReady(room);
    broadcast(room);
  }
}, 1000);

wss.on("connection", (ws) => {
  send(ws, { type: "hello", version: 2 });
  ws.on("message", (raw) => {
    let message: any;
    try { message = JSON.parse(String(raw)); } catch { return; }
    const name = String(message.name ?? "无名指挥官").slice(0, 18) || "无名指挥官";
    if (message.type === "create") {
      createRoom(ws, name, message.poolGroups);
      return;
    }
    if (message.type === "join") {
      joinRoom(ws, String(message.code ?? ""), name);
      return;
    }
    const found = playerForWs(ws);
    if (!found) return;
    const { room, player } = found;
    if (message.type === "action" && message.action && allowedActions.has(message.action.type)) {
      if (["CHOOSE_AUGMENT", "CHOOSE_ITEM"].includes(message.action.type) || player.state.phase === "planning" || message.action.type === "SET_COMBAT_SPEED") {
        applyPlayerAction(room, player, message.action as GameAction);
        broadcast(room);
      }
      return;
    }
    if (message.type === "skip") {
      if (room.phase !== "combat") return;
      player.skip = true;
      // Resolving early is only safe when every combat viewer has skipped; the
      // scheduled timer is idempotent because resolveCombats checks the phase.
      const viewers = humansIn(room).filter((h) => h.state.combat);
      if (viewers.length && viewers.every((h) => h.skip || !h.connected)) {
        resolveCombats(room);
      } else {
        broadcast(room);
      }
      return;
    }
    if (message.type === "ready") {
      if (room.phase !== "planning" || player.state.phase !== "planning") return;
      if (!boardCount(player.state.players[0])) {
        pushLog(player.state, "至少上阵 1 个棋子才能开始战斗。");
        broadcast(room);
        return;
      }
      player.ready = true;
      pushLog(player.state, "你已准备完毕，等待其他玩家。");
      beginCombatIfReady(room);
      broadcast(room);
    }
  });
  ws.on("close", () => {
    const found = playerForWs(ws);
    if (!found) return;
    const { room, player } = found;
    player.connected = false;
    if (room.phase === "waiting") {
      // Waiting room: free the seat entirely so someone else can take it.
      room.seats[player.seat] = null;
      pushLogAll(room, `${player.name} 离开了房间。`);
    } else if (room.phase !== "gameover") {
      // Only living players enter the reconnect window — eliminated players
      // leaving needs neither a pause nor a later kick.
      if (seatPlayer(player).alive) {
        player.disconnectedAt = Date.now();
        pushLogAll(room, `${player.name} 已断开连接。对局暂停，等待 ${Math.round(RECONNECT_TIME_MS / 1000)} 秒重连。`);
      }
    }
    if (humansIn(room).every((p) => !p.connected)) rooms.delete(room.code);
    else broadcast(room);
  });
});
