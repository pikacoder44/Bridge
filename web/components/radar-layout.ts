export const SLOTS = 8;

/** Marker key to slot number. */
export type Placed = Record<string, number>;

function hash(id: string) {
  let h = 0;
  for (const char of id) h = (h * 31 + char.charCodeAt(0)) >>> 0;
  return h;
}

/**
 * Gives each id a slot chosen from the id itself. A placed id never moves while it stays, ids
 * beyond the last slot get none. Returns `seen` itself if nothing changed.
 */
export function placeMarkers(seen: Placed, ids: string[]): Placed {
  const next = Object.fromEntries(Object.entries(seen).filter(([id]) => ids.includes(id)));
  let changed = Object.keys(next).length !== Object.keys(seen).length;
  const used = new Set(Object.values(next));
  for (const id of ids) {
    if (id in next || used.size === SLOTS) continue;
    let slot = hash(id) % SLOTS;
    while (used.has(slot)) slot = (slot + 1) % SLOTS;
    next[id] = slot;
    used.add(slot);
    changed = true;
  }
  return changed ? next : seen;
}

/** Where a slot is, in percent of the radar's width. The distance from the middle means nothing. */
export function slotPosition(slot: number) {
  const angle = ((slot + 0.5) * 2 * Math.PI) / SLOTS;
  return { x: 50 + 37 * Math.cos(angle), y: 50 + 37 * Math.sin(angle) };
}
