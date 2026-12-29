const units = ["bytes", "KB", "MB", "GB", "TB"];

export function formatBytes(bytes: number) {
  const unit = bytes < 1000 ? 0 : Math.min(4, Math.floor(Math.log10(bytes) / 3));
  return `${(bytes / 1000 ** unit).toFixed(unit > 1 ? 1 : 0)} ${units[unit]}`;
}

export function formatDuration(seconds: number) {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

export type Sample = readonly [ms: number, bytes: number];

/** Bytes per second across the samples; undefined until a second of real progress is measured. */
export function rateOf(samples: readonly Sample[]): number | undefined {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last || last[0] - first[0] < 1000 || last[1] <= first[1]) return undefined;
  return ((last[1] - first[1]) * 1000) / (last[0] - first[0]);
}

/** Copies text, also on plain-HTTP pages where the clipboard API is missing. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission refused: try the older way.
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.style.position = "fixed";
  area.style.opacity = "0";
  // Inside an open dialog, focus cannot leave it.
  (document.querySelector("[role=dialog]") ?? document.body).append(area);
  area.select();
  area.setSelectionRange(0, text.length); // iOS ignores select() alone.
  const copied = document.execCommand("copy");
  area.remove();
  return copied;
}

export type Numbered = Record<string, { name: string; n: number }>;

/**
 * Numbers peers that share a name, in the order first seen. A number stays with its device when
 * others leave. Returns `seen` itself if nothing changed.
 */
export function numberDevices(seen: Numbered, devices: { id: string; name: string }[]): Numbered {
  let next = seen;
  for (const { id, name } of devices) {
    if (next[id]?.name === name) continue;
    const used = new Set(Object.values(next).map((d) => (d.name === name ? d.n : 0)));
    let n = 1;
    while (used.has(n)) n++;
    next = { ...next, [id]: { name, n } };
  }
  return next;
}

export const label = ({ name, n }: Numbered[string]) => (n > 1 ? `${name} (${n})` : name);

const KINDS: [string, RegExp][] = [
  ["Photo or image", /\.(jpe?g|png|gif|webp|heic|heif|avif|svg)$/i],
  ["Video", /\.(mp4|mov|m4v|webm|mkv|avi)$/i],
  ["Audio", /\.(mp3|m4a|wav|flac|aac|ogg)$/i],
  ["PDF", /\.pdf$/i],
  ["Archive", /\.(zip|tar|gz|7z|rar)$/i],
  ["App or program", /\.(exe|msi|dmg|pkg|apk|deb|rpm|appimage|sh|bat|cmd|ps1|scr|jar)$/i],
];

/** A guess from the name, for the person deciding whether to accept. */
export const fileKind = (name: string) => KINDS.find(([, end]) => end.test(name))?.[0] ?? "File";
