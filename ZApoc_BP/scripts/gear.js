// ============================================================================
// Zombie Apocalypse - gear.js
//
// 1) SPAWN GEAR   - new zombies roll a weapon and armor, following vanilla rules:
//      zombie family   -> sword        husk family  -> axe
//      drowned family  -> spear      frostbite    -> spear
//    Material (wood / gold / stone / iron / diamond) and armor tier use the vanilla tier roll
//    (leather ~37%, gold ~49%, chain ~13%, iron ~1.3%, diamond ~0.04%).
//    Armor: vanilla zombie rules - one tier for the whole set, boots first, each extra piece
//    has a 75% chance (90% on Hard) to follow.
//
// 2) BLADE STYLE  - copied from the Weapon Style Test Bot's sword/axe style. A zombie whose
//    main hand holds a sword or axe gets the "zm:blade" component group (+4 attack damage,
//    1.15x melee speed - the same numbers as the test bot's g_sword group) and the
//    zm:blade property, which the resource pack uses to play the sword swing animation.
//    Checked every SYNC ticks, so it also follows weapons zombies pick up or lose.
//
// Spears use normal melee attacks (no lunge, no throw, no leap).
// All numbers are at the top, meant to be tuned.
// ============================================================================
import { world, system, EquipmentSlot, ItemStack } from "@minecraft/server";
import * as mc from "@minecraft/server";

export const BLADE_BONUS = 4; // extra damage while holding a sword/axe (test bot: 2 -> 6)

const GEAR = {
  SYNC: 10, // ticks between style checks

  // chance that a new zombie spawns with its family weapon, by difficulty
  WEAPON_CHANCE: {
    zombie:    { peaceful: 0, easy: 0.12, normal: 0.25, hard: 0.45 },
    husk:      { peaceful: 0, easy: 0.12, normal: 0.25, hard: 0.45 },
    frostbite: { peaceful: 0, easy: 0.12, normal: 0.25, hard: 0.45 },
    drowned:   { peaceful: 0, easy: 0.12, normal: 0.25, hard: 0.45 },
  },

  // chance that a new zombie spawns wearing armor (vanilla: 15% scaled by regional difficulty)
  ARMOR_CHANCE: { peaceful: 0, easy: 0.05, normal: 0.1, hard: 0.15 },
  // chance that each further armor piece is added (vanilla: 75%, 90% on Hard)
  ARMOR_NEXT_PIECE: { peaceful: 0.75, easy: 0.75, normal: 0.75, hard: 0.9 },

  ENCHANT_CHANCE: 0.25, // gear that gets a random enchant (set 0 to turn off)
};

const ARMOR_TIERS = ["leather", "golden", "chainmail", "iron", "diamond"];
const TOOL_TIERS = ["wooden", "golden", "stone", "iron", "diamond"];
const ARMOR_SLOTS = [
  [EquipmentSlot.Feet, "boots"],
  [EquipmentSlot.Legs, "leggings"],
  [EquipmentSlot.Chest, "chestplate"],
  [EquipmentSlot.Head, "helmet"],
];

function difficulty() {
  try {
    return String(world.getDifficulty()).toLowerCase();
  } catch {
    return "normal";
  }
}

function familyOf(typeId) {
  if (typeId.startsWith("zm:husk_")) return "husk";
  if (typeId.startsWith("zm:drowned_")) return "drowned";
  if (typeId.startsWith("zm:frostbite_")) return "frostbite";
  return "zombie";
}

/** Vanilla tier roll: start at 0 or 1, three 9.5% chances to go up one tier (max 4). */
function rollTier() {
  let t = Math.random() < 0.5 ? 0 : 1;
  for (let i = 0; i < 3; i++) if (Math.random() < 0.095) t++;
  return Math.min(t, 4);
}

function weaponFor(family, tier) {
  switch (family) {
    case "husk": return `minecraft:${TOOL_TIERS[tier]}_axe`;
    case "drowned": return `minecraft:${TOOL_TIERS[tier]}_spear`;
    case "frostbite": return `minecraft:${TOOL_TIERS[tier]}_spear`;
    default: return `minecraft:${TOOL_TIERS[tier]}_sword`;
  }
}

function enchantKindFor(typeId, isArmor) {
  if (isArmor) return "protection";
  if (typeId.endsWith("_sword") || typeId.endsWith("_axe")) return "sharpness";
  if (typeId.endsWith("_spear")) return null;
  return null; // spear: no enchant
}

function tryEnchant(item, isArmor) {
  if (!(Math.random() < GEAR.ENCHANT_CHANCE)) return;
  const kind = enchantKindFor(item.typeId, isArmor);
  if (!kind) return;
  try {
    const ench = item.getComponent("minecraft:enchantable");
    if (!ench) return;
    const level = 1 + Math.floor(Math.random() * (isArmor ? 3 : 4));
    try {
      ench.addEnchantment({ type: `minecraft:${kind}`, level });
    } catch {
      ench.addEnchantment({ type: new mc.EnchantmentType(kind), level });
    }
  } catch {
    /* enchanting is optional - skip if this engine version rejects it */
  }
}

function makeItem(typeId, isArmor) {
  const item = new ItemStack(typeId, 1);
  tryEnchant(item, isArmor);
  return item;
}

function giveSpawnGear(e) {
  const eq = e.getComponent("minecraft:equippable");
  if (!eq) return;
  const diff = difficulty();
  const family = familyOf(e.typeId);

  // ---- weapon ----
  if (!eq.getEquipment(EquipmentSlot.Mainhand) && Math.random() < (GEAR.WEAPON_CHANCE[family][diff] ?? 0)) {
    eq.setEquipment(EquipmentSlot.Mainhand, makeItem(weaponFor(family, rollTier()), false));
  }

  // ---- armor (vanilla: whole set is one tier, boots first) ----
  if (Math.random() < (GEAR.ARMOR_CHANCE[diff] ?? 0)) {
    const tier = ARMOR_TIERS[rollTier()];
    const next = GEAR.ARMOR_NEXT_PIECE[diff] ?? 0.75;
    for (let i = 0; i < ARMOR_SLOTS.length; i++) {
      if (i > 0 && !(Math.random() < next)) break;
      const [slot, piece] = ARMOR_SLOTS[i];
      if (eq.getEquipment(slot)) continue;
      eq.setEquipment(slot, makeItem(`minecraft:${tier}_${piece}`, true));
    }
  }
}

// ---------- blade style (sword / axe) ----------
function holdsBlade(e) {
  try {
    const id = e.getComponent("minecraft:equippable")?.getEquipment(EquipmentSlot.Mainhand)?.typeId ?? "";
    return id.endsWith("_sword") || id.endsWith("_axe");
  } catch {
    return false;
  }
}

function syncStyle(e) {
  const want = holdsBlade(e);
  let have = false;
  try {
    have = e.getProperty("zm:blade") === true;
  } catch {
    return;
  }
  if (want === have) return;
  try {
    e.triggerEvent(want ? "zm:blade_on" : "zm:blade_off");
  } catch {
    /* entity unloaded mid-tick */
  }
}

// New zombies: roll gear one tick later (the entity's own spawn event has finished by then).
world.afterEvents.entitySpawn.subscribe((ev) => {
  const e = ev.entity;
  if (!e || !e.typeId.startsWith("zm:")) return;
  const cause = String(ev.cause);
  if (cause === "Loaded" || cause === "Transformed") return; // reloaded chunk / drowned conversion: keep what it has
  system.run(() => {
    try {
      if (!e.isValid) return;
      giveSpawnGear(e);
      syncStyle(e);
    } catch (err) {
      console.warn("[zapoc gear] " + err);
    }
  });
});

const DIMS = ["overworld", "nether", "the_end"];
system.runInterval(() => {
  for (const d of DIMS) {
    let list;
    try {
      list = world.getDimension(d).getEntities({ families: ["zombie"] });
    } catch {
      continue;
    }
    for (const e of list) {
      if (!e.typeId.startsWith("zm:")) continue;
      try {
        syncStyle(e);
      } catch {
        /* ignore */
      }
    }
  }
}, GEAR.SYNC);
