// The devices whose files are accepted without asking. Kept in this browser only, and never sent
// to anyone. `id` is the certificate fingerprint that lib/peer.ts verified.
import { deviceKind } from "./protocol";
import type { TrustedDevice } from "./types";
import { z } from "./zod";

export const TRUSTED_KEY = "bridge.trusted";
const LIMIT = 100;

const trustedSchema = z.array(
  z.object({
    id: z.string().regex(/^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/),
    name: z.string().max(200),
    kind: deviceKind.optional(),
    trustedAt: z.number(),
  }),
);

/** The list as it should be, when storage refused to take it. */
let unsaved: TrustedDevice[] | undefined;

/** Read afresh every time, so that revoking in another tab counts at once. */
export function loadTrusted(): TrustedDevice[] {
  if (unsaved) return unsaved;
  try {
    return trustedSchema.parse(JSON.parse(localStorage.getItem(TRUSTED_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

/** Newest first. */
export function saveTrusted(list: TrustedDevice[]): TrustedDevice[] {
  const kept = list.slice(0, LIMIT);
  try {
    localStorage.setItem(TRUSTED_KEY, JSON.stringify(kept));
    unsaved = undefined;
  } catch {
    unsaved = kept; // Lasts as long as the page.
    // The older list must not come back after a reload with a revoked device in it.
    try {
      localStorage.removeItem(TRUSTED_KEY);
    } catch {
      // Then it could not have been read either.
    }
  }
  return kept;
}

export function clearTrusted(): void {
  unsaved = undefined;
  try {
    localStorage.removeItem(TRUSTED_KEY);
  } catch {
    // Nothing could have been saved either.
  }
}
