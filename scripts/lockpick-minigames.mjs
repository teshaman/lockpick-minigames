/**
 * Lockpick Minigames — main module.
 * Doors (walls) and container tokens carry a lock configuration in flags.
 * Players click a locked door or double-click a locked token, play a minigame,
 * and the result is sent to the active GM through the module socket, which is the
 * only client allowed to change the door / token.
 */
import { GAMES, TIERS, tierLabel, gameLabel, randomGameId } from "./minigames.mjs";
import { MOD, LockGameApp, LockConfigApp, DemoApp, LockWatchApp } from "./apps.mjs";

const SOCKET = `module.${MOD}`;
const L = key => game.i18n.localize(key);
const F = (key, data) => game.i18n.format(key, data);
const S = key => game.settings.get(MOD, key);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const norm = s => String(s ?? "").toLowerCase().replace(/[‘’ʼ]/g, "'").trim();

/** Attempt windows currently open, keyed by document uuid. */
const openApps = new Map();
/** Player-side promises waiting for the GM's acknowledgement, keyed by request id. */
const pending = new Map();
/** Spectator windows, keyed by attempt id. */
const watchApps = new Map();

/* ------------------------------------------------------------------ */
/*  Settings                                                            */
/* ------------------------------------------------------------------ */

function registerSettings() {
  const isDnd = game.system.id === "dnd5e";
  const reg = (key, data) => game.settings.register(MOD, key, {
    name: `LPM.Setting.${key}.Name`,
    hint: `LPM.Setting.${key}.Hint`,
    scope: "world",
    config: true,
    ...data
  });

  game.settings.registerMenu(MOD, "demo", {
    name: "LPM.Setting.demo.Name",
    label: "LPM.Setting.demo.Label",
    hint: "LPM.Setting.demo.Hint",
    icon: "fa-solid fa-gamepad",
    type: DemoApp,
    restricted: false
  });

  reg("doorsDefault", { type: Boolean, default: true });
  reg("puzzleLocks", {
    type: String, default: "puzzle",
    choices: { puzzle: "LPM.Setting.puzzleLocks.Puzzle", ask: "LPM.Setting.puzzleLocks.Ask", pick: "LPM.Setting.puzzleLocks.Pick" }
  });
  reg("defaultGame", {
    type: String, default: "random",
    choices: Object.fromEntries(["random", ...Object.keys(GAMES)].map(id => [id, `LPM.Game.${id}`]))
  });
  reg("defaultTier", {
    type: Number, default: 5,
    choices: Object.fromEntries(Array.from({ length: TIERS }, (_, i) => [i + 1, `LPM.TierChoice.${i + 1}`]))
  });
  reg("interactionDistance", { type: Number, default: 10, range: { min: 0, max: 120, step: 5 } });
  reg("maxAttempts", { type: Number, default: 0, range: { min: 0, max: 20, step: 1 } });
  reg("jam", { type: Boolean, default: true });
  reg("cooldown", { type: Number, default: 0, range: { min: 0, max: 600, step: 5 } });
  reg("dndFormula", { type: Boolean, default: isDnd, config: isDnd });
  reg("skillPath", { type: String, default: isDnd ? "system.skills.slt.total" : "" });
  reg("arcanePath", { type: String, default: isDnd ? "system.skills.arc.total" : "" });
  reg("skillDivisor", { type: Number, default: 2, range: { min: 1, max: 10, step: 1 } });
  reg("tools", { type: String, default: isDnd ? "Thieves' Tools=2" : "" });
  reg("requireTool", { type: Boolean, default: false });
  reg("toolBreakChance", { type: Number, default: 0, range: { min: 0, max: 100, step: 5 } });
  reg("openOnSuccess", { type: Boolean, default: false });
  reg("chat", { type: Boolean, default: true });
  reg("spectate", {
    type: String, default: "all",
    choices: { off: "LPM.Setting.spectate.Off", gm: "LPM.Setting.spectate.GM", all: "LPM.Setting.spectate.All" }
  });
  reg("watchMode", {
    type: String, default: "ask", scope: "client",
    choices: { ask: "LPM.Setting.watchMode.Ask", auto: "LPM.Setting.watchMode.Auto", never: "LPM.Setting.watchMode.Never" }
  });
  reg("fpsWhilePicking", { type: Number, default: 20, range: { min: 0, max: 60, step: 5 }, scope: "client" });
}

/* ------------------------------------------------------------------ */
/*  Lock data                                                           */
/* ------------------------------------------------------------------ */

const isDoor = doc => doc?.documentName === "Wall";
const isItem = doc => doc?.documentName === "Item";

function docName(doc) {
  if ( isDoor(doc) ) return F("LPM.DoorName", { n: doc.id.slice(0, 4) });
  if ( isItem(doc) && doc.parent ) return `${doc.name} (${doc.parent.name})`;
  return doc?.name ?? doc?.id ?? "?";
}

/** The token on the current scene that carries this item's actor, if any. */
function itemToken(item) {
  const owner = item?.parent;
  if ( !owner || !canvas.ready ) return null;
  return canvas.tokens.placeables.find(t => t.actor === owner || (t.actor?.id === owner.id)) ?? null;
}

/** Effective configuration of a lock: flag values with world defaults filled in. */
function getLock(doc) {
  const f = doc.getFlag(MOD, "lock") ?? {};
  const enabled = f.enabled === true || (f.enabled !== false && isDoor(doc) && S("doorsDefault"));
  return {
    enabled,
    game: f.game && f.game !== "default" ? f.game : S("defaultGame"),
    tier: f.tier > 0 ? clamp(Number(f.tier), 1, TIERS) : S("defaultTier"),
    key: f.key ?? "",
    consumeKey: !!f.consumeKey,
    maxAttempts: Number(f.maxAttempts) >= 0 ? Number(f.maxAttempts) : S("maxAttempts"),
    cooldown: Number(f.cooldown) >= 0 ? Number(f.cooldown) : S("cooldown"),
    successMacro: f.successMacro ?? "",
    failMacro: f.failMacro ?? "",
    onUnlock: f.onUnlock ?? "none"
  };
}

function getState(doc) {
  const st = foundry.utils.deepClone(doc.getFlag(MOD, "state") ?? {});
  st.attempts ??= {};
  st.cooldownUntil ??= {};
  st.jammed ??= false;
  return st;
}

function isLocked(doc) {
  if ( isDoor(doc) ) return doc.ds === CONST.WALL_DOOR_STATES.LOCKED;
  return doc.getFlag(MOD, "locked") === true;
}

/** Does Puzzle Locks (theripper93) hold an unsolved puzzle on this document? */
function hasPuzzleLock(doc) {
  if ( !game.modules.get("puzzle-locks")?.active ) return false;
  const g = doc?.flags?.["puzzle-locks"]?.general;
  return !!g?.lockType && g.lockType !== "none" && g.unlocked !== true;
}

function isPickable(doc) {
  if ( isDoor(doc) && !(doc.door > 0) ) return false;
  if ( hasPuzzleLock(doc) && S("puzzleLocks") === "puzzle" ) return false;
  return getLock(doc).enabled;
}

/** Should a click on this document start a pick attempt for the current user? */
function shouldIntercept(doc) {
  if ( !doc || !isLocked(doc) || !isPickable(doc) ) return false;
  if ( game.user.isGM ) return game.keyboard.isModifierActive("CONTROL");
  return true;
}

/* ------------------------------------------------------------------ */
/*  Actor helpers: distance, keys, tools, skill                         */
/* ------------------------------------------------------------------ */

function userActor() {
  const tok = canvas.tokens?.controlled[0]
    ?? canvas.tokens?.placeables.find(t => t.actor && game.user.character && t.actor === game.user.character);
  return { actor: tok?.actor ?? game.user.character ?? null, token: tok ?? null };
}

function pointSegDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  let u = l2 ? ((px - x1) * dx + (py - y1) * dy) / l2 : 0;
  u = clamp(u, 0, 1);
  return Math.hypot(px - (x1 + dx * u), py - (y1 + dy * u));
}

/** Distance in scene units between a token (placeable) and a wall / token document, edge to edge. */
function distanceTo(token, doc) {
  const gs = canvas.scene.grid.size, gd = canvas.scene.grid.distance;
  if ( isItem(doc) ) {
    if ( !doc.parent || doc.parent === token.actor ) return 0;
    const t = itemToken(doc);
    if ( !t ) return Infinity;
    doc = t.document;
  }
  const c = token.center;
  let px;
  if ( isDoor(doc) ) {
    const [x1, y1, x2, y2] = doc.c;
    px = pointSegDist(c.x, c.y, x1, y1, x2, y2) - Math.max(token.w, token.h) / 2;
  } else {
    const tc = doc.object?.center ?? { x: doc.x + doc.width * gs / 2, y: doc.y + doc.height * gs / 2 };
    px = Math.hypot(c.x - tc.x, c.y - tc.y) - Math.max(token.w, token.h) / 2 - Math.max(doc.width, doc.height) * gs / 2;
  }
  return Math.max(0, px) * gd / gs;
}

const hasQuantity = item => (item.system?.quantity ?? 1) > 0;

function findKey(actor, keyStr) {
  const names = String(keyStr).split(",").map(norm).filter(Boolean);
  if ( !names.length ) return null;
  return actor.items.find(i => names.includes(norm(i.name)) && hasQuantity(i)) ?? null;
}

function parseTools() {
  return String(S("tools")).split(/[\n;]+/).map(line => {
    const m = line.match(/^\s*(.+?)\s*[=:]\s*(-?\d+(?:\.\d+)?)\s*$/);
    return m ? { name: norm(m[1]), reduction: Number(m[2]) } : null;
  }).filter(Boolean);
}

function bestTool(actor) {
  const tools = parseTools();
  let best = null;
  for ( const item of actor.items ) {
    const def = tools.find(t => t.name === norm(item.name));
    if ( !def || !hasQuantity(item) ) continue;
    if ( !best || def.reduction > best.reduction ) best = { name: item.name, reduction: def.reduction, itemId: item.id };
  }
  return best;
}

/**
 * How much the character's ability lowers the tier.
 * dnd5e formula (default on dnd5e): Sleight of Hand total + thieves' tools proficiency bonus,
 * doubled when proficient in both, divided by the skill divisor.
 * Otherwise: the number at the skill path divided by the divisor.
 */
const usesDndFormula = () => game.system.id === "dnd5e" && S("dndFormula");

/**
 * Arcane locks ignore thieves' tools. dnd5e: Arcana total + the spellcasting ability modifier
 * (casters only), doubled when proficient in Arcana and a caster. Otherwise the arcane path.
 */
function arcaneReduction(actor, div) {
  if ( usesDndFormula() ) {
    const sys = actor.system ?? {};
    const arc = sys.skills?.arc;
    const abl = sys.attributes?.spellcasting;
    const mod = abl ? Number(sys.abilities?.[abl]?.mod ?? 0) : 0;
    let points = Number(arc?.total ?? 0) + mod;
    if ( Number(arc?.value ?? 0) >= 1 && abl ) points *= 2;
    return Math.floor(points / div);
  }
  const path = String(S("arcanePath") ?? "").trim();
  if ( !path ) return 0;
  const v = Number(foundry.utils.getProperty(actor, path));
  return Number.isFinite(v) ? Math.floor(v / div) : 0;
}

/**
 * How much the character's ability lowers the tier.
 * dnd5e formula (default on dnd5e): Sleight of Hand total + thieves' tools proficiency bonus
 * + the flat amount of the best carried tool (from the tools setting), doubled when proficient
 * in both the skill and the tools, divided by the skill divisor. The carried tool is part of
 * the points here, not a separate reduction.
 * Otherwise: the number at the skill path divided by the divisor (the carried tool is a separate reduction).
 */
function skillReduction(actor, tool = null, arcane = false) {
  const div = Math.max(1, S("skillDivisor"));
  if ( arcane ) return arcaneReduction(actor, div);
  if ( usesDndFormula() ) {
    const sys = actor.system ?? {};
    const slt = sys.skills?.slt;
    const thief = sys.tools?.thief;
    const prof = Number(sys.attributes?.prof ?? 0);
    const sltTotal = Number(slt?.total ?? 0);
    const toolMult = Number(thief?.value ?? thief?.prof?.multiplier ?? 0);
    let points = sltTotal + Math.floor(toolMult * prof) + Number(tool?.reduction ?? 0);
    if ( Number(slt?.value ?? 0) >= 1 && toolMult >= 1 ) points *= 2;
    return Math.floor(points / div);
  }
  const path = String(S("skillPath") ?? "").trim();
  if ( !path ) return 0;
  const v = Number(foundry.utils.getProperty(actor, path));
  if ( !Number.isFinite(v) ) return 0;
  return Math.floor(v / div);
}

/* ------------------------------------------------------------------ */
/*  Attempting a lock (any client)                                      */
/* ------------------------------------------------------------------ */

async function attempt(doc, { test = false } = {}) {
  if ( !doc ) return;
  const lock = getLock(doc);
  const warn = (key, data) => { ui.notifications.warn(F(key, data)); return false; };
  const { actor, token } = userActor();

  if ( !test ) {
    if ( game.paused && !game.user.isGM ) return ui.notifications.warn("GAME.PausedWarning", { localize: true });
    if ( !game.users.activeGM ) return warn("LPM.Notify.NoGM");
    const st = getState(doc);
    if ( st.jammed ) return warn("LPM.Notify.Jammed");
    const until = st.cooldownUntil[game.user.id] ?? 0;
    if ( Date.now() < until ) return warn("LPM.Notify.Cooldown", { s: Math.ceil((until - Date.now()) / 1000) });
    if ( lock.maxAttempts > 0 && (st.attempts[game.user.id] ?? 0) >= lock.maxAttempts ) return warn("LPM.Notify.NoAttempts");
    if ( !actor ) return warn("LPM.Notify.NoActor");
    const maxDist = S("interactionDistance");
    if ( maxDist > 0 ) {
      if ( !token ) return warn("LPM.Notify.NoToken");
      const d = distanceTo(token, doc);
      if ( d > maxDist ) return warn("LPM.Notify.TooFar", { d: Math.round(d), max: maxDist, units: canvas.scene.grid.units });
    }
    if ( lock.key ) {
      const key = findKey(actor, lock.key);
      if ( key ) {
        ui.notifications.info(F("LPM.Notify.UsedKey", { key: key.name }));
        return send({ type: "key", itemId: key.id }, doc, actor, token);
      }
    }
  }

  const gameId = lock.game === "random" || !(lock.game in GAMES) ? randomGameId() : lock.game;
  const arcane = gameId === "arcane";
  const tool = actor && !arcane ? bestTool(actor) : null;
  if ( !test && !arcane && S("requireTool") && !tool ) return warn("LPM.Notify.NeedTool");
  const skill = actor ? skillReduction(actor, tool, arcane) : 0;
  const toolRed = usesDndFormula() || arcane ? 0 : (tool?.reduction ?? 0);
  const tier = clamp(lock.tier - skill - toolRed, 1, TIERS);

  if ( openApps.has(doc.uuid) ) return openApps.get(doc.uuid).bringToFront?.();
  const watch = !test && S("spectate") !== "off" ? {
    actorName: actor?.name ?? game.user.name,
    emit: data => game.socket.emit(SOCKET, { type: "watch", userId: game.user.id, ...data })
  } : null;
  const app = new LockGameApp({
    gameId, tier, watch,
    info: { name: docName(doc), baseTier: lock.tier, skill, skillLabel: L(arcane ? "LPM.Mod.Arcana" : (usesDndFormula() ? "LPM.Mod.Sleight" : "LPM.Mod.Skill")), tool: toolRed ? tool : (tool ? { name: tool.name, reduction: 0 } : null) },
    onResult: (success, { cancelled, started } = {}) => {
      openApps.delete(doc.uuid);
      if ( test ) return;
      if ( cancelled && !started ) return;
      send({ type: "result", success, gameId, tier, toolItemId: tool?.itemId ?? null }, doc, actor, token);
    }
  });
  openApps.set(doc.uuid, app);
  app.render(true);
  return true;
}

/** Send a request to the active GM (or handle it locally if we are that GM). */
async function send(data, doc, actor, token) {
  const msg = {
    ...data,
    requestId: foundry.utils.randomID(),
    userId: game.user.id,
    uuid: doc.uuid,
    sceneId: doc.parent?.id ?? null,
    docType: doc.documentName,
    docId: doc.id,
    actorId: actor?.id ?? null,
    tokenId: token?.id ?? null
  };
  const wait = new Promise(resolve => {
    pending.set(msg.requestId, resolve);
    setTimeout(() => { if ( pending.delete(msg.requestId) ) resolve(null); }, 15000);
  });
  if ( game.users.activeGM?.isSelf ) applyRequest(msg).catch(err => console.error(`${MOD} | apply failed`, err));
  else game.socket.emit(SOCKET, msg);
  const ack = await wait;
  if ( ack ) onApplied(ack, doc, actor);
  else ui.notifications.warn(L("LPM.Notify.NoAnswer"));
  return ack;
}

/** Why the GM's client refused a request, and the message the player gets. */
const REFUSALS = { jammed: "LPM.Notify.Jammed", attempts: "LPM.Notify.NoAttempts" };

function onApplied(ack, doc, actor) {
  if ( ack.success ) {
    ui.notifications.info(L(ack.via === "key" ? "LPM.Notify.Unlocked" : "LPM.Notify.Picked"));
    if ( !isDoor(doc) && game.itempiles?.API ) {
      try {
        const API = game.itempiles.API;
        if ( API.isValidItemPile?.(doc) ) API.renderItemPileInterface?.(doc, { inspectingTarget: actor ?? undefined });
      } catch(err) { console.warn(`${MOD} | Item Piles interface`, err); }
    }
  } else {
    if ( ack.refused ) return ui.notifications.warn(L(REFUSALS[ack.refused] ?? "LPM.Notify.Failed"));
    if ( ack.jammed ) ui.notifications.warn(L("LPM.Notify.NowJammed"));
    else ui.notifications.warn(L("LPM.Notify.Failed"));
    if ( ack.broke ) ui.notifications.warn(F("LPM.Notify.ToolBroke", { name: ack.broke }));
  }
}

/* ------------------------------------------------------------------ */
/*  Applying results (active GM only)                                   */
/* ------------------------------------------------------------------ */

/** The open attempt window of this client that streams under the given attempt id. */
function pickingApp(attemptId) {
  for ( const app of openApps.values() ) if ( app.watchId === attemptId ) return app;
  return null;
}

function emitWatch(action, attemptId) {
  game.socket.emit(SOCKET, { type: "watch", userId: game.user.id, action, attemptId });
}

/** Close the prompt and the window of an attempt that ended or whose player left. */
function endWatch(attemptId, msg = {}) {
  const app = watchApps.get(attemptId);
  watchApps.delete(attemptId);
  watchBuffer.delete(attemptId);
  toastFor(attemptId)?.remove();
  app?.finish(msg);
}

function onWatch(msg) {
  if ( msg.userId === game.user.id ) return;
  if ( msg.action === "join" ) return pickingApp(msg.attemptId)?.addWatcher(msg.userId);
  if ( msg.action === "leave" ) return pickingApp(msg.attemptId)?.removeWatcher(msg.userId);
  const mode = S("spectate");
  const mine = S("watchMode");
  if ( mode === "off" || (mode === "gm" && !game.user.isGM) || mine === "never" ) return;
  const app = watchApps.get(msg.attemptId);
  if ( msg.action === "start" ) {
    watchBuffer.set(msg.attemptId, { msg, state: foundry.utils.deepClone(msg.state ?? {}), hint: msg.hint ?? "" });
    if ( mine === "auto" ) openWatch(msg.attemptId);
    else showWatchToast(msg);
  } else if ( msg.action === "state" ) {
    const buf = watchBuffer.get(msg.attemptId);
    if ( buf ) {
      Object.assign(buf.state, msg.state ?? {});
      if ( typeof msg.hint === "string" ) buf.hint = msg.hint;
    }
    app?.applyState(msg);
  } else if ( msg.action === "end" ) {
    endWatch(msg.attemptId, msg);
  }
}

/** A user disconnected: drop their attempts from the spectators, and them from our stream. */
function onUserConnected(user, connected) {
  if ( connected ) return;
  for ( const [attemptId, buf] of [...watchBuffer] ) if ( buf.msg.userId === user.id ) endWatch(attemptId);
  for ( const app of openApps.values() ) app.removeWatcher?.(user.id);
}

function onSocket(msg, senderId) {
  if ( !msg?.type ) return;
  // Foundry hands the sending user's id to the handler; it cannot be forged like the payload can.
  if ( typeof senderId === "string" && game.users.get(senderId) ) msg.userId = senderId;
  if ( msg.type === "watch" ) return onWatch(msg);
  if ( msg.type === "applied" ) {
    if ( msg.to !== game.user.id ) return;
    const resolve = pending.get(msg.requestId);
    if ( resolve ) { pending.delete(msg.requestId); resolve(msg); }
    return;
  }
  if ( !game.users.activeGM?.isSelf ) return;
  applyRequest(msg).catch(err => console.error(`${MOD} | apply failed`, err));
}

function reply(msg, ack) {
  const out = { type: "applied", to: msg.userId, requestId: msg.requestId, ...ack };
  if ( msg.userId === game.user.id ) {
    const resolve = pending.get(msg.requestId);
    if ( resolve ) { pending.delete(msg.requestId); resolve(out); }
  } else {
    game.socket.emit(SOCKET, out);
  }
}

async function consume(item) {
  const q = item.system?.quantity;
  if ( Number.isFinite(q) && q > 1 ) await item.update({ "system.quantity": q - 1 });
  else await item.delete();
}

async function applyRequest(msg) {
  const scene = game.scenes.get(msg.sceneId);
  let doc = msg.uuid ? await fromUuid(msg.uuid) : null;
  if ( !doc ) doc = msg.docType === "Wall" ? scene?.walls.get(msg.docId) : scene?.tokens.get(msg.docId);
  if ( !doc ) return reply(msg, { success: false });
  const refuse = why => {
    console.warn(`${MOD} | refused a ${msg.type} request from ${game.users.get(msg.userId)?.name ?? msg.userId}: ${why}`);
    return reply(msg, { success: false, refused: why });
  };
  // Never trust the sending client: check here everything the player's client checked before the game.
  if ( msg.type !== "key" && msg.type !== "result" ) return refuse("type");
  if ( !["Wall", "Token", "Item"].includes(doc.documentName) ) return refuse("document");
  if ( !isLocked(doc) || !isPickable(doc) ) return refuse("unlocked");
  const lock = getLock(doc);
  const st = getState(doc);
  const user = game.users.get(msg.userId);
  if ( !user ) return refuse("user");
  const actor = (msg.tokenId ? scene?.tokens.get(msg.tokenId)?.actor : null) ?? game.actors.get(msg.actorId) ?? null;
  const token = msg.tokenId ? scene?.tokens.get(msg.tokenId) : null;
  if ( !actor ) return refuse("actor");
  if ( !actor.testUserPermission(user, "OWNER") && user.character?.id !== actor.id ) return refuse("actor");
  if ( st.jammed ) return refuse("jammed");
  // A few seconds of slack: the player's clock decided the cooldown was over before the game started.
  if ( Date.now() + 5000 < (st.cooldownUntil[msg.userId] ?? 0) ) return refuse("cooldown");
  if ( lock.maxAttempts > 0 && (st.attempts[msg.userId] ?? 0) >= lock.maxAttempts ) return refuse("attempts");
  const ctx = { actor, token: token?.object ?? null, tokenDocument: token, lockDocument: doc, user, lock };

  if ( msg.type === "key" ) {
    // Only the key this lock names can open it, and only that item may be used up.
    const item = lock.key ? findKey(actor, lock.key) : null;
    if ( !item || item.id !== msg.itemId ) return refuse("key");
    if ( lock.consumeKey ) await consume(item);
    const name = docName(doc);
    await unlock(doc, { keepState: false });
    runMacro(lock.successMacro, { ...ctx, success: true, via: "key" });
    chat("LPM.Chat.Key", { actor: actor?.name ?? user?.name, lock: name, key: item.name }, msg.userId);
    await afterUnlock(doc, lock);
    return reply(msg, { success: true, via: "key" });
  }

  if ( msg.success ) {
    const name = docName(doc);
    await unlock(doc);
    st.attempts[msg.userId] = 0;
    delete st.cooldownUntil[msg.userId];
    if ( !doc.parent?.items || doc.parent.items.has(doc.id) ) await doc.setFlag(MOD, "state", st);
    runMacro(lock.successMacro, { ...ctx, success: true, via: "pick" });
    chat("LPM.Chat.Success", { actor: actor?.name ?? user?.name, lock: name, game: gameLabel(msg.gameId), tier: tierLabel(msg.tier) }, msg.userId);
    await afterUnlock(doc, lock);
    return reply(msg, { success: true, via: "pick" });
  }

  st.attempts[msg.userId] = (st.attempts[msg.userId] ?? 0) + 1;
  if ( lock.cooldown > 0 ) st.cooldownUntil[msg.userId] = Date.now() + lock.cooldown * 1000;
  let jammed = false;
  if ( lock.maxAttempts > 0 && st.attempts[msg.userId] >= lock.maxAttempts && S("jam") ) {
    st.jammed = true;
    jammed = true;
  }
  await doc.setFlag(MOD, "state", st);
  let broke = null;
  const chance = S("toolBreakChance");
  if ( chance > 0 && msg.toolItemId ) {
    // Only the tool this character would really have used can break.
    const tool = bestTool(actor);
    const item = tool?.itemId === msg.toolItemId ? actor.items.get(tool.itemId) : null;
    if ( item && Math.random() * 100 < chance ) {
      broke = item.name;
      await consume(item);
    }
  }
  runMacro(lock.failMacro, { ...ctx, success: false, via: "pick", jammed, broke });
  chat(jammed ? "LPM.Chat.Jammed" : "LPM.Chat.Fail", {
    actor: actor?.name ?? user?.name, lock: docName(doc), game: gameLabel(msg.gameId), tier: tierLabel(msg.tier),
    n: st.attempts[msg.userId]
  }, msg.userId, broke ? F("LPM.Chat.ToolBroke", { name: foundry.utils.escapeHTML(broke) }) : "");
  return reply(msg, { success: false, jammed, broke });
}

/** What happens to an unlocked item: nothing, unequip it, or remove it from the inventory. */
async function afterUnlock(doc, lock) {
  if ( !isItem(doc) ) return;
  try {
    if ( lock.onUnlock === "remove" ) await doc.delete();
    else if ( lock.onUnlock === "unequip" && foundry.utils.hasProperty(doc, "system.equipped") ) await doc.update({ "system.equipped": false });
  } catch(err) { console.warn(`${MOD} | item after unlock`, err); }
}

async function unlock(doc, { silent = false, keepState = true } = {}) {
  if ( isDoor(doc) ) {
    const states = CONST.WALL_DOOR_STATES;
    const ds = S("openOnSuccess") ? states.OPEN : states.CLOSED;
    await doc.update({ ds }, { sound: !silent });
  } else if ( isItem(doc) ) {
    await doc.setFlag(MOD, "locked", false);
    if ( !keepState ) await resetState(doc);
  } else {
    if ( !keepState ) await resetState(doc);
    await doc.setFlag(MOD, "locked", false);
    try {
      const API = game.itempiles?.API;
      if ( API?.isItemPileLocked?.(doc) ) await API.unlockItemPile(doc);
    } catch(err) { console.warn(`${MOD} | Item Piles unlock`, err); }
  }
}

/**
 * Forget attempts, cooldowns and the jam. setFlag merges objects, so writing empty ones would
 * keep every user's old entry; the flag has to be removed.
 */
function resetState(doc) {
  return doc.unsetFlag(MOD, "state");
}

async function lock(doc) {
  if ( isDoor(doc) ) {
    if ( doc.ds === CONST.WALL_DOOR_STATES.OPEN ) await doc.update({ ds: CONST.WALL_DOOR_STATES.CLOSED }, { sound: false });
    await doc.update({ ds: CONST.WALL_DOOR_STATES.LOCKED }, { sound: false });
  } else if ( isItem(doc) ) {
    await doc.setFlag(MOD, "locked", true);
  } else {
    await doc.setFlag(MOD, "locked", true);
    try {
      const API = game.itempiles?.API;
      if ( API?.isValidItemPile?.(doc) && !API.isItemPileLocked?.(doc) ) await API.lockItemPile(doc);
    } catch(err) { console.warn(`${MOD} | Item Piles lock`, err); }
  }
}

function runMacro(name, scope) {
  if ( !name ) return;
  const macro = game.macros.getName(name);
  if ( !macro ) return console.warn(`${MOD} | macro "${name}" not found`);
  const failed = err => console.error(`${MOD} | macro "${name}" failed`, err);
  try { Promise.resolve(macro.execute(scope)).catch(failed); } catch(err) { failed(err); }
}

function chat(key, data, userId, extra = "") {
  if ( !S("chat") ) return;
  const whisper = new Set(ChatMessage.getWhisperRecipients("GM").map(u => u.id));
  if ( userId ) whisper.add(userId);
  // Names of actors, items and locks are plain text; the HTML comes from the language file only.
  const safe = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, foundry.utils.escapeHTML(String(v ?? ""))]));
  const content = `<div class="lpm-chat"><i class="fa-solid fa-unlock-keyhole"></i> ${F(key, safe)}${extra ? `<br>${extra}` : ""}</div>`;
  ChatMessage.create({ content, whisper: [...whisper], speaker: { alias: L("LPM.Title") } });
}

/* ------------------------------------------------------------------ */
/*  Entry points: door click, token double-click, Item Piles, hotkey    */
/* ------------------------------------------------------------------ */

function wrapMethod(path, fn) {
  if ( game.modules.get("lib-wrapper")?.active ) {
    libWrapper.register(MOD, path, fn, "MIXED");
    return;
  }
  const parts = path.split(".");
  const name = parts.pop();
  const target = parts.reduce((o, k) => o?.[k], globalThis);
  const orig = target[name];
  target[name] = function(...args) { return fn.call(this, orig.bind(this), ...args); };
}

function wrapInteractions() {
  wrapMethod("foundry.canvas.containers.DoorControl.prototype._onMouseDown", function(wrapped, event) {
    const doc = this.wall?.document;
    if ( event?.lpmPassthrough ) return wrapped(event);
    if ( event.button === 0 && shouldIntercept(doc) ) {
      event.stopPropagation();
      if ( hasPuzzleLock(doc) ) {
        // Puzzle Locks wraps this method too and opens its puzzle for a left click once we return;
        // the player chose (or the world chose) the pick, so make the click look like something else to it.
        try { event.button = -1; } catch(e) { /* read-only event: the puzzle may open as well */ }
        if ( S("puzzleLocks") === "ask" ) {
          choosePuzzleOrPick(this, doc);
          return false;
        }
      }
      attempt(doc);
      return false;
    }
    return wrapped(event);
  });
  wrapMethod("foundry.canvas.placeables.Token.prototype._onClickLeft2", function(wrapped, event) {
    const doc = this.document;
    if ( shouldIntercept(doc) ) {
      attempt(doc);
      return;
    }
    return wrapped(event);
  });
}

function resolveTokenDoc(target) {
  if ( !target ) return null;
  if ( target instanceof TokenDocument ) return target;
  if ( target.document instanceof TokenDocument ) return target.document;
  if ( target instanceof Actor ) return target.token ?? target.getActiveTokens?.()[0]?.document ?? null;
  return null;
}

function onItemPilesOpen(target) {
  const doc = resolveTokenDoc(target);
  if ( !doc || !shouldIntercept(doc) ) return;
  if ( !openApps.has(doc.uuid) ) attempt(doc);
  return false;
}

function pickNearest() {
  if ( !canvas.ready ) return;
  const { token } = userActor();
  if ( !token ) return ui.notifications.warn(L("LPM.Notify.NoToken"));
  const maxDist = S("interactionDistance");
  const docs = [
    ...canvas.walls.placeables.map(w => w.document).filter(d => d.door > 0),
    ...canvas.tokens.placeables.map(t => t.document),
    ...canvas.tokens.placeables.flatMap(t => t.actor?.items.contents ?? [])
  ].filter(d => isLocked(d) && isPickable(d));
  const near = [];
  for ( const d of docs ) {
    const dist = distanceTo(token, d);
    if ( maxDist > 0 && dist > maxDist ) continue;
    if ( openApps.has(d.uuid) ) continue;
    near.push({ doc: d, dist });
  }
  if ( !near.length ) return ui.notifications.warn(L("LPM.Notify.NothingNear"));
  near.sort((a, b) => a.dist - b.dist);
  if ( near.length === 1 ) return attempt(near[0].doc);
  chooseLock(near);
}

/** Several locks in reach: let the player pick which one to work on. */
async function chooseLock(near) {
  const units = canvas.scene.grid.units;
  const options = near.map((n, i) => `<option value="${i}">${docName(n.doc)} ${F("LPM.Pick.Distance", { d: Math.round(n.dist), units })}</option>`).join("");
  const idx = await foundry.applications.api.DialogV2.prompt({
    window: { title: L("LPM.Pick.ChooseTitle") },
    content: `<p>${L("LPM.Pick.ChooseHint")}</p><div class="form-group"><select name="lock" autofocus>${options}</select></div>`,
    ok: { label: L("LPM.Pick.ChooseOk"), icon: "fa-solid fa-unlock-keyhole", callback: (ev, button) => Number(button.form.elements.lock.value) },
    rejectClose: false
  });
  if ( idx === null || idx === undefined || !near[idx] ) return;
  attempt(near[idx].doc);
}

/** A door carries both a Puzzle Locks puzzle and a pickable lock: let the player choose. */
async function choosePuzzleOrPick(control, doc) {
  const choice = await foundry.applications.api.DialogV2.wait({
    window: { title: docName(doc) },
    content: `<p>${L("LPM.Puzzle.Hint")}</p>`,
    buttons: [
      { action: "puzzle", label: L("LPM.Puzzle.Solve"), icon: "fa-solid fa-puzzle-piece", default: true },
      { action: "pick", label: L("LPM.Puzzle.Pick"), icon: "fa-solid fa-unlock-keyhole" }
    ],
    rejectClose: false
  });
  if ( choice === "pick" ) return attempt(doc);
  if ( choice !== "puzzle" ) return;
  // Replay the click without our interception: core plays the locked-door cue and Puzzle Locks opens its puzzle.
  control._onMouseDown({ button: 0, lpmPassthrough: true, stopPropagation() {}, preventDefault() {} });
}

/* ------------------------------------------------------------------ */
/*  GM UI: wall config button, token HUD button                         */
/* ------------------------------------------------------------------ */

function lockSummary(doc) {
  const l = getLock(doc);
  if ( !l.enabled ) return L("LPM.Config.SummaryOff");
  return `${gameLabel(l.game)} · ${tierLabel(l.tier)}${l.key ? ` · ${L("LPM.Config.Key")}: ${l.key}` : ""}`;
}

function onRenderWallConfig(app, element) {
  if ( !game.user.isGM ) return;
  const el = element instanceof HTMLElement ? element : element?.[0];
  const doc = app.document;
  if ( !el || !doc || !(doc.door > 0) || el.querySelector(".lpm-wall-group") ) return;
  const group = document.createElement("div");
  group.className = "form-group lpm-wall-group";
  group.innerHTML = `<label>${L("LPM.Title")}</label><div class="form-fields"></div><p class="hint">${foundry.utils.escapeHTML(lockSummary(doc))}</p>`;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.innerHTML = `<i class="fa-solid fa-unlock-keyhole"></i> ${L("LPM.Config.Open")}`;
  btn.addEventListener("click", () => new LockConfigApp(doc).render(true));
  group.querySelector(".form-fields").append(btn);
  const footer = el.querySelector("footer.form-footer, .form-footer");
  if ( footer ) footer.before(group);
  else (el.querySelector("form") ?? el).append(group);
  app.setPosition?.({ height: "auto" });
}

function onRenderTokenHUD(app, element) {
  if ( !game.user.isGM ) return;
  const el = element instanceof HTMLElement ? element : element?.[0];
  const doc = app.document ?? app.object?.document;
  const col = el?.querySelector(".col.right");
  if ( !doc || !col || col.querySelector(".lpm-hud") ) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "control-icon lpm-hud";
  btn.dataset.tooltip = L("LPM.Config.Open");
  btn.innerHTML = `<i class="fa-solid ${isLocked(doc) ? "fa-lock" : "fa-lock-open"}"></i>`;
  btn.addEventListener("click", event => {
    event.preventDefault();
    new LockConfigApp(doc).render(true);
  });
  col.append(btn);
}

/* ------------------------------------------------------------------ */
/*  Item sheets: GM lock settings, player pick button                   */
/* ------------------------------------------------------------------ */

function itemControls(doc) {
  const out = [];
  if ( !isItem(doc) ) return out;
  if ( game.user.isGM ) out.push({ icon: "fa-solid fa-lock", label: "LPM.Config.Open", action: "lpmConfigure", onClick: () => new LockConfigApp(doc).render(true) });
  if ( isLocked(doc) && isPickable(doc) ) out.push({ icon: "fa-solid fa-unlock-keyhole", label: "LPM.Item.Pick", action: "lpmPick", onClick: () => attempt(doc, { test: game.user.isGM && !game.keyboard.isModifierActive("CONTROL") }) });
  return out;
}

function onHeaderControlsV2(app, controls) {
  const doc = app.document;
  if ( !isItem(doc) ) return;
  for ( const c of itemControls(doc) ) controls.push({ ...c, label: L(c.label), visible: true });
}

function onItemSheetButtonsV1(app, buttons) {
  const doc = app.object ?? app.document;
  if ( !isItem(doc) ) return;
  for ( const c of itemControls(doc).reverse() ) buttons.unshift({ label: L(c.label), class: c.action, icon: c.icon, onclick: c.onClick });
}

/* ------------------------------------------------------------------ */
/*  Spectator prompts                                                    */
/* ------------------------------------------------------------------ */

const watchBuffer = new Map();

function toastFor(attemptId) {
  return document.querySelector(`.lpm-toast[data-attempt="${attemptId}"]`);
}

function showWatchToast(msg) {
  let host = document.getElementById("lpm-toasts");
  if ( !host ) {
    host = document.createElement("div");
    host.id = "lpm-toasts";
    document.body.append(host);
  }
  const el = document.createElement("div");
  el.className = "lpm-toast";
  el.dataset.attempt = msg.attemptId;
  el.innerHTML = `<i class="fa-solid fa-unlock-keyhole"></i><span>${foundry.utils.escapeHTML(F("LPM.Watch.Prompt", { actor: msg.info?.actor ?? "?", lock: msg.info?.name ?? "" }))}</span>
    <button type="button" class="watch"><i class="fa-solid fa-eye"></i> ${L("LPM.Watch.Open")}</button><button type="button" class="dismiss" aria-label="close"><i class="fa-solid fa-xmark"></i></button>`;
  el.querySelector(".watch").addEventListener("click", () => { openWatch(msg.attemptId); el.remove(); });
  el.querySelector(".dismiss").addEventListener("click", () => el.remove());
  host.append(el);
}

function openWatch(attemptId) {
  const buf = watchBuffer.get(attemptId);
  if ( !buf ) return;
  if ( watchApps.get(attemptId)?.rendered ) return watchApps.get(attemptId).bringToFront?.();
  const w = new LockWatchApp({
    ...buf.msg, state: foundry.utils.deepClone(buf.state), hint: buf.hint,
    onClose: () => emitWatch("leave", attemptId)
  });
  watchApps.set(attemptId, w);
  w.render(true);
  // The picking client streams only while somebody watches.
  emitWatch("join", attemptId);
}
/* ------------------------------------------------------------------ */

Hooks.once("init", () => {
  registerSettings();
  game.keybindings.register(MOD, "pickNearest", {
    name: "LPM.Key.PickNearest.Name",
    hint: "LPM.Key.PickNearest.Hint",
    editable: [{ key: "KeyL" }],
    onDown: () => { pickNearest(); return true; }
  });
  wrapInteractions();
});

Hooks.once("ready", () => {
  game.socket.on(SOCKET, onSocket);
  game.modules.get(MOD).api = {
    GAMES, TIERS, tierLabel, gameLabel,
    attempt, pickNearest,
    configure: doc => new LockConfigApp(doc).render(true),
    demo: () => new DemoApp().render(true),
    getLock, getState, isLocked, isPickable, docName,
    setLock: (doc, data) => doc.setFlag(MOD, "lock", data),
    resetState,
    lock, unlock
  };
  console.log(`${MOD} | ready`);
});

Hooks.on("userConnected", onUserConnected);
Hooks.on("renderWallConfig", onRenderWallConfig);
Hooks.on("renderTokenHUD", onRenderTokenHUD);
Hooks.on("getHeaderControlsApplicationV2", onHeaderControlsV2);
Hooks.on("getItemSheetHeaderButtons", onItemSheetButtonsV1);
Hooks.on("item-piles-preOpenInterface", onItemPilesOpen);
// A player without permission on the pile actor never reaches Token#_onClickLeft2 (Foundry drops the
// click); Item Piles catches that click itself, sees a locked pile and rattles it. Catch the rattle too.
Hooks.on("item-piles-preRattleItemPile", onItemPilesOpen);
