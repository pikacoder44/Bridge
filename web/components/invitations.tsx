"use client";

import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleSlashIcon,
  ClockIcon,
  LoaderCircleIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Bridge, Invitation, InvitationState, RadarDevice } from "@/lib/types";
import { useArmed, useCard } from "./incoming";
import { kindOf } from "./kinds";
import { notifyArrivals } from "./sound";

export function sentWords({ state, name, reason }: Invitation) {
  switch (state) {
    case "sending":
      return `Sending an invitation to ${name}.`;
    case "pending":
      return `Invitation pending. Waiting for ${name} to accept.`;
    case "accepted":
      return `${name} accepted the invitation.`;
    case "declined":
      return `${name} declined the invitation.`;
    case "expired":
      return `The invitation to ${name} expired. Invite it again to retry.`;
    case "failed":
      return reason ?? `Could not invite ${name}. Try again, or use a code.`;
  }
}

const LOOK: Record<InvitationState, [typeof ClockIcon, string]> = {
  sending: [LoaderCircleIcon, "animate-spin"],
  pending: [ClockIcon, "text-muted-foreground"],
  accepted: [CircleCheckIcon, "text-(--success)"],
  declined: [CircleSlashIcon, "text-muted-foreground"],
  expired: [ClockIcon, "text-muted-foreground"],
  failed: [CircleAlertIcon, "text-destructive"],
};

/** The invitation sent from here. Announced by the caller, which is always on the page. */
export function SentStatus({ sent, onDismiss }: { sent: Invitation; onDismiss: () => void }) {
  const [Icon, look] = LOOK[sent.state];
  return (
    <div
      className="enter flex min-h-15 items-center gap-3 border-y py-2"
      data-testid="invitation-status"
      data-state={sent.state}
    >
      <Icon aria-hidden className={`size-5 shrink-0 ${look}`} />
      <p className="min-w-0 flex-1 wrap-anywhere">{sentWords(sent)}</p>
      {sent.state !== "sending" && sent.state !== "pending" && (
        <Button variant="ghost" aria-label="Dismiss invitation status" onClick={onDismiss}>
          Dismiss
        </Button>
      )}
    </div>
  );
}

/** Someone on the radar wants to connect. Looks and behaves like the Incoming card. */
export function Invited({
  from,
  bridge,
  inDialog,
}: {
  from: RadarDevice;
  bridge: Bridge;
  inDialog: boolean;
}) {
  const [section, attach] = useCard(inDialog, true);
  const armed = useArmed(from.id);
  const [noticed, setNoticed] = useState(false);
  // Unique for each time the card appears, so a second invitation chimes again.
  const [arrival] = useState(() => `invitation:${from.id}:${Date.now()}`);
  useEffect(() => notifyArrivals([arrival]), [arrival]);
  const [kind, Icon] = kindOf(from.kind);
  const answer = (accept: boolean) => {
    section.current?.focus({ preventScroll: true });
    bridge.answerRing(from.id, accept);
  };
  const acknowledge = () => setNoticed(true);

  return (
    <section
      ref={attach}
      tabIndex={-1}
      aria-label="Invitation"
      className={`incoming sticky z-10 shrink-0 overflow-y-auto overscroll-contain rounded-2xl border-2 p-4 outline-none focus-visible:ring-3 focus-visible:ring-ring ${inDialog ? "top-11 max-h-[45dvh]" : "top-[max(0.5rem,env(safe-area-inset-top))] max-h-[60dvh]"} ${noticed ? "" : "incoming-pulse"}`}
      onPointerDown={acknowledge}
      onPointerEnter={acknowledge}
      onFocus={acknowledge}
    >
      <div className="flex items-center gap-3">
        <Icon aria-hidden className="size-7 shrink-0 text-primary" />
        <div className="min-w-0">
          <h2 className="text-lg font-bold">Invitation</h2>
          <p className="wrap-anywhere">
            {from.name} ({kind.toLowerCase()}) wants to connect.
          </p>
        </div>
      </div>
      <p className="py-3 text-sm text-muted-foreground">
        Accepting connects the two devices. It does not accept any files. Anyone can choose any
        name, so accept only if you expect this.
      </p>
      <div className="grid grid-cols-2 gap-3 sm:flex">
        <Button
          className="aria-disabled:opacity-50 sm:min-w-32"
          disabled={!armed}
          focusableWhenDisabled
          aria-label={`Accept invitation from ${from.name}`}
          onClick={() => answer(true)}
        >
          Accept
        </Button>
        <Button
          variant="outline"
          aria-label={`Decline invitation from ${from.name}`}
          onClick={() => answer(false)}
        >
          Decline
        </Button>
      </div>
    </section>
  );
}
