// ============================================================================
// Zombie Apocalypse - Herd / swarm behaviour (no leaders, only quantity)
// ============================================================================
// Applies to EVERY zm: zombie: zombie, husk, drowned, frostbite, in all 9 variants
// (normal, speed, health, muscle, jumper, climber, breaker, boomer, flying), baby or adult,
// on the ground, swimming or flying.
//
// How it works (no zombie ever follows another zombie):
//   * every zombie counts how many zombies are around it (its "crowd size")
//   * it looks for the BIGGEST crowd within RALLY_RANGE (its own crowd included)
//   * it walks / swims / flies toward the CENTRE OF MASS of that crowd, not toward any one zombie
//   * smaller crowds therefore flow into bigger ones, merge, and a zombie that is already in the
//     crowd is pulled back whenever it drifts further than STAY_RADIUS from the centre, so groups
//     do not fall apart again (random strolling can't pull them apart)
//   * plain zombies that have a target are left to their normal AI so hunts are never slowed down;
//     as soon as the target is lost they go back to the herd
//   * SPECIAL-MOVE zombies (breaker, climber, jumper, boomer, flying, and (weapon attack styles removed))
//     keep a softer herd pull even while hunting, so they arrive with the group. The pull pauses while a move
//     is actually happening (mid-air, stuck at a wall, close to the target, flying in to dive).
// Zombies in a crowd of MIN_HORDE or more get the tag "zm_horde".
// All numbers are meant to be tuned.
import { world, system, GameMode, EquipmentSlot } from "@minecraft/server";

let cycleNo = 0;
export const HORDE = {
  ENABLED: true,
  CYCLE: 4,             // ticks between updates
  GROUP_RADIUS: 12,     // zombies this close (blocks) count as one crowd
  MAX_DY: 12,           // ... and must be within this height difference
  MIN_HORDE: 3,         // crowd size that gets the zm_horde tag
  RALLY_RANGE: 56,      // zombies look for a bigger crowd this far away
  STAY_RADIUS: 3.5,     // inside this distance of the crowd centre: no push needed
  PUSH_GROUND: 0.20,    // push per cycle, walking
  PUSH_WATER: 0.14,     // push per cycle, swimming
  PUSH_AIR: 0.16,       // push per cycle, flying
  PLAYER_CALM: 10,      // only used if e.target is unavailable: a player closer than this = "fighting"
  MAX_GROUP: 80,        // crowds at least this big stop attracting more (keeps the server light)
  MAX_PER_DIM: 600,     // safety cap on zombies processed per dimension per cycle
  SPECIAL_SCALE: 0.6,   // herd pull strength for special-move zombies while hunting (1 = same as idle)
  MOVE_SPEED: 0.05,     // special walkers slower than this are stuck at a wall (tunnelling / climbing): no pull
  // special-move zombies stop being pulled when their target is closer than this (horizontal blocks)
  NEAR: { basic: 5, leaper: 8, flyer: 15 },   // basic = breaker/climber, leaper = jumper/boomer
};

const DIMENSIONS = ["overworld", "nether", "the_end"];
const HAZARD = /fire|cactus|magma|campfire|sweet_berry|wither_rose|powder_snow|cobweb|web|lava/;
const stats = { zombies: 0, groups: 0, largest: 0 };

function blockAt(dim, x, y, z) {
  try { return dim.getBlock({ x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }); } catch { return undefined; }
}

function open(b) {
  if (!b) return false;
  if (b.isAir) return true;
  try { return !b.isLiquid && !b.isSolid && !HAZARD.test(b.typeId); } catch { return false; }
}

/** One step forward is safe for a walker: room to walk, solid ground, no lava, fire, cactus or magma. */
function safeStep(dim, loc, dx, dz) {
  const ax = loc.x + dx * 1.3, az = loc.z + dz * 1.3;
  const fy = Math.floor(loc.y + 0.01);
  if (!open(blockAt(dim, ax, fy, az)) || !open(blockAt(dim, ax, fy + 1, az))) return false;
  const g = blockAt(dim, ax, fy - 1, az);
  if (!g || g.isAir) return false;
  try { return !g.isLiquid && !HAZARD.test(g.typeId); } catch { return false; }
}

/** Is it hunting, and how far (horizontal) is the target? Falls back to "a player is close" when e.target isn't available. */
function huntInfo(e, dim) {
  const l = e.location;
  try {
    const t = e.target;
    if (t !== undefined) {
      if (t && t.isValid) return { hunting: true, dist: Math.hypot(t.location.x - l.x, t.location.z - l.z) };
      return { hunting: false, dist: 0 };
    }
  } catch { /* property not available */ }
  try {
    const ps = dim.getPlayers({ location: l, maxDistance: HORDE.PLAYER_CALM, excludeGameModes: [GameMode.Creative, GameMode.Spectator] });
    if (ps.length) {
      let d = Infinity;
      for (const p of ps) d = Math.min(d, Math.hypot(p.location.x - l.x, p.location.z - l.z));
      return { hunting: true, dist: d };
    }
  } catch { /* ignore */ }
  return { hunting: false, dist: 0 };
}

/** 0 = a plain zombie; otherwise the target distance under which a special-move zombie is left alone. */
function specialNear(e) {
  const id = e.typeId, N = HORDE.NEAR;
  let near = 0;
  if (e.hasTag("zapoc_fly") || /flying/.test(id)) near = Math.max(near, N.flyer);
  if (/jumper|boomer/.test(id)) near = Math.max(near, N.leaper);
  if (/breaker|climber/.test(id)) near = Math.max(near, N.basic);
  return near;
}

function updateTag(e, size) {
  if (size >= HORDE.MIN_HORDE) { if (!e.hasTag("zm_horde")) e.addTag("zm_horde"); }
  else if (e.hasTag("zm_horde")) e.removeTag("zm_horde");
}

function inWater(e) {
  try { return e.isInWater || e.isSwimming; } catch { return false; }
}

function processDimension(dim) {
  let list;
  try { list = dim.getEntities({ families: ["zombie"] }); } catch { return; }

  // 1) collect zm: zombies into a spatial grid (cell = GROUP_RADIUS)
  const R = HORDE.GROUP_RADIUS, R2 = R * R;
  const grid = new Map();
  const zs = [];
  for (const e of list) {
    if (zs.length >= HORDE.MAX_PER_DIM) break;
    try {
      if (!e.isValid || !e.typeId.startsWith("zm:")) continue;
      const l = e.location;
      const z = { e, id: e.id, x: l.x, y: l.y, z: l.z, size: 0, cx: 0, cy: 0, cz: 0 };
      zs.push(z);
      const k = Math.floor(z.x / R) + "," + Math.floor(z.z / R);
      const c = grid.get(k);
      if (c) c.push(z); else grid.set(k, [z]);
    } catch { /* chunk unloaded etc. */ }
  }
  if (!zs.length) return;

  // 2) crowd size + centre of mass of every zombie's surroundings (itself included)
  for (const a of zs) {
    const cx = Math.floor(a.x / R), cz = Math.floor(a.z / R);
    let sx = 0, sy = 0, sz = 0, n = 0;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const c = grid.get((cx + i) + "," + (cz + j));
      if (!c) continue;
      for (const b of c) {
        const dx = a.x - b.x, dz = a.z - b.z;
        if (dx * dx + dz * dz <= R2 && Math.abs(a.y - b.y) <= HORDE.MAX_DY) { n++; sx += b.x; sy += b.y; sz += b.z; }
      }
    }
    a.size = n; a.cx = sx / n; a.cy = sy / n; a.cz = sz / n;
    stats.largest = Math.max(stats.largest, n);
    if (n >= HORDE.MIN_HORDE) stats.groups += 1 / n;
  }
  stats.zombies += zs.length;

  // 3) tag + herding
  const span = Math.ceil(HORDE.RALLY_RANGE / R);
  const rally2 = HORDE.RALLY_RANGE * HORDE.RALLY_RANGE;
  for (const a of zs) {
    try {
      if (!a.e.isValid) continue;
      updateTag(a.e, a.size);
      if (a.size >= HORDE.MAX_GROUP) continue;      // already part of a huge crowd
      // hunting: plain zombies keep their normal AI; special-move zombies keep a softer pull between moves
      let scale = 1;
      const hunt = huntInfo(a.e, dim);
      if (hunt.hunting) {
        const near = specialNear(a.e);
        if (!near || hunt.dist <= near) continue;    // plain hunter, or close enough to do its move
        scale = HORDE.SPECIAL_SCALE;
        if (!a.e.hasTag("zapoc_fly")) {              // walkers/swimmers: not while stuck at a wall (tunnelling, climbing)
          const v = a.e.getVelocity();
          if (Math.hypot(v.x, v.z) < HORDE.MOVE_SPEED) continue;
        }
      }

      // pick the crowd to belong to: the biggest one in range (own crowd counts).
      // Equal size: the crowd whose zombie has the lower id wins, so two equal crowds merge instead of swapping places.
      let best = a, bestD2 = 0;
      const gx = Math.floor(a.x / R), gz = Math.floor(a.z / R);
      for (let i = -span; i <= span; i++) for (let j = -span; j <= span; j++) {
        const c = grid.get((gx + i) + "," + (gz + j));
        if (!c) continue;
        for (const b of c) {
          if (b === a || b.size >= HORDE.MAX_GROUP) continue;
          if (!(b.size > best.size || (b.size === best.size && b.id < best.id))) continue;
          const dx = b.x - a.x, dz = b.z - a.z, d2 = dx * dx + dz * dz;
          if (d2 > rally2 || Math.abs(b.y - a.y) > HORDE.MAX_DY * 2) continue;
          best = b; bestD2 = d2;
        }
      }
      if (best.size < 2 && best === a) continue;     // alone and nobody in range: nothing to join

      // go to the CENTRE OF MASS of that crowd (not to a zombie)
      const tx = best.cx - a.x, tz = best.cz - a.z;
      const dist = Math.hypot(tx, tz);
      if (dist <= HORDE.STAY_RADIUS) continue;       // already in the middle of the crowd
      const dx = tx / dist, dz = tz / dist;

      if (a.e.hasTag("zapoc_fly") ) {                // flying variants: 3D push toward the crowd
        const dy = Math.max(-1, Math.min(1, (best.cy - a.y) / 6));
        a.e.applyImpulse({ x: dx * HORDE.PUSH_AIR * scale, y: dy * HORDE.PUSH_AIR * 0.5 * scale, z: dz * HORDE.PUSH_AIR * scale });
      } else if (inWater(a.e)) {                     // swimming drowned / any zombie in water
        const dy = Math.max(-1, Math.min(1, (best.cy - a.y) / 6));
        a.e.applyImpulse({ x: dx * HORDE.PUSH_WATER * scale, y: dy * HORDE.PUSH_WATER * 0.4 * scale, z: dz * HORDE.PUSH_WATER * scale });
      } else if (a.e.isOnGround) {                   // walkers
        if (safeStep(dim, a.e.location, dx, dz)) a.e.applyImpulse({ x: dx * HORDE.PUSH_GROUND * scale, y: 0, z: dz * HORDE.PUSH_GROUND * scale });
      }
    } catch { /* entity removed mid-cycle */ }
  }
}

if (HORDE.ENABLED) {
  system.runInterval(() => {
    if (world.getAllPlayers().length === 0) return;
    cycleNo++;
    stats.zombies = 0; stats.groups = 0; stats.largest = 0;
    for (const dimId of DIMENSIONS) {
      let dim;
      try { dim = world.getDimension(dimId); } catch { continue; }
      processDimension(dim);
    }
  }, HORDE.CYCLE);

  // /scriptevent zm:horde  -> shows what the horde system sees right now
  system.afterEvents.scriptEventReceive.subscribe((ev) => {
    if (ev.id !== "zm:horde") return;
    const p = ev.sourceEntity;
    if (p && p.typeId === "minecraft:player") {
      p.sendMessage(`§6[Horde] §fzombies loaded: ${stats.zombies}, groups: ${Math.round(stats.groups)}, largest group: ${stats.largest}`);
    }
  });
}
