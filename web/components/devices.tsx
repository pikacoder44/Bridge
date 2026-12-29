"use client";

import { AlertDialog } from "@base-ui/react/alert-dialog";
import { CircleCheckIcon, ShieldCheckIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { backdropClass, popupClass } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import type { Device, LinkState } from "@/lib/types";
import { IncomingSlot } from "./incoming-slot";
import { kindOf } from "./kinds";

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
  onRemove,
  onTrust,
  onRevoke,
}: {
  devices: Device[];
  selected?: string;
  onSelect: (id: string) => void;
  onReconnect: (id: string) => void;
  onRemove: (id: string) => void;
  onTrust: (id: string) => void;
  onRevoke: (trustedId: string) => void;
}) {
  return (
    <fieldset className="min-w-0">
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
                  <span className="block font-medium wrap-anywhere">{device.name}</span>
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
                  <div className="mb-2 flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      aria-label={`Reconnect ${device.name}`}
                      onClick={() => onReconnect(device.id)}
                    >
                      Reconnect
                    </Button>
                    {(device.link === "offline" || device.link === "failed") && (
                      <Remove name={device.name} onRemove={() => onRemove(device.id)} />
                    )}
                  </div>
                )}
                <Trust device={device} onTrust={onTrust} onRevoke={onRevoke} />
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

/** Unmounts, question and all, once the device is no longer disconnected. */
function Remove({ name, onRemove }: { name: string; onRemove: () => void }) {
  return (
    <AlertDialog.Root>
      <AlertDialog.Trigger render={<Button variant="ghost" />} aria-label={`Remove ${name}`}>
        Remove
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className={backdropClass} />
        <AlertDialog.Popup className={popupClass}>
          <AlertDialog.Title className="text-xl font-bold wrap-anywhere">
            Remove {name}?
          </AlertDialog.Title>
          <AlertDialog.Description>
            It leaves your list, and unfinished transfers with it are cancelled. It comes back if it
            reconnects. Trust is not changed: remove that in Settings.
          </AlertDialog.Description>
          <div className="grid gap-3 sm:flex sm:justify-end">
            <AlertDialog.Close render={<Button variant="outline" />}>Cancel</AlertDialog.Close>
            <AlertDialog.Close render={<Button variant="destructive" />} onClick={onRemove}>
              Remove
            </AlertDialog.Close>
          </div>
          <IncomingSlot />
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

function Trust({
  device,
  onTrust,
  onRevoke,
}: {
  device: Device;
  onTrust: (id: string) => void;
  onRevoke: (trustedId: string) => void;
}) {
  const id = useId();
  // The safety code on screen when the question was asked, if it is open.
  const [asking, setAsking] = useState<string>();
  const cancel = useRef<HTMLButtonElement>(null);
  const { name, kind, safetyCode, trust, trustedId } = device;
  const trusted = trust === "trusted";
  const code = safetyCode ?? "";
  return (
    <div className="w-full py-1">
      <div className="flex items-center justify-between gap-3">
        <label
          htmlFor={id}
          className="flex min-h-11 cursor-pointer items-center text-sm font-medium"
        >
          <span>
            Always accept from this device<span className="sr-only">: {name}</span>
          </span>
        </label>
        <Switch
          id={id}
          checked={trusted}
          disabled={trust === "unavailable"}
          aria-describedby={`${id}-about`}
          onCheckedChange={(on) => {
            if (on) setAsking(code);
            else if (trustedId) onRevoke(trustedId);
          }}
        />
      </div>
      <p id={`${id}-about`} className="text-sm text-muted-foreground">
        {trust === "unavailable"
          ? "Not available: this connection cannot confirm which device this is."
          : "Automatically accept incoming files, text and links from this device. You can revoke this permission at any time."}
      </p>
      {trusted && (
        <p className="enter flex items-center gap-1 pt-1 text-sm font-medium">
          <ShieldCheckIcon aria-hidden className="size-4 text-(--success)" />
          Trusted
        </p>
      )}
      {/* A replaced connection may be another device: the question closes with its code. */}
      <AlertDialog.Root open={asking === code} onOpenChange={() => setAsking(undefined)}>
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className={backdropClass} />
          <AlertDialog.Popup className={popupClass} initialFocus={cancel}>
            <AlertDialog.Title className="text-xl font-bold wrap-anywhere">
              Always accept from {name}?
            </AlertDialog.Title>
            <AlertDialog.Description>
              {kindOf(kind)[0]} named {name}. Its files will be saved without asking you.
            </AlertDialog.Description>
            {safetyCode && (
              <div>
                <p>Check both devices show the same code.</p>
                <p className="py-1 font-mono text-base" data-testid="trust-safety-code">
                  {safetyCode}
                </p>
                {!window.isSecureContext && (
                  <p className="text-sm">
                    This page is not on HTTPS, so someone on your network could have altered it.
                    Only trust devices on a network you control.
                  </p>
                )}
              </div>
            )}
            <ul className="list-disc pl-5 text-sm text-muted-foreground">
              <li>Very large files that need a save dialog still ask you.</li>
              <li>Text and links already arrive without asking.</li>
              <li>
                Your browser may still ask before saving a download, as Safari on iPhone does.
              </li>
            </ul>
            <div className="grid gap-3 sm:flex sm:justify-end">
              <AlertDialog.Close ref={cancel} render={<Button variant="outline" />}>
                Cancel
              </AlertDialog.Close>
              <Button
                disabled={trust === "unavailable"}
                onClick={() => {
                  setAsking(undefined);
                  onTrust(device.id);
                }}
              >
                Always accept
              </Button>
            </div>
            <IncomingSlot />
          </AlertDialog.Popup>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </div>
  );
}
