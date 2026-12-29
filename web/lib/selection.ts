// Which device "Send to" points at. The newest connection wins, unless the user is in the middle of
// something with the one selected.
import type { Device } from "./types";

export interface Selection {
  id?: string;
  /** Whether that device was connected when last looked at, to notice it dropping. */
  ready?: boolean;
  /** The newest connection already acted on. A later one takes over; a reconnect does not. */
  seen: number;
}

const connected = ({ link }: Device) =>
  link === "direct" || link === "relay" || link === "connected";

const newest = (devices: Device[]) =>
  devices.toSorted(
    (a, b) => (b.connectedAt ?? 0) - (a.connectedAt ?? 0) || a.id.localeCompare(b.id),
  )[0];

/** Returns `selection` itself if nothing changed. `hold`: do not move away from this device. */
export function select(selection: Selection, devices: Device[], hold: boolean): Selection {
  const current = devices.find((d) => d.id === selection.id);
  const latest = newest(devices.filter(connected));
  const arrived = latest?.connectedAt ?? 0;
  const dropped = selection.ready && current && !connected(current);
  const next =
    current && (hold || !latest || (arrived <= selection.seen && !dropped))
      ? current
      : (latest ?? newest(devices));
  const result = {
    id: next?.id,
    // While holding on to a dropped device, keep remembering that it has to be left.
    ready: !!next && (connected(next) || (hold && !!dropped)),
    seen: Math.max(selection.seen, arrived),
  };
  return result.id === selection.id &&
    result.ready === selection.ready &&
    result.seen === selection.seen
    ? selection
    : result;
}

/** The user's own choice. It stands until that device drops or another one connects. */
export function choose(selection: Selection, device: Device): Selection {
  return { id: device.id, ready: connected(device), seen: selection.seen };
}
