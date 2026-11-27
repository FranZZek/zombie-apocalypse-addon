// Zombie Apocalypse - Breaker AI (+ hordes in horde.js)
// Breakers (family "zapoc_breaker") chase the nearest survival player. When they walk into a wall:
//   1) jump over it if it is only 1-2 blocks high and there is room on top
//   2) otherwise tunnel through it (2 wide, body height), a few blocks per cycle
//   3) they never break the floor, except to lower themselves when the target is 2+ blocks below
import { world, system, GameMode, EntityDamageCause, EquipmentSlot } from "@minecraft/server";
import "./horde.js";   // hordes: zombies gather in groups (see horde.js)
import "./packs.js";   // solo vs pack spawning
import { BLADE_BONUS } from "./gear.js";   // spawn weapons/armor + sword/axe style (gear.js)

const CYCLE = 5;           // ticks between checks (0.25 s)
const SEE_RANGE = 48;      // blocks
const MAX_BREAKS = 4;      // blocks broken per cycle
const JUMP_COOLDOWN = 20;  // ticks
const STUCK_SPEED = 0.05;  // horizontal speed below this = blocked

// Blocks that players can never break in survival (+ technical blocks)
const DENY = new Set([
  "bedrock", "barrier", "border_block", "allow", "deny", "command_block", "repeating_command_block",
  "chain_command_block", "structure_block", "jigsaw", "reinforced_deepslate", "end_portal",
  "end_portal_frame", "end_gateway", "portal", "moving_block", "invisible_bedrock", "unknown",
  "info_update", "info_update2", "reserved6", "client_request_placeholder_block",
  "piston_arm_collision", "sticky_piston_arm_collision", "netherreactor", "camera", "item_frame_placeholder",
]);
const PASSABLE = /grass|flower|fern|sapling|vine|torch|carpet|snow_layer|sign|button|rail|web|bush|mushroom|sugar_cane|lever|pressure_plate|redstone_wire|banner|tulip|dandelion|poppy|allium|orchid|cornflower|lily|kelp|seagrass|coral_fan|wheat|carrots|potatoes|beetroot|fire|torchflower|pitcher|roots|spore_blossom|hanging_roots|tripwire|structure_void|light_block|moss_carpet|pale_hanging_moss|leaf_litter|wildflowers|firefly_bush|short_dry_grass|tall_dry_grass|cactus_flower/;

const jumpAt = new Map(); // entity id -> tick of last jump
let tick = 0;

const id = (b) => b.typeId.replace("minecraft:", "");
const isPassable = (b) => !b || b.isAir || b.isLiquid || PASSABLE.test(id(b));
const isBreakable = (b) => !isPassable(b) && !DENY.has(id(b)) && !id(b).startsWith("light_block");

function blockAt(dim, x, y, z) {
  try { return dim.getBlock({ x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }); } catch { return undefined; }
}

function nearestTarget(e) {
  let best, bestD = SEE_RANGE * SEE_RANGE;
  for (const p of e.dimension.getPlayers({ location: e.location, maxDistance: SEE_RANGE })) {
    const gm = p.getGameMode();
    if (gm === GameMode.Creative || gm === GameMode.Spectator) continue;
    const dx = p.location.x - e.location.x, dy = p.location.y - e.location.y, dz = p.location.z - e.location.z;
    const d = dx * dx + dy * dy + dz * dz;
    if (d < bestD) { bestD = d; best = p; }
  }
  return best;
}

function destroy(dim, b) {
  const l = b.location;
  try { dim.runCommand(`setblock ${l.x} ${l.y} ${l.z} air destroy`); return true; } catch { return false; }
}

function handle(e) {
  const dim = e.dimension;
  const t = nearestTarget(e);
  if (!t) return;
  const loc = e.location;
  let dx = t.location.x - loc.x, dz = t.location.z - loc.z;
  const hDist = Math.hypot(dx, dz);
  const dy = t.location.y - loc.y;
  if (hDist < 0.001) return;
  dx /= hDist; dz /= hDist;

  const v = e.getVelocity();
  if (Math.hypot(v.x, v.z) > STUCK_SPEED && dy > -2) return;   // moving freely, nothing to do
  if (!e.isOnGround) return;

  const scale = e.getComponent("minecraft:scale")?.value ?? 1;
  const H = Math.max(2, Math.ceil(1.9 * scale));               // body height in blocks
  const half = 0.3 * scale;
  const feet = Math.floor(loc.y + 0.01);
  const fx = loc.x + dx * (half + 0.6), fz = loc.z + dz * (half + 0.6);
  // columns across the front (about 2 wide for adults)
  const px = -dz, pz = dx;
  const cols = [];
  const offs = scale >= 2 ? [-0.5, 0.5] : [0];
  for (const o of offs) {
    const x = Math.floor(fx + px * o), z = Math.floor(fz + pz * o);
    if (!cols.some((c) => c.x === x && c.z === z)) cols.push({ x, z });
  }

  // ---- 1. dig down: target is 2+ blocks below and we are (nearly) on top of it ----
  if (dy <= -2 && hDist <= 4) {
    const b = blockAt(dim, loc.x, feet - 1, loc.z);
    if (b && isBreakable(b)) { destroy(dim, b); return; }
  }

  if (hDist < 2.5) return;                                      // close enough to melee

  // ---- obstacle scan in front, levels feet .. feet+H-1 ----
  const solidAt = (c, lvl) => isBreakable(blockAt(dim, c.x, feet + lvl, c.z)) || (!isPassable(blockAt(dim, c.x, feet + lvl, c.z)));
  let blocked = false, topSolid = -1;
  for (const c of cols) for (let l = 0; l < H; l++) if (solidAt(c, l)) { blocked = true; if (l > topSolid) topSolid = l; }
  if (!blocked) return;

  // ---- 2. try jumping: obstacle only in lowest 2 levels and headroom above it ----
  const last = jumpAt.get(e.id) ?? -999;
  if (topSolid <= 1 && tick - last >= JUMP_COOLDOWN) {
    let room = true;
    for (const c of cols) for (let l = topSolid + 1; l <= topSolid + H; l++) if (solidAt(c, l)) room = false;
    if (room) {
      const vy = topSolid === 0 ? 0.5 : 0.68;
      e.applyImpulse({ x: dx * 0.28, y: vy, z: dz * 0.28 });
      jumpAt.set(e.id, tick);
      return;
    }
  }

  // ---- 3. tunnel: break the front slice (never the floor, level feet-1 is untouched) ----
  if (world.gameRules.mobGriefing === false) return;
  let n = 0;
  for (let l = 0; l < H && n < MAX_BREAKS; l++) {
    for (const c of cols) {
      if (n >= MAX_BREAKS) break;
      const b = blockAt(dim, c.x, feet + l, c.z);
      if (b && isBreakable(b) && destroy(dim, b)) n++;
    }
  }
}

system.runInterval(() => {
  tick += CYCLE;
  for (const dimId of ["overworld", "nether", "the_end"]) {
    let list;
    try { list = world.getDimension(dimId).getEntities({ families: ["zapoc_breaker"] }); } catch { continue; }
    for (const e of list) {
      try { if (e.isValid) handle(e); } catch { /* chunk unloaded etc. */ }
    }
  }
}, CYCLE);



// ============================================================================
// Frostbite zombies (zm:frostbite_*): freezing damage on hit, like powder snow
// ============================================================================
// Tuning. Vanilla powder snow does 1 freezing damage every 2 s once fully frozen, 5 vs. freeze-vulnerable mobs.
const FROST = {
  PREFIX: "zm:frostbite_",
  FREEZE_TICKS_PER_HIT: 140,   // freezing time added per hit (7 s)
  FREEZE_TICKS_MAX: 300,       // cap on stacked freezing time (15 s)
  DAMAGE_INTERVAL: 40,         // ticks between freezing damage ticks (2 s, vanilla)
  DAMAGE: 1,                   // freezing damage per tick (half a heart)
  DAMAGE_VULNERABLE: 5,        // vs. blaze / magma cube / strider (vanilla)
  LEATHER_IMMUNITY: true,      // wearing any leather armour piece blocks the freezing (vanilla powder snow behaviour)
  CYCLE: 10,                   // ticks between freezing updates
};
const FREEZE_VULNERABLE = new Set(["minecraft:blaze", "minecraft:magma_cube", "minecraft:strider"]);
const LEATHER = new Set(["minecraft:leather_helmet", "minecraft:leather_chestplate", "minecraft:leather_leggings", "minecraft:leather_boots"]);
const frozen = new Map(); // entity id -> { entity, left, acc }

function wearsLeather(e) {
  try {
    const eq = e.getComponent("minecraft:equippable");
    if (!eq) return false;
    for (const slot of [EquipmentSlot.Head, EquipmentSlot.Chest, EquipmentSlot.Legs, EquipmentSlot.Feet]) {
      const it = eq.getEquipment(slot);
      if (it && LEATHER.has(it.typeId)) return true;
    }
  } catch { /* not an equipment holder */ }
  return false;
}

world.afterEvents.entityHurt.subscribe((ev) => {
  try {
    const src = ev.damageSource;
    if (src.cause !== EntityDamageCause.entityAttack) return;
    const attacker = src.damagingEntity;
    if (!attacker || !attacker.typeId.startsWith(FROST.PREFIX)) return;
    const victim = ev.hurtEntity;
    if (!victim || victim.typeId.startsWith(FROST.PREFIX)) return;      // frostbite zombies never freeze each other
    if (FROST.LEATHER_IMMUNITY && wearsLeather(victim)) return;
    const s = frozen.get(victim.id) ?? { entity: victim, left: 0, acc: 0 };
    s.entity = victim;
    s.left = Math.min(FROST.FREEZE_TICKS_MAX, s.left + FROST.FREEZE_TICKS_PER_HIT);
    frozen.set(victim.id, s);
  } catch { /* entity removed */ }
});

system.runInterval(() => {
  for (const [id, s] of frozen) {
    const e = s.entity;
    if (!e || !e.isValid || s.left <= 0) { frozen.delete(id); continue; }
    s.left -= FROST.CYCLE;
    s.acc += FROST.CYCLE;
    if (s.acc >= FROST.DAMAGE_INTERVAL) {
      s.acc = 0;
      try {
        e.applyDamage(FREEZE_VULNERABLE.has(e.typeId) ? FROST.DAMAGE_VULNERABLE : FROST.DAMAGE,
                      { cause: EntityDamageCause.freezing });
      } catch { frozen.delete(id); }
    }
  }
}, FROST.CYCLE);


// ============================================================================
// Climber zombies: climb walls toward the player
// ============================================================================
// Climbers (zm:climber_zombie / husk_climber / drowned_climber / frostbite_climber) chase the nearest survival
// player. When they walk into a wall that is in the way, they stick to it and climb it like a spider, then step
// over the top edge. They do nothing special in the open or when the player is well below them.
const CLIMB = {
  TYPES: ["zm:climber_zombie", "zm:husk_climber", "zm:drowned_climber", "zm:frostbite_climber"],
  RANGE: 35,          // blocks; same as their targeting radius
  SPEED: 0.19,        // upward blocks per tick (spider ~0.2, ladder 0.15)
  PUSH: 0.05,         // sideways push into the wall to stay attached
  LEDGE_PUSH: 0.16,   // forward push when cresting the top
  MAX_BELOW: -2.5,    // don't climb if the target is more than this far below (dy)
  GRACE: 6,           // ticks to keep "crest" assist active after leaving the wall
};
const climbState = new Map(); // entity id -> tick last on wall
let climbTick = 0;

function solidAtPoint(dim, x, y, z) {
  const b = blockAt(dim, x, y, z);
  return !!b && !isPassable(b);
}

function climbHandle(e) {
  const t = nearestTarget(e);
  if (!t) return;
  const loc = e.location;
  let dx = t.location.x - loc.x, dz = t.location.z - loc.z;
  const dy = t.location.y - loc.y;
  const hDist = Math.hypot(dx, dz);
  if (hDist > CLIMB.RANGE || hDist < 0.8 || dy < CLIMB.MAX_BELOW) return;
  dx /= hDist; dz /= hDist;

  const scale = e.getComponent("minecraft:scale")?.value ?? 1;
  const reach = 0.3 * scale + 0.35;
  const dim = e.dimension;
  const feet = Math.floor(loc.y + 0.01);

  // Probe the block(s) in front: along the target direction, and along each axis separately (diagonal approaches)
  const sx = Math.sign(dx) || 0, sz = Math.sign(dz) || 0;
  const probes = [
    { dx, dz },
    ...(Math.abs(dx) > 0.2 ? [{ dx: sx, dz: 0 }] : []),
    ...(Math.abs(dz) > 0.2 ? [{ dx: 0, dz: sz }] : []),
  ];
  let wall;
  for (const p of probes) {
    const px = loc.x + p.dx * reach, pz = loc.z + p.dz * reach;
    // the wall must block the body: feet level or head level, not only a 1-block step
    if (solidAtPoint(dim, px, feet + 1, pz) || (solidAtPoint(dim, px, feet, pz) && solidAtPoint(dim, px, feet + 2, pz))) {
      wall = p; break;
    }
    // a hanging climber (in the air) keeps hold of any solid block at body height
    if (!e.isOnGround && (solidAtPoint(dim, px, feet, pz) || solidAtPoint(dim, px, feet + 1, pz))) { wall = p; break; }
  }

  if (wall) {
    // Stick to the wall and move up. Overwrite vertical velocity each tick so gravity can't pull it off.
    climbState.set(e.id, climbTick);
    e.clearVelocity();
    e.applyImpulse({ x: wall.dx * CLIMB.PUSH, y: CLIMB.SPEED, z: wall.dz * CLIMB.PUSH });
    return;
  }

  // Cresting: just left the wall in mid-air -> nudge forward onto the ledge so it doesn't slide back down
  const last = climbState.get(e.id);
  if (last !== undefined && climbTick - last <= CLIMB.GRACE && !e.isOnGround) {
    const v = e.getVelocity();
    e.applyImpulse({ x: dx * CLIMB.LEDGE_PUSH - v.x * 0.5, y: Math.max(0, 0.12 - v.y), z: dz * CLIMB.LEDGE_PUSH - v.z * 0.5 });
  } else if (last !== undefined && climbTick - last > CLIMB.GRACE) {
    climbState.delete(e.id);
  }
}

system.runInterval(() => {
  climbTick += 1;
  for (const dimId of ["overworld", "nether", "the_end"]) {
    let dim;
    try { dim = world.getDimension(dimId); } catch { continue; }
    for (const type of CLIMB.TYPES) {
      let list;
      try { list = dim.getEntities({ type }); } catch { continue; }
      for (const e of list) {
        try { if (e.isValid) climbHandle(e); } catch { /* chunk unloaded etc. */ }
      }
    }
  }
}, 1);


// ============================================================================
// Flying zombies: swoop attacks in the air, land and walk-attack in specific situations
// ============================================================================
// Types: zm:flying_zombie / husk_flying / frostbite_flying / drowned_flying
// Each has two component groups (see entities/*.json): "zm:fly_mode" and "zm:walk_mode".
// This script decides which one is active (via the zm:set_fly / zm:set_walk events) and performs the
// air attack: approach -> dive at the target -> hit -> pull back up -> repeat.
//
// WALK (land and fight on foot) when:
//   * there is a low ceiling over the zombie (caves, tunnels, houses, dense trees), OR
//   * the target is standing on the ground right next to it and the ground is close below (it swooped down)
// FLY (take off) when:
//   * the target gets away (far), is well above it, swimming or gliding, OR
//   * it is stuck walking (blocked by terrain) and has open sky above
// All the numbers below are meant to be tuned.
const FLYZ = {
  TYPES: {
    "zm:flying_zombie":    { damage: 3 },
    "zm:husk_flying":      { damage: 4, effect: "hunger",   seconds: 30 },
    "zm:frostbite_flying": { damage: 4, effect: "slowness", seconds: 5 },
    "zm:drowned_flying":   { damage: 3, effect: "poison",   seconds: 10 },
  },
  // --- mode switching ---
  MODE_CYCLE: 10,        // ticks between mode checks
  MIN_MODE_TICKS: 40,    // minimum time in a mode before it may switch again (stops flip-flopping)
  HEADROOM: 3,           // free blocks needed above the head to fly; fewer = low ceiling = walk
  LAND_RANGE: 3.5,       // fly -> walk when a grounded target is this close (horizontal)...
  LAND_MAX_GROUND: 3,    // ...and the ground is at most this many blocks below the zombie
  TAKEOFF_RANGE: 9,      // walk -> fly when the target is further than this (horizontal)
  TAKEOFF_ABOVE: 3,      // walk -> fly when the target is this many blocks higher
  STUCK_TICKS: 40,       // walking this long without moving while the target is 3-14 blocks away -> take off
  // --- air attack ---
  DIVE_RANGE: 12,        // start a dive when the target is within this horizontal distance
  DIVE_SPEED: 0.5,       // blocks per tick while diving
  DIVE_MAX_TICKS: 40,    // give up a dive after this long
  CRUISE_ABOVE: 5,       // altitude to approach at, relative to the target's feet
  HIT_REACH: 2.2,        // 3D distance (body centre to body centre) at which a hit lands
  ATTACK_COOLDOWN: 20,   // ticks between hits
  RETREAT_TICKS: 22,     // pull up and away after a hit
  SWOOP_COOLDOWN: 30,    // pause after a retreat before the next dive
  KNOCKBACK: 0.5,
};
const flyState = new Map();   // entity id -> { mode, since, phase, until, cool, lastAttack, stuck }
const flyLastHit = new Map(); // entity id -> tick of last hit by the native melee attack
let flyTick = 0;

world.afterEvents.entityHurt.subscribe((ev) => {
  try {
    const a = ev.damageSource.damagingEntity;
    if (a && FLYZ.TYPES[a.typeId]) flyLastHit.set(a.id, flyTick);
  } catch { /* entity removed */ }
});

function flyTargetOf(e) {
  try { const t = e.target; if (t && t.isValid) return t; } catch { /* property not available */ }
  return nearestTarget(e);
}

function lowCeiling(dim, loc) {
  const feet = Math.floor(loc.y + 0.01);
  for (let l = 2; l < 2 + FLYZ.HEADROOM; l++) if (solidAtPoint(dim, loc.x, feet + l, loc.z)) return true;
  return false;
}

function groundBelow(dim, loc, maxDrop) {
  const feet = Math.floor(loc.y + 0.01);
  for (let l = 0; l <= maxDrop; l++) if (solidAtPoint(dim, loc.x, feet - 1 - l, loc.z)) return true;
  return false;
}

function setFlyMode(e, s, mode) {
  try { e.triggerEvent(mode === "walk" ? "zm:set_walk" : "zm:set_fly"); } catch { return; }
  try { e.removeTag(mode === "walk" ? "zapoc_fly" : "zapoc_walk"); e.addTag(mode === "walk" ? "zapoc_walk" : "zapoc_fly"); } catch { /* ignore */ }
  s.mode = mode; s.since = flyTick; s.phase = "cruise"; s.stuck = 0;
  if (mode === "fly") { try { e.applyImpulse({ x: 0, y: 0.45, z: 0 }); } catch { /* ignore */ } }
}

function flyEvalMode(e, s, t) {
  if (flyTick - s.since < FLYZ.MIN_MODE_TICKS) return;
  const dim = e.dimension, loc = e.location;
  const low = lowCeiling(dim, loc);
  if (!t) {                                           // nothing to fight: stay on foot only while roofed in
    if (s.mode === "fly" && low && e.isOnGround) setFlyMode(e, s, "walk");
    else if (s.mode === "walk" && !low) setFlyMode(e, s, "fly");
    return;
  }
  const dx = t.location.x - loc.x, dz = t.location.z - loc.z, dy = t.location.y - loc.y;
  const hDist = Math.hypot(dx, dz);
  let tGround = false, tWet = false, tGlide = false;
  try { tGround = t.isOnGround === true; tWet = t.isInWater === true; tGlide = t.isGliding === true; } catch { /* ignore */ }

  if (s.mode === "fly") {
    const closeOnFoot = tGround && !tWet && hDist <= FLYZ.LAND_RANGE && dy > -3 && dy < 2.5 && groundBelow(dim, loc, FLYZ.LAND_MAX_GROUND);
    if (low || closeOnFoot) setFlyMode(e, s, "walk");
  } else {
    const v = e.getVelocity();
    if (Math.hypot(v.x, v.z) < 0.03 && hDist > 3 && hDist < 14) s.stuck += FLYZ.MODE_CYCLE; else s.stuck = 0;
    const leave = hDist > FLYZ.TAKEOFF_RANGE || dy > FLYZ.TAKEOFF_ABOVE || tWet || tGlide || s.stuck >= FLYZ.STUCK_TICKS;
    if (leave && !low) setFlyMode(e, s, "fly");
  }
}

function flyDoHit(e, t, cfg) {
  try {
    let bonus = 0;
    try { if (e.getProperty("zm:blade") === true) bonus = BLADE_BONUS; } catch { /* ignore */ }   // sword/axe style
    t.applyDamage(cfg.damage + bonus, { cause: EntityDamageCause.entityAttack, damagingEntity: e });
  } catch { return; }
  if (cfg.effect) { try { t.addEffect(cfg.effect, cfg.seconds * 20, { amplifier: 0 }); } catch { /* ignore */ } }
  try {
    const dx = t.location.x - e.location.x, dz = t.location.z - e.location.z, h = Math.hypot(dx, dz) || 1;
    t.applyKnockback({ x: (dx / h) * FLYZ.KNOCKBACK, z: (dz / h) * FLYZ.KNOCKBACK }, 0.25);
  } catch { /* knockback signature differs on some versions */ }
}

function flyCombat(e, s, t, cfg) {
  const loc = e.location, tl = t.location;
  const cx = loc.x, cy = loc.y + 0.95, cz = loc.z;
  const tx = tl.x, ty = tl.y + 0.9, tz = tl.z;
  const dx = tx - cx, dy = ty - cy, dz = tz - cz;
  const d3 = Math.hypot(dx, dy, dz) || 0.001;
  const hDist = Math.hypot(dx, dz);

  // a hit made by the native melee attack also starts the pull-back
  const nativeHit = flyLastHit.get(e.id);
  if (nativeHit !== undefined && flyTick - nativeHit <= 2 && s.phase !== "retreat") {
    s.phase = "retreat"; s.until = flyTick + FLYZ.RETREAT_TICKS; s.lastAttack = flyTick;
  }

  if (s.phase === "retreat") {
    if (flyTick >= s.until) { s.phase = "cruise"; s.cool = flyTick + FLYZ.SWOOP_COOLDOWN; return; }
    const h = hDist || 1;
    e.clearVelocity();
    e.applyImpulse({ x: -(dx / h) * 0.18, y: 0.32, z: -(dz / h) * 0.18 });
    return;
  }

  // landing a hit (reach check is on 3D distance, so hovering above the target no longer misses)
  if (d3 <= FLYZ.HIT_REACH && flyTick - s.lastAttack >= FLYZ.ATTACK_COOLDOWN) {
    flyDoHit(e, t, cfg);
    s.lastAttack = flyTick; s.phase = "retreat"; s.until = flyTick + FLYZ.RETREAT_TICKS;
    return;
  }

  if (s.phase === "dive") {
    if (flyTick > s.until) { s.phase = "retreat"; s.until = flyTick + 10; return; }   // failed dive: back off
    try { e.setRotation({ x: 0, y: (Math.atan2(-dx, dz) * 180) / Math.PI }); } catch { /* ignore */ }
    e.clearVelocity();
    e.applyImpulse({ x: (dx / d3) * FLYZ.DIVE_SPEED, y: (dy / d3) * FLYZ.DIVE_SPEED, z: (dz / d3) * FLYZ.DIVE_SPEED });
    return;
  }

  // cruise: stay above the target while closing in, then start a dive
  if (hDist <= FLYZ.DIVE_RANGE && flyTick >= s.cool) { s.phase = "dive"; s.until = flyTick + FLYZ.DIVE_MAX_TICKS; return; }
  const wantY = tl.y + FLYZ.CRUISE_ABOVE;
  if (loc.y < wantY - 1) e.applyImpulse({ x: 0, y: 0.06, z: 0 });
  else if (loc.y > wantY + 3) e.applyImpulse({ x: 0, y: -0.04, z: 0 });
}

function flyHandle(e, cfg) {
  let s = flyState.get(e.id);
  if (!s) {
    s = { mode: e.hasTag("zapoc_walk") ? "walk" : "fly", since: flyTick - FLYZ.MIN_MODE_TICKS, phase: "cruise", until: 0, cool: 0, lastAttack: -999, stuck: 0 };
    flyState.set(e.id, s);
    if (!e.hasTag("zapoc_walk") && !e.hasTag("zapoc_fly")) setFlyMode(e, s, "fly");   // entities spawned before this update
  }
  s.seen = flyTick;
  // self-heal: a flyer that should be airborne but sits on the ground under open sky for 3 s is pushed back into fly mode
  if (s.mode === "fly") {
    s.grounded = e.isOnGround ? (s.grounded ?? 0) + 1 : 0;
    if (s.grounded >= 60 && !lowCeiling(e.dimension, e.location)) {
      s.grounded = 0;
      try { e.triggerEvent("zm:set_fly"); e.applyImpulse({ x: 0, y: 0.5, z: 0 }); } catch { /* ignore */ }
    }
  }
  const t = flyTarget(e);
  if (flyTick % FLYZ.MODE_CYCLE === 0) flyEvalMode(e, s, t);
  if (s.mode === "fly" && t) flyCombat(e, s, t, cfg);
}
const flyTarget = flyTargetOf;

system.runInterval(() => {
  flyTick += 1;
  for (const dimId of ["overworld", "nether", "the_end"]) {
    let dim;
    try { dim = world.getDimension(dimId); } catch { continue; }
    for (const type of Object.keys(FLYZ.TYPES)) {
      let list;
      try { list = dim.getEntities({ type }); } catch { continue; }
      for (const e of list) {
        try { if (e.isValid) flyHandle(e, FLYZ.TYPES[type]); } catch { /* chunk unloaded etc. */ }
      }
    }
  }
  if (flyTick % 200 === 0) {
    for (const [id, s] of flyState) if (flyTick - (s.seen ?? 0) > 400) { flyState.delete(id); flyLastHit.delete(id); }
  }
}, 1);


// Multiplier Zombie: on death, a 50% chance to split into two new Multiplier Zombies.
const MULTIPLIER_ZOMBIE = { type: "zm:multiplier_zombie", chance: 0.5 };
world.afterEvents.entityDie.subscribe((ev) => {
  const dead = ev.deadEntity;
  if (!dead || dead.typeId !== MULTIPLIER_ZOMBIE.type) return;
  if (Math.random() >= MULTIPLIER_ZOMBIE.chance) return;
  const dim = dead.dimension, loc = dead.location;
  for (const dx of [-0.45, 0.45]) {
    try { dim.spawnEntity(MULTIPLIER_ZOMBIE.type, { x: loc.x + dx, y: loc.y, z: loc.z }); }
    catch { /* blocked spawn position or entity cap */ }
  }
});
