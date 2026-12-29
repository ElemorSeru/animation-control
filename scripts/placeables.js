import { MODULE_ID, FLAGS, ACTION, START, IDLE, ENDED, moduleWarn } from "./constants.js";
import { AnimationController } from "./scheduler.js";
import { BakedFrameSource, findLostSheets } from "./frame-source.js";
import { composeProfile, keyCandidates } from "./profiles.js";
import { currentSurfaces, retireSurfaces } from "./scene-surface.js";

let tracing = false;

export function setTrace(on) {
  tracing = !!on;
  return tracing;
}

function trace(...args) {
  if ( tracing ) console.log(MODULE_ID + " |", ...args);
}

const controllers = new Map();
const pending = new Map();
const unanchored = new Set();
const keptHidden = new Set();

function keepHidden(placeable) {
  const mesh = keptHidden.has(registryKey(placeable)) ? placeable.mesh : null;
  if ( mesh && !mesh.destroyed ) mesh.alpha = 0;
}
let tickerAttached = false;

// config previews share the document id so don't register them
export function isPreviewPlaceable(placeable) {
  if ( !placeable ) return false;
  return !!placeable._original || (placeable.isPreview === true);
}

function registryKey(placeable) {
  const doc = placeable?.document;
  if ( !doc ) return null;
  if ( isPreviewPlaceable(placeable) ) return null;
  if ( placeable.isSurface ) return `${doc.documentName}:${placeable.id}`;
  return `${doc.documentName}:${doc.id ?? placeable.id}`;
}

function sourceOf(placeable) {
  if ( placeable?.isSurface ) return placeable.src ?? null;
  return placeable?.document?.texture?.src ?? null;
}

export function resolveProfile(placeable) {
  if ( placeable?.isSurface ) return placeable.profile();

  const doc = placeable?.document;
  if ( !doc ) return null;
  if ( doc.getFlag(MODULE_ID, FLAGS.disabled) ) return null;

  const src = sourceOf(placeable);
  if ( !src ) return null;

  const behavior = doc.getFlag(MODULE_ID, FLAGS.profile);
  if ( !behavior || (typeof behavior !== "object") ) return null;

  return composeProfile(src, behavior);
}

export function controllerFor(placeable) {
  const key = registryKey(placeable);
  return key ? controllers.get(key) ?? null : null;
}

export function allControllers() {
  return Array.from(controllers.values());
}

export async function attachTo(placeable) {
  const key = registryKey(placeable);
  if ( !key ) return null;

  const previous = pending.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => doAttach(placeable, key));
  pending.set(key, next);

  try {
    return await next;
  } finally {
    if ( pending.get(key) === next ) pending.delete(key);
  }
}

async function doAttach(placeable, key) {
  trace("attach requested", key);
  if ( keptHidden.delete(key) && placeable.mesh && !placeable.destroyed ) {
    if ( placeable.isSurface ) placeable.mesh.alpha = 1;
    else placeable.renderFlags?.set({ refreshState: true });
  }
  const existing = controllers.get(key);
  if ( existing ) {
    trace("replacing an existing controller", key);
    existing.destroy();
    controllers.delete(key);
  }

  if ( placeable.destroyed ) {
    trace("bail: placeable already destroyed", key);
    return null;
  }

  const profile = resolveProfile(placeable);
  if ( !profile ) {
    trace("bail: no profile", key);
    return null;
  }
  if ( !profile.baked && !(Number(profile.source?.duration) > 0) ) {
    trace("bail: no record for this file", key);
    if ( (profile.playOn === START.trigger) && (profile.idle === IDLE.hidden) ) {
      keptHidden.add(key);
      keepHidden(placeable);
    }
    return null;
  }
  if ( placeable.isSurface ) await placeable.reloadIfFailed();

  // a scene load attaches twice so count a start still saving
  const saved = knownState(placeable);
  const state = fromThisRun(saved) ? saved : carriedOver(saved, profile);
  const controller = new AnimationController(placeable, profile, controllerOptions(state));
  controller.onStateChange = next => rememberState(placeable, next);
  unanchored.delete(key);
  try {
    const ok = await controller.attach();
    if ( !ok || placeable.destroyed ) {
      trace("bail after load", key, { ok, destroyed: placeable.destroyed });
      controller.destroy();
      return null;
    }
    controllers.set(key, controller);
    if ( !(Number(state.startedClock) > 0) ) {
      if ( game.users?.activeGM === game.user ) controller.persistStart();
      else if ( anchored(knownState(placeable)) ) attachTo(placeable).catch(err => moduleWarn("reattach failed", err));
      else unanchored.add(key);
    }
    ensureTicker();
    trace("attached", key, controller.lockedLoop?.name || "playing");
    Hooks.callAll(`${MODULE_ID}.attached`, placeable);
    return controller;
  } catch (err) {
    controller.destroy();
    moduleWarn(`could not attach to ${key}`, err);
    if ( profile.baked ) await findLostSheets([profile]);
    return null;
  }
}

function controllerOptions(state) {
  return {
    startLoopId: state.loopId ?? null,
    startIdle: (typeof state.idle === "boolean") ? state.idle : null,
    startedClock: Number(state.startedClock) || 0,
    startPaused: state.paused === true,
    startReversed: (typeof state.reversed === "boolean") ? state.reversed : null,
    startPlayhead: Number.isFinite(state.playhead) ? state.playhead : null,
    startShown: Number.isFinite(state.shown) ? state.shown : null,
    startLoopClock: Number.isFinite(state.loopClock) ? state.loopClock : null,
    startLockedAt: Number.isFinite(state.lockedAt) ? state.lockedAt : null,
    startLockedRound: Number.isFinite(state.lockedRound) ? state.lockedRound : null,
    startEnded: state.ended === true,
    startLoopShift: Number.isFinite(state.loopShift) ? state.loopShift : 0,
    startFade: savedFade(state.fade),
    startPhase: Number.isFinite(state.runPhase) ? state.runPhase : 0
  };
}

function savedFade(fade) {
  if ( !fade || !["in", "out"].includes(fade.dir) ) return null;
  const at = Number(fade.at), ms = Number(fade.ms);
  if ( !Number.isFinite(at) || !(ms >= 0) ) return null;
  return { dir: fade.dir, at, ms };
}

// serverTime starts over each time the world is launched
const currentRun = () => game.world?.lastPlayed || null;

function fromThisRun(state) {
  if ( !(Number(state.startedClock) > 0) ) return true;
  const run = currentRun();
  if ( run ) return state.run === run;
  const ahead = (game.time?.serverTime ?? Date.now()) + 5000;
  return ![state.startedClock, state.lockedAt, state.fade?.at].some(at => Number(at) > ahead);
}

const anchored = state => (Number(state.startedClock) > 0) && fromThisRun(state);

const AT_LAUNCH = 1;

function carriedOver(state, profile) {
  const ms = Number(state.fade?.ms) || 0;
  const fade = (state.fade?.dir === "out") ? { dir: "out", at: (game.time?.serverTime ?? Date.now()) - ms, ms } : null;
  if ( state.idle || state.ended || state.paused ) return { ...state, fade };
  const playing = { idle: false, reversed: state.reversed ?? null, fade };
  if ( state.loopId ) return { ...playing, loopId: state.loopId, lockedRound: state.lockedRound ?? null };
  if ( profile.ended === ENDED.restart ) return { ...playing, startedClock: AT_LAUNCH };
  if ( (profile.ended === ENDED.goto) && profile.loops.some(loop => loop.id === profile.endedGotoId) ) return { ...playing, loopId: profile.endedGotoId };
  return { ...playing, ended: true, startedClock: AT_LAUNCH };
}

export async function explainAttach(placeable) {
  if ( !registryKey(placeable) ) return "no document";
  if ( placeable.destroyed ) return "placeable is destroyed";
  if ( placeable.document.getFlag(MODULE_ID, FLAGS.disabled) ) return "turned off on this object";

  const profile = resolveProfile(placeable);
  if ( !profile ) return "no saved profile for this file";


  if ( profile.baked ) {
    const source = new BakedFrameSource(profile.baked);
    try {
      await source.load();
      source.destroy();
    } catch (err) {
      return "frame sheet did not load: " + err.message;
    }
    return "should attach from frames";
  }

  if ( !game.video?.getVideoSource?.(placeable.texture) ) return "no video source on this placeable";
  return "should attach from the video";
}

export function detachFrom(placeable) {
  const key = registryKey(placeable);
  if ( !key ) return false;
  unanchored.delete(key);
  const controller = controllers.get(key);
  if ( !controller ) return false;
  trace("detach", key);
  controller.destroy();
  controllers.delete(key);
  return true;
}

export function detachAll() {
  for ( const controller of controllers.values() ) controller.destroy();
  controllers.clear();
  unanchored.clear();
  retireSurfaces();
  removeTicker();
}

function onTick() {
  const now = performance.now();
  for ( const controller of controllers.values() ) {
    try {
      controller.advance(now);
    } catch (err) {
      moduleWarn("controller tick failed", err);
    }
  }
}

function ensureTicker() {
  if ( tickerAttached || !canvas?.app?.ticker ) return;
  canvas.app.ticker.add(onTick, null, PIXI.UPDATE_PRIORITY.LOW);
  tickerAttached = true;
}

function removeTicker() {
  if ( !tickerAttached ) return;
  canvas?.app?.ticker?.remove(onTick, null);
  tickerAttached = false;
}

export function attachableNow() {
  return [
    ...(canvas?.tiles?.placeables ?? []),
    ...(canvas?.tokens?.placeables ?? []),
    ...currentSurfaces()
  ];
}

export function reattachAll() {
  const placeables = attachableNow();
  for ( const placeable of placeables ) {
    attachTo(placeable).catch(err => moduleWarn("reattach failed", err));
  }
}

export function reattachForAssets(keys) {
  if ( !keys?.size ) return;
  for ( const placeable of attachableNow() ) {
    if ( !keyCandidates(sourceOf(placeable)).some(key => keys.has(key)) ) continue;
    attachTo(placeable).catch(err => moduleWarn("reattach failed", err));
  }
}

export function commandPlaceable(placeable, action, payload = {}) {
  return controllerFor(placeable)?.command(action, payload) ?? false;
}

const REPLACES = {
  [ACTION.pause]: ["paused"],
  [ACTION.resume]: ["paused"],
  [ACTION.fadeIn]: ["fade"],
  [ACTION.fadeOut]: ["fade"],
  [ACTION.play]: ["paused", "fade", "reversed"],
  [ACTION.restart]: ["paused", "fade", "reversed"]
};
const newestCommands = new Map();

function replacedBy(action, payload) {
  if ( action === ACTION.reverse ) return (typeof payload?.reversed === "boolean") ? ["reversed"] : [];
  return REPLACES[action] ?? [];
}

const isNewer = (a, b) => !b || (a.at > b.at) || ((a.at === b.at) && (a.by > b.by));

function outdated(placeable, { action, payload, at, by }) {
  if ( (action === ACTION.play) || (action === ACTION.restart) ) return false;
  const newest = newestCommands.get(registryKey(placeable));
  return replacedBy(action, payload).some(kind => !isNewer({ at, by }, newest?.[kind]));
}

function noteCommand(placeable, { action, payload, at, by }) {
  const key = registryKey(placeable);
  const newest = newestCommands.get(key) ?? { at: 0 };
  newest.at = Math.max(newest.at, Number(at) || 0);
  for ( const kind of replacedBy(action, payload) ) {
    if ( isNewer({ at, by }, newest[kind]) ) newest[kind] = { at, by };
  }
  newestCommands.delete(key);
  newestCommands.set(key, newest);
  if ( newestCommands.size > 500 ) newestCommands.delete(newestCommands.keys().next().value);
}

// run locally first since Foundry merges rapid writes
export async function issueCommand(placeable, action, payload = {}) {
  const doc = placeable?.document;
  if ( !doc ) return false;

  const applied = commandPlaceable(placeable, action, payload);
  if ( !game.user.isGM ) return applied;

  const next = {
    action,
    payload,
    at: Math.max(Date.now(), (newestCommands.get(registryKey(placeable))?.at ?? 0) + 1),
    by: game.user.id
  };
  noteCommand(placeable, next);
  try {
    await writeState(placeable, next);
  } catch (err) {
    moduleWarn("could not broadcast the command", err);
  }
  return applied;
}

// Repeated command arrives as only its new time
function wholeState(changes, placeable) {
  if ( !(Number(changes?.at) > 0) ) return changes ?? {};
  const stored = placeable.isSurface ? placeable.state : placeable.document.getFlag(MODULE_ID, FLAGS.state);
  return { ...stored, ...changes };
}

const onTheWay = new Map();

function knownState(placeable) {
  const stored = placeable.isSurface ? placeable.state : placeable.document.getFlag(MODULE_ID, FLAGS.state);
  return onTheWay.get(registryKey(placeable)) ?? stored ?? {};
}

// isUndo keeps core from recording the write for Ctrl+Z
function writeState(placeable, state) {
  const key = registryKey(placeable);
  const known = { ...knownState(placeable), ...state };
  onTheWay.set(key, known);
  const write = placeable.isSurface
    ? placeable.saveState(state)
    : placeable.document.update({ [`flags.${MODULE_ID}.${FLAGS.state}`]: state }, { render: false, isUndo: true, diff: false });
  return Promise.race([write, new Promise(resolve => setTimeout(resolve, 30000))])
    .finally(() => { if ( onTheWay.get(key) === known ) onTheWay.delete(key); });
}

const ranCommands = new Set();
function alreadyRan(doc, state) {
  const id = `${doc.uuid ?? doc.id}:${state.by}:${state.at}`;
  if ( ranCommands.has(id) ) return true;
  ranCommands.add(id);
  if ( ranCommands.size > 500 ) ranCommands.delete(ranCommands.values().next().value);
  return false;
}

function rememberState(placeable, { loopId, idle, ended, startedClock, runPhase, paused, reversed, playhead, shown, loopClock, lockedAt, lockedRound, loopShift, fade } = {}) {
  if ( !game.user.isGM ) return;
  const doc = placeable?.document;
  if ( !doc ) return;

  const held = (!idle && !ended) ? (loopId ?? null) : null;
  const current = knownState(placeable);
  const run = currentRun();
  if ( ((current.loopId ?? null) === held)
    && ((current.run ?? null) === run)
    && ((current.idle ?? null) === !!idle)
    && ((current.ended ?? false) === (!idle && !!ended))
    && ((current.paused ?? false) === !!paused)
    && ((current.reversed ?? null) === (reversed ?? null))
    && ((current.fade?.dir ?? null) === (fade?.dir ?? null))
    && (Math.abs((Number(current.fade?.at) || 0) - (Number(fade?.at) || 0)) < 50)
    && (Math.abs((Number(current.startedClock) || 0) - (Number(startedClock) || 0)) < 50) ) return;

  // setFlag merges so missing keys keep the old command
  const next = {
    loopId: held,
    idle: !!idle,
    ended: !idle && !!ended,
    startedClock: Number(startedClock) || 0,
    runPhase: Number(runPhase) || 0,
    paused: !!paused,
    reversed: reversed ?? null,
    playhead: Number.isFinite(playhead) ? Number(playhead) : null,
    shown: Number.isFinite(shown) ? Number(shown) : null,
    loopClock: Number.isFinite(loopClock) ? Number(loopClock) : null,
    lockedAt: (held && Number.isFinite(lockedAt)) ? Number(lockedAt) : null,
    lockedRound: (held && Number.isFinite(lockedRound)) ? Number(lockedRound) : null,
    loopShift: (held && Number.isFinite(loopShift)) ? Number(loopShift) : null,
    fade: fade ?? null,
    run,
    action: null,
    payload: null,
    by: null,
    at: 0
  };
  writeState(placeable, next).catch(err => moduleWarn("could not record the animation state", err));
}

function bindType(type) {
  Hooks.on(`draw${type}`, placeable => {
    attachTo(placeable).catch(err => moduleWarn("attach failed", err));
  });

  Hooks.on(`refresh${type}`, placeable => {
    controllerFor(placeable)?.reassert();
    keepHidden(placeable);
  });

  Hooks.on(`destroy${type}`, placeable => {
    detachFrom(placeable);
  });
}

export function registerPlaceableHooks() {
  bindType("Tile");
  bindType("Token");

  // core copies playback flags during paste, duplication and token drops
  const fresh = doc => {
    if ( doc.getFlag?.(MODULE_ID, FLAGS.state) ) doc.updateSource({ [`flags.${MODULE_ID}.${FLAGS.state}`]: null });
  };
  Hooks.on("preCreateTile", fresh);
  Hooks.on("preCreateToken", fresh);
  Hooks.on("preCreateScene", scene => {
    for ( const doc of [...(scene.tiles ?? []), ...(scene.tokens ?? [])] ) fresh(doc);
    for ( const holder of [scene, ...(scene.levels ?? [])] ) {
      if ( holder.getFlag?.(MODULE_ID, FLAGS.sceneProfile)?.state ) holder.updateSource({ [`flags.${MODULE_ID}.${FLAGS.sceneProfile}.state`]: null });
    }
  });

  const onUpdate = (doc, changed, options, userId) => {
    const ours = changed?.flags?.[MODULE_ID];
    const placeable = doc.object;
    if ( !placeable ) return;
    if ( "hidden" in (changed ?? {}) ) controllerFor(placeable)?.visibilityChanged();

    if ( ours && (FLAGS.state in ours) && !("texture" in (changed ?? {})) ) {
      const state = wholeState(ours[FLAGS.state], placeable);
      if ( !state.action ) {
        const key = registryKey(placeable);
        if ( unanchored.has(key) && (Number(state.startedClock) > 0) ) attachTo(placeable).catch(err => moduleWarn("reattach failed", err));
        return;
      }
      if ( userId === game.user.id ) return;
      if ( alreadyRan(doc, state) || outdated(placeable, state) ) return;
      noteCommand(placeable, state);
      if ( commandPlaceable(placeable, state.action, state.payload ?? {}) ) return;
    }

    const touchesUs = ("texture" in (changed ?? {})) || !!ours;
    if ( !touchesUs ) return;
    trace("update triggered a reattach", Object.keys(changed ?? {}));
    attachTo(placeable).catch(err => moduleWarn("reattach failed", err));
  };

  Hooks.on("updateTile", onUpdate);
  Hooks.on("updateToken", onUpdate);

  Hooks.on("canvasTearDown", () => {
    trace("canvas tear down");
    detachAll();
  });
  Hooks.on("canvasReady", () => {
    for ( const placeable of attachableNow() ) {
      attachTo(placeable).catch(err => moduleWarn("attach on canvas ready failed", err));
    }
  });

  const onSurfaceUpdate = (doc, changed, options, userId) => {
    const ours = changed?.flags?.[MODULE_ID]?.[FLAGS.sceneProfile];
    const imageChanged = ("background" in (changed ?? {})) || ("foreground" in (changed ?? {}));
    if ( !imageChanged && !changed?.flags?.[MODULE_ID] ) return;
    const scene = (doc?.documentName === "Level") ? doc.parent : doc;
    if ( scene && (scene.id !== canvas?.scene?.id) ) return;

    const changedStates = (!imageChanged && ours && ("state" in ours)
      && (Object.keys(ours).length === 1)) ? (ours.state ?? {}) : null;

    for ( const surface of currentSurfaces() ) {
      if ( changedStates ) {
        const state = wholeState(changedStates[surface.kind], surface);
        if ( !state?.action ) {
          const key = registryKey(surface);
          if ( unanchored.has(key) && (Number(state?.startedClock) > 0) ) attachTo(surface).catch(err => moduleWarn("surface reattach failed", err));
          continue;
        }
        if ( userId === game.user.id ) continue;
        if ( outdated(surface, state) ) continue;
        noteCommand(surface, state);
        if ( commandPlaceable(surface, state.action, state.payload ?? {}) ) continue;
      }
      detachFrom(surface);
      attachTo(surface).catch(err => moduleWarn("surface reattach failed", err));
    }
  };

  Hooks.on("updateScene", onSurfaceUpdate);
  Hooks.on("updateLevel", onSurfaceUpdate);
}

export function actionsFor(placeable) {
  const controller = controllerFor(placeable);
  if ( !controller ) return null;
  const loop = controller.lockedLoop;
  return {
    idle: controller.idle,
    loopId: loop?.id ?? null,
    loopName: loop?.name ?? "",
    loopCount: controller.loops.length,
    paused: controller.paused,
    reversed: controller.reversed,
    ended: controller.ended,
    canContinue: controller.canContinue,
    canReverse: controller.isBaked,
    fadedOut: controller.fadedOut,
    actions: ACTION
  };
}

export function restart(placeable) {
  return issueCommand(placeable, ACTION.restart);
}

export function goToLoop(placeable, loopId) {
  return issueCommand(placeable, ACTION.goto, { loopId });
}

export function continuePlayback(placeable) {
  return issueCommand(placeable, ACTION.continue);
}
