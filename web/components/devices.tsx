"use client";

import { CircleCheckIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Device, LinkState } from "@/lib/types";

export const LINK: Record<LinkState, { words: string; reach: number; help?: string }> = {
  connecting: { words: "Connecting", reach: 0.6 },
  direct: { words: "Connected directly", reach: 1 },
  relay: { words: "Connected through a relay", reach: 1 },
  connected: { words: "Connected", reach: 1 },
  interrupted: {
    words: "Reconnecting",
    reach: 0.6,
    help: "Keep Bridge open on both devices.",
  },
  offline: {
    words: "Offline",
    reach: 0.12,
    help: "Open Bridge on that device and keep the page on screen.",
  },
  failed: {
    words: "Could not connect",
    reach: 0.12,
    help: "Put both devices on the same Wi-Fi, turn off any VPN, then reconnect.",
  },
};

export const isReady = (device?: Device) => !!device && LINK[device.link].reach === 1;

export function DeviceList({
  devices,
  selected,
  onSelect,
  onReconnect,
}: {
  devices: Device[];
  selected?: string;
  onSelect: (id: string) => void;
  onReconnect: (id: string) => void;
}) {
  return (
    <fieldset>
      <legend className="pb-1 text-sm text-muted-foreground">Send to</legend>
      <ul className="divide-y border-y">
        {devices.map((device) => {
          const { words, help } = LINK[device.link];
          const problem = device.problem ?? help;
          return (
            <li key={device.id} className="enter py-1" data-testid="device">
              <label className="flex min-h-11 cursor-pointer items-center gap-3 py-1">
                <input
                  type="radio"
                  name="device"
                  className="size-5 shrink-0 accent-primary"
                  checked={device.id === selected}
                  onChange={() => onSelect(device.id)}
                />
                <span className="min-w-0">
                  <span className="block font-medium break-words">{device.name}</span>
                  <span
                    className={`flex items-center gap-1 text-sm ${device.link === "failed" ? "text-destructive" : "text-muted-foreground"}`}
                  >
                    {LINK[device.link].reach === 1 && (
                      <CircleCheckIcon
                        aria-hidden
                        className="pop size-4 shrink-0 rounded-full text-(--success)"
                      />
                    )}
                    {words}
                  </span>
                </span>
              </label>
              <div className="flex flex-col items-start gap-1 pl-8 empty:hidden">
                {problem && <p className="text-sm text-muted-foreground">{problem}</p>}
                {["failed", "offline", "interrupted"].includes(device.link) && (
                  <Button
                    variant="outline"
                    className="mb-2"
                    aria-label={`Reconnect ${device.name}`}
                    onClick={() => onReconnect(device.id)}
                  >
                    Reconnect
                  </Button>
                )}
                {device.safetyCode && (
                  <details className="text-sm text-muted-foreground">
                    <summary className="flex min-h-11 cursor-pointer items-center rounded-sm underline underline-offset-4">
                      Check that nobody is in between
                    </summary>
                    <p>
                      Both devices should show the same safety code. If they differ, leave the
                      session: the connection is being intercepted.
                    </p>
                    {!window.isSecureContext && (
                      <p className="pt-2 text-foreground">
                        This page is not on HTTPS, so someone on your network could have altered the
                        page itself. A match proves less here. For a stronger check, use Bridge over
                        HTTPS: run <code className="font-mono">pnpm dev:https</code> on the computer
                        that hosts it.
                      </p>
                    )}
                    <p
                      className="py-2 font-mono text-base text-foreground"
                      data-testid="safety-code"
                    >
                      {device.safetyCode}
                    </p>
                  </details>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}
