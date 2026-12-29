// A short chime for anything that arrives. Synthesised, so there is no audio file to ship.
// On unless this browser turned it off; nothing on screen depends on it.

const KEY = "bridge.sound";
const listeners = new Set<() => void>();
const heard = new Set<string>();
let context: AudioContext | undefined;
/** The choice made on this page, which still holds where storage does not. */
let choice: boolean | undefined;

/** True if any id has not been announced yet. Every id counts as announced afterwards. */
export function announce(seen: Set<string>, ids: string[]) {
  const news = ids.some((id) => !seen.has(id));
  for (const id of ids) seen.add(id);
  return news;
}

export function soundEnabled() {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved) return saved !== "off";
  } catch {
    // Storage is blocked.
  }
  return choice ?? true;
}

// Browsers only start audio from a user action: the first one on the page does it.
function unlock() {
  if (soundEnabled()) void open()?.resume();
}

export function subscribeSound(listener: () => void) {
  // One pair of listeners, however many parts of the page show the setting.
  if (!listeners.size) {
    window.addEventListener("pointerup", unlock);
    window.addEventListener("keydown", unlock);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    window.removeEventListener("pointerup", unlock);
    window.removeEventListener("keydown", unlock);
  };
}

/** Call from a click: turning it on plays the sound once, so the user knows what to expect. */
export function setSound(on: boolean) {
  choice = on;
  try {
    localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    // Storage is blocked or full: the choice lasts until the page is closed.
  }
  if (on)
    void open()
      ?.resume()
      // Not if it was turned off again while the audio was starting.
      .then(
        () => soundEnabled() && chime(),
        () => {},
      );
  for (const listener of listeners) listener();
}

/** Files, texts and links alike: once for each id, however often it is seen. */
export function notifyArrivals(ids: string[]) {
  if (announce(heard, ids) && soundEnabled()) chime();
}

function open() {
  if (typeof AudioContext === "undefined") return undefined;
  return (context ??= new AudioContext());
}

function chime() {
  if (context?.state !== "running") return;
  const start = context.currentTime;
  for (const [delay, pitch] of [
    [0, 659],
    [0.12, 988],
  ]) {
    const note = context.createOscillator();
    const level = context.createGain();
    note.frequency.value = pitch;
    level.gain.setValueAtTime(0.0001, start + delay);
    level.gain.exponentialRampToValueAtTime(0.12, start + delay + 0.02);
    level.gain.exponentialRampToValueAtTime(0.0001, start + delay + 0.3);
    note.connect(level).connect(context.destination);
    note.start(start + delay);
    note.stop(start + delay + 0.3);
  }
}
