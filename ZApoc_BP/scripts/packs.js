// Zombie Apocalypse - solo vs pack spawning.
// Spawn rules spawn ONE zombie at a time (herd 1-1). Each natural spawn then rolls:
//   LONE_CHANCE  -> stays alone (a wanderer)
//   otherwise    -> pulls a pack of 3-12 around it (SMALL / MEDIUM / HORDE sizes), mixed variants of its family.
// The herd system (horde.js) then makes the groups gather by numbers, no leaders.
import { world, system } from "@minecraft/server";

export const PACKS = {
  ENABLED: true,
  LONE_CHANCE: 0.35,                                // 35% of spawns are alone
  SIZES: [ [3, 5, 0.50], [6, 8, 0.35], [9, 12, 0.15] ], // [min, max, chance] among pack spawns
  SAME_TYPE_CHANCE: 0.65,                           // pack member is same type as the spawner, else random variant of its family
  RADIUS: 5,
  MANUAL_PLAYER_DIST: 20,                           // spawned this close to a player = egg/command, not natural: no pack
  MAX_NEARBY: 40,                                   // no new pack if this many zombies already within 24 blocks
};
const VARIANTS = ["normal","speed","health","muscle","jumper","climber","breaker","boomer","flying","multiplier"];
const mine = new Set();

function familyOf(id) {
  const n = id.slice(3);
  const m = n.match(/^(husk|drowned|frostbite)_/);
  return m ? m[1] : null; // null = plain zombie ("normal_zombie")
}
function variantId(fam, v) { return fam ? `zm:${fam}_${v}` : `zm:${v}_zombie`; }
function pickSize() {
  let r = Math.random();
  for (const [a, b, p] of PACKS.SIZES) { if (r < p) return a + Math.floor(Math.random() * (b - a + 1)); r -= p; }
  return 3;
}
function spot(dim, c, flying, water) {
  for (let t = 0; t < 8; t++) {
    const a = Math.random() * Math.PI * 2, d = 1.5 + Math.random() * PACKS.RADIUS;
    const x = Math.floor(c.x + Math.cos(a) * d), z = Math.floor(c.z + Math.sin(a) * d);
    for (const dy of [0, 1, -1, 2, -2]) {
      const y = Math.floor(c.y) + dy;
      try {
        const b = dim.getBlock({ x, y, z }), up = dim.getBlock({ x, y: y + 1, z }), dn = dim.getBlock({ x, y: y - 1, z });
        if (!b || !up || !dn) continue;
        if (water) { if (b.isLiquid && up.isLiquid) return { x: x + .5, y, z: z + .5 }; continue; }
        if (b.isAir && up.isAir && (flying || (!dn.isAir && !dn.isLiquid))) return { x: x + .5, y, z: z + .5 };
      } catch { /* unloaded */ }
    }
  }
  return undefined;
}

world.afterEvents.entitySpawn.subscribe((ev) => {
  if (!PACKS.ENABLED) return;
  const e = ev.entity;
  try {
    if (!e.isValid || !e.typeId.startsWith("zm:")) return;
    if (mine.delete(e.id)) return;                         // a pack member we created
    if (ev.cause !== "Spawned") return;                    // ignore loads, conversions, births
    const dim = e.dimension, loc = e.location;
    if (dim.getPlayers({ location: loc, maxDistance: PACKS.MANUAL_PLAYER_DIST }).length) return;
    if (Math.random() < PACKS.LONE_CHANCE) return;         // lone wanderer
    if (dim.getEntities({ location: loc, maxDistance: 24, families: ["zombie"] }).length >= PACKS.MAX_NEARBY) return;
    const fam = familyOf(e.typeId), flying = e.typeId.includes("flying"), water = e.isInWater;
    const n = pickSize() - 1;                              // spawner counts as one
    for (let i = 0; i < n; i++) {
      let id = e.typeId;
      if (Math.random() > PACKS.SAME_TYPE_CHANCE) {
        const v = VARIANTS[Math.floor(Math.random() * VARIANTS.length)];
        id = variantId(fam, v);
      }
      const f = id.includes("flying");
      const p = spot(dim, loc, f, water && fam === "drowned");
      if (!p) continue;
      try { const z = dim.spawnEntity(id, p); if (z) mine.add(z.id); } catch { /* spawn blocked */ }
    }
  } catch { /* entity gone */ }
});
