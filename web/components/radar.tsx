"use client";

import { CheckIcon, ClockIcon, LoaderCircleIcon } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import type { Device, DeviceKind, Invitation, Radar as RadarState } from "@/lib/types";
import { LINK } from "./devices";
import { kindOf } from "./kinds";
import { placeMarkers, SLOTS, slotPosition, type Placed } from "./radar-layout";

interface Marker {
  key: string;
  id: string;
  name: string;
  kind?: DeviceKind;
  state: "available" | "pending" | "connected";
  /** In words, for every state but available. */
  words?: string;
}

const waiting = (sent?: Invitation) => sent?.state === "sending" || sent?.state === "pending";

/** Bridge clients that chose to be listed. Not a measure of what is physically near. */
export function Radar({
  radar,
  connected,
  inSession,
  onVisible,
  onRing,
}: {
  radar: RadarState;
  /** Members of this session. */
  connected: Device[];
  inSession: boolean;
  onVisible: (on: boolean) => void;
  onRing: (radarId: string) => void;
}) {
  const toggle = useId();
  const heading = useId();
  const [chosen, setChosen] = useState<{ key: string; name: string }>();
  const { visible, status, sent } = radar;

  const markers: Marker[] = [
    ...connected.map((d) => ({
      key: `session ${d.id}`,
      id: d.id,
      name: d.name,
      kind: d.kind,
      state: "connected" as const,
      words: LINK[d.link].reach === 1 ? "Connected" : LINK[d.link].words,
    })),
    ...radar.devices.map((d) => {
      const pending = waiting(sent) && sent?.id === d.id;
      return {
        key: `radar ${d.id}`,
        ...d,
        state: pending ? ("pending" as const) : ("available" as const),
        words: pending ? "Invited" : undefined,
      };
    }),
  ];

  const [seen, setSeen] = useState<Placed>({});
  const placed = placeMarkers(
    seen,
    markers.map((m) => m.key),
  );
  if (placed !== seen) setSeen(placed);
  const crowded = markers.length > SLOTS;

  const selected = markers.find((m) => m.key === chosen?.key);
  const press = (m: Marker) => ({
    type: "button" as const,
    "data-testid": "radar-device",
    "data-state": m.state,
    "aria-pressed": m.key === chosen?.key,
    "aria-label": [m.name, kindOf(m.kind)[0].toLowerCase(), m.words?.toLowerCase() ?? "available"]
      .filter(Boolean)
      .join(", "),
    onClick: () => setChosen({ key: m.key, name: m.name }),
  });

  const live = visible && status === "on";

  return (
    <section aria-labelledby={heading} className="@container flex w-full flex-col gap-3">
      <h2 id={heading} className="text-lg font-semibold">
        Radar
      </h2>
      {status === "unavailable" ? (
        <p className="text-muted-foreground">
          This server does not offer the radar. Use a code to connect instead.
        </p>
      ) : (
        <>
          <div className="flex items-center justify-between gap-4">
            <label
              htmlFor={toggle}
              className="flex min-h-11 cursor-pointer items-center font-medium"
            >
              Visible on radar
            </label>
            <Switch id={toggle} checked={visible} onCheckedChange={(on) => onVisible(on)} />
          </div>
          <p className="max-w-prose text-sm text-muted-foreground">
            When on, people using this Bridge server, or on the same network (depending on how it is
            run), can see your device name and type.
            {inSession && " While you are in a session, this device is not listed."}
          </p>
          {!visible ? (
            <p className="rounded-xl border border-dashed p-4 text-muted-foreground">
              The radar is off. Turn it on to see other devices that chose to be visible, or use a
              code.
            </p>
          ) : (
            <>
              <div
                className="radar relative mx-auto aspect-square w-full max-w-md overflow-hidden rounded-full"
                data-testid="radar"
              >
                <div aria-hidden className="radar-rings absolute inset-0 rounded-full" />
                {live && <div aria-hidden className="radar-sweep absolute inset-0 rounded-full" />}
                <div
                  aria-hidden
                  className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-(--radar-surface) px-2 py-1 text-xs font-semibold"
                >
                  You
                </div>
                {!live && (
                  <p className="absolute inset-x-0 top-[62%] flex items-center justify-center gap-2 text-sm">
                    <LoaderCircleIcon aria-hidden className="size-4 animate-spin" />
                    Turning the radar on
                  </p>
                )}
                {markers.map((m) => {
                  if (!(m.key in placed)) return null;
                  const { x, y } = slotPosition(placed[m.key]);
                  const [, Icon] = kindOf(m.kind);
                  return (
                    <div
                      key={m.key}
                      className="absolute -translate-x-1/2 -translate-y-1/2"
                      style={{ left: `${x}%`, top: `${y}%` }}
                    >
                      {/* Narrow or crowded: a dot only, and the list below has the buttons. */}
                      <span
                        aria-hidden
                        className={`radar-arrive block size-3 rounded-full ${m.state === "pending" ? "border-2 border-dashed border-(--radar-lime)" : "bg-(--radar-lime)"} ${crowded ? "" : "@min-[24rem]:hidden"}`}
                      />
                      {!crowded && (
                        <button
                          {...press(m)}
                          className="radar-arrive group hidden w-26 cursor-pointer flex-col items-center rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring @min-[24rem]:flex"
                        >
                          <span
                            className={`relative flex size-11 items-center justify-center rounded-full border-2 border-(--radar-lime) group-aria-pressed:outline-2 group-aria-pressed:outline-offset-2 group-aria-pressed:outline-(--radar-text) ${m.state === "available" ? "bg-(--radar-lime) text-(--radar-surface)" : "bg-(--radar-surface) text-(--radar-lime)"} ${m.state === "pending" ? "border-dashed" : ""}`}
                          >
                            <Icon aria-hidden className="size-5" />
                            {m.state !== "available" && (
                              <span className="absolute -right-1 -bottom-1 rounded-full bg-(--radar-lime) p-0.5 text-(--radar-surface)">
                                {m.state === "pending" ? (
                                  <ClockIcon aria-hidden className="size-3" />
                                ) : (
                                  <CheckIcon aria-hidden className="size-3" />
                                )}
                              </span>
                            )}
                          </span>
                          <span className="max-w-full truncate rounded bg-(--radar-surface) px-1 text-xs font-medium">
                            {m.name}
                          </span>
                          {m.words && (
                            <span className="max-w-full truncate rounded bg-(--radar-surface) px-1 text-xs">
                              {m.words}
                            </span>
                          )}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
              {markers.length > 0 && (
                <ul
                  aria-label="Devices on the radar"
                  className={`divide-y border-y ${crowded ? "" : "@min-[24rem]:hidden"}`}
                >
                  {markers.map((m) => {
                    const [kind, Icon] = kindOf(m.kind);
                    return (
                      <li key={m.key} className="enter">
                        <button
                          {...press(m)}
                          className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg px-1 py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring aria-pressed:bg-muted"
                        >
                          <Icon aria-hidden className="size-5 shrink-0" />
                          <span className="min-w-0 flex-1">
                            <span className="block font-medium break-words">{m.name}</span>
                            <span className="block text-sm text-muted-foreground">
                              {kind}, {m.words?.toLowerCase() ?? "available"}
                            </span>
                          </span>
                          {m.state === "pending" && <ClockIcon aria-hidden className="size-4" />}
                          {m.state === "connected" && <CheckIcon aria-hidden className="size-4" />}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              <div aria-live="polite" className="empty:hidden">
                {selected ? (
                  <div className="surface enter flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-semibold wrap-anywhere">{selected.name}</p>
                      <p className="text-sm text-muted-foreground">
                        {kindOf(selected.kind)[0]},{" "}
                        {selected.state === "connected"
                          ? `already in this session (${selected.words?.toLowerCase()})`
                          : selected.state === "pending"
                            ? "invitation pending"
                            : "available"}
                      </p>
                      {selected.state === "available" && waiting(sent) && (
                        <p className="text-sm text-muted-foreground">
                          Wait for the answer from {sent?.name} first.
                        </p>
                      )}
                    </div>
                    {selected.state !== "connected" && (
                      <Button
                        className="aria-disabled:opacity-50"
                        aria-label={`Invite ${selected.name}`}
                        disabled={waiting(sent)}
                        focusableWhenDisabled
                        onClick={() => onRing(selected.id)}
                      >
                        Invite
                      </Button>
                    )}
                  </div>
                ) : (
                  chosen && (
                    <p className="text-muted-foreground">
                      {chosen.name} is no longer on the radar.
                    </p>
                  )
                )}
              </div>
              {live && (
                <p role="status" className="text-sm text-muted-foreground">
                  {radar.devices.length
                    ? `${radar.devices.length === 1 ? "1 device" : `${radar.devices.length} devices`} available. Choose one to invite it.`
                    : "No other device is visible yet. On the other device, open Bridge and turn on Visible on radar."}
                </p>
              )}
              <p className="text-sm text-muted-foreground">
                Places on the circle are for telling devices apart. They do not show where a device
                is or how far away.
              </p>
            </>
          )}
        </>
      )}
    </section>
  );
}
