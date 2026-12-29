"use client";

import { MotionConfig } from "motion/react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { readCode } from "@/lib/protocol";
import { BridgeSession, INITIAL } from "@/lib/session";
import type { Device, Snapshot } from "@/lib/types";
import { Brand } from "./brand";
import { DeviceList, LINK } from "./devices";
import { label, numberDevices, type Numbered } from "./format";
import { Incoming } from "./incoming";
import { IncomingHost } from "./incoming-slot";
import { NameField } from "./name-field";
import { Invite, Start } from "./pairing";
import { Panels } from "./panels";
import { SendPanel } from "./send";
import { Span } from "./span";
import { TextList } from "./texts";
import { isOffer, TransferList } from "./transfers";
import { notifyArrivals } from "./sound";
import { useWakeLock } from "./use-wake-lock";

const bridge = new BridgeSession();
const subscribe = (listener: () => void) => bridge.subscribe(listener);
const getSnapshot = () => bridge.getSnapshot();
const offer = (peerId: string, files: File[]) => bridge.offer(peerId, files);
const sendText = (peerId: string, body: string) => bridge.sendText(peerId, body);

export function BridgeApp() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => INITIAL);
  const { phase, server, self, invite, transfers, texts, notice } = snapshot;
  const [chosen, setChosen] = useState<string>();
  // The device count when "Add device" was pressed, so the code closes once someone joins.
  const [addingAt, setAddingAt] = useState<number>();
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef(phase.name);

  const inSession = phase.name === "session";
  // Peers often share a default name. Labels are for this screen only; nothing is sent.
  const [seen, setSeen] = useState<Numbered>({});
  const numbered = numberDevices(inSession ? seen : {}, snapshot.devices);
  if (inSession && numbered !== seen) setSeen(numbered);
  const devices = snapshot.devices.map((d) => ({ ...d, name: label(numbered[d.id]) }));
  const device = devices.find((d) => d.id === chosen) ?? devices[0];
  const adding = devices.length === 0 || addingAt === devices.length;
  const incoming = transfers.filter(isOffer);
  const others = transfers.filter((t) => !isOffer(t));
  const peerName = (id: string) => devices.find((d) => d.id === id)?.name ?? "a device that left";

  // Open panels, newest last.
  const [slots, setSlots] = useState<HTMLElement[]>([]);
  const register = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    setSlots((all) => [...all, node]);
    return () => setSlots((all) => all.filter((other) => other !== node));
  }, []);
  const slot = slots.at(-1);

  const received = texts.filter((t) => t.direction === "receive");
  const arrivals = [...incoming, ...received].map((t) => t.id).join(" ");
  useEffect(() => {
    if (arrivals) notifyArrivals(arrivals.split(" "));
  }, [arrivals]);
  const lastText = received.toSorted((a, b) => a.at - b.at).at(-1);
  const announcement = [
    incoming.length && `${incoming.length} incoming files, waiting for you to accept.`,
    // The count makes a second message from the same device a new announcement.
    lastText && `Text or link from ${peerName(lastText.peerId)}. ${received.length} received.`,
  ]
    .filter(Boolean)
    .join(" ");
  const card = inSession && (
    <Incoming offers={incoming} bridge={bridge} peerName={peerName} inDialog={slot !== undefined} />
  );

  useWakeLock(transfers.some((t) => ["active", "resuming", "verifying"].includes(t.status)));

  useEffect(() => {
    // The controls that had focus are gone; the heading says what happens now.
    if (previous.current !== phase.name) heading.current?.focus();
    previous.current = phase.name;
  }, [phase.name]);

  useEffect(() => {
    const joinFromLink = () => {
      const code = location.hash && readCode(location.hash);
      if (!code) return;
      history.replaceState(null, "", location.pathname);
      bridge.join(code);
    };
    const warnIfBusy = (event: BeforeUnloadEvent) => {
      if (bridge.busy) event.preventDefault();
    };
    joinFromLink();
    window.addEventListener("hashchange", joinFromLink);
    window.addEventListener("beforeunload", warnIfBusy);
    return () => {
      window.removeEventListener("hashchange", joinFromLink);
      window.removeEventListener("beforeunload", warnIfBusy);
    };
  }, []);

  const { title, detail } = copy(phase, device);
  const reach = inSession
    ? device
      ? LINK[device.link].reach
      : 0.12
    : phase.name === "creating" || phase.name === "joining"
      ? 0.12
      : 0;

  function leave() {
    if (!bridge.busy || confirm("Files are still moving. Leave anyway?")) bridge.leave();
  }

  return (
    <MotionConfig reducedMotion="user">
      <IncomingHost value={{ announcement, register }}>
        <div
          className={`mx-auto flex min-h-dvh flex-col pt-[max(0.75rem,env(safe-area-inset-top))] pr-[max(1.25rem,env(safe-area-inset-right))] pb-[max(1.5rem,env(safe-area-inset-bottom))] pl-[max(1.25rem,env(safe-area-inset-left))] ${inSession ? "max-w-5xl" : "max-w-3xl"}`}
        >
          <header className="flex min-h-11 items-center justify-between">
            <Brand
              connected={inSession || phase.name === "creating" || phase.name === "joining"}
              busy={transfers.some((t) =>
                ["offered", "queued", "active", "paused", "resuming", "verifying"].includes(
                  t.status,
                ),
              )}
              onHome={() => bridge.leave()}
            />
            <Panels snapshot={{ ...snapshot, devices }} bridge={bridge} />
          </header>

          <main className="flex flex-1 flex-col gap-6 py-4 sm:py-8">
            {notice && (
              <div role="alert" className="flex items-center justify-between gap-4 border-y py-2">
                <p className="font-medium text-destructive">{notice}</p>
                <Button variant="ghost" onClick={() => bridge.dismissNotice()}>
                  Dismiss
                </Button>
              </div>
            )}
            {inSession && server === "reconnecting" && (
              <p role="status" className="border-y py-2">
                Reconnecting to the Bridge server. Devices already connected keep working.
              </p>
            )}
            <p role="status" className="sr-only">
              {announcement}
            </p>
            {slot ? createPortal(card, slot) : card}
            <Span
              reach={reach}
              from={self.name || "This device"}
              to={device?.name ?? "Other device"}
            />
            <div className="flex flex-col gap-1">
              <h1
                ref={heading}
                tabIndex={-1}
                className="text-2xl font-bold text-balance break-words outline-none sm:text-4xl"
              >
                <span key={title} className="enter block">
                  {title}
                </span>
              </h1>
              <p role="status" className="max-w-prose text-muted-foreground sm:text-lg">
                {detail}
              </p>
            </div>

            {(phase.name === "idle" || phase.name === "creating" || phase.name === "joining") && (
              <>
                {phase.name === "idle" && phase.error && (
                  <p role="alert" className="font-medium text-destructive">
                    {phase.error}
                  </p>
                )}
                <Start
                  busy={phase.name !== "idle"}
                  onCreate={() => bridge.create()}
                  onJoin={(code) => bridge.join(code)}
                />
                {phase.name === "idle" ? (
                  <div className="max-w-sm">
                    <NameField name={self.name} onRename={(name) => bridge.rename(name)} />
                  </div>
                ) : (
                  <Button variant="outline" className="self-start" onClick={leave}>
                    Cancel
                  </Button>
                )}
              </>
            )}

            {inSession && (
              <>
                <div className="flex flex-col gap-8 lg:grid lg:grid-cols-[19rem_minmax(0,1fr)] lg:items-start">
                  <div className="contents lg:flex lg:flex-col lg:gap-4">
                    {devices.length > 0 && (
                      <DeviceList
                        devices={devices}
                        selected={device?.id}
                        onSelect={setChosen}
                        onReconnect={(id) => bridge.reconnect(id)}
                      />
                    )}
                    {devices.length > 0 && devices.length < 5 && (
                      <Button
                        variant="outline"
                        className="self-start"
                        aria-expanded={adding}
                        onClick={() => {
                          if (!adding && !invite) bridge.invite();
                          setAddingAt(adding ? undefined : devices.length);
                        }}
                      >
                        Add device
                      </Button>
                    )}
                    {adding && devices.length > 0 && (
                      <Invite invite={invite} onNewCode={() => bridge.invite()} />
                    )}
                    <div className="order-last flex flex-col gap-4">
                      <NameField name={self.name} onRename={(name) => bridge.rename(name)} />
                      <Button variant="ghost" className="self-start" onClick={leave}>
                        Leave session
                      </Button>
                    </div>
                  </div>
                  <div className="flex min-w-0 flex-col gap-6">
                    {device ? (
                      <SendPanel
                        key={device.id}
                        device={device}
                        onFiles={offer}
                        onText={sendText}
                      />
                    ) : (
                      <Invite invite={invite} onNewCode={() => bridge.invite()} />
                    )}
                    <TransferList transfers={others} bridge={bridge} peerName={peerName} />
                    <TextList texts={texts} peerName={peerName} />
                  </div>
                </div>
              </>
            )}

            {phase.name === "ended" && (
              <Button className="self-start" onClick={() => bridge.leave()}>
                Pair again
              </Button>
            )}
          </main>
        </div>
      </IncomingHost>
    </MotionConfig>
  );
}

function copy(phase: Snapshot["phase"], device?: Device) {
  switch (phase.name) {
    case "idle":
      return {
        title: "Send files straight to another device",
        detail:
          "Pair your browsers with a code. Files, text and links go between them and are never uploaded.",
      };
    case "creating":
      return { title: "Getting a code", detail: "One moment." };
    case "joining":
      return { title: "Looking for the other device", detail: "One moment." };
    case "ended":
      return { title: "Disconnected", detail: `${phase.message} Files already saved are safe.` };
    case "session":
      break;
  }
  if (!device) return { title: "Add your other device", detail: "Waiting for it to connect." };
  const { name, link } = device;
  switch (link) {
    case "connecting":
      return { title: `Connecting to ${name}`, detail: "The devices have found each other." };
    case "interrupted":
      return {
        title: `Reconnecting to ${name}`,
        detail: "Unfinished files wait until it is back.",
      };
    case "offline":
      return { title: `${name} is offline`, detail: "Open Bridge there to continue." };
    case "failed":
      return { title: `Could not connect to ${name}`, detail: "See below for what to try." };
    case "direct":
      return {
        title: `Connected to ${name}`,
        detail: "Files are encrypted and go directly between the two devices.",
      };
    case "relay":
      return {
        title: `Connected to ${name}`,
        detail:
          "Files are encrypted and pass through a relay, because the networks block a direct route.",
      };
    case "connected":
      return { title: `Connected to ${name}`, detail: "Files are encrypted on the way." };
  }
}
