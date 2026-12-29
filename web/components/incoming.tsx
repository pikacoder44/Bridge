"use client";

import { BellIcon, FileDownIcon } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { isTooLarge, needsDialog } from "@/lib/sink";
import type { Bridge, Transfer } from "@/lib/types";
import { fileKind, formatBytes } from "./format";
import { notifyOffers, setSound, soundEnabled, subscribeSound } from "./sound";

/** Long enough that a tap already on its way cannot accept what has just slid under it. */
const ARM_MS = 400;

/** False for a moment after `key` changes. */
function useArmed(key: string | number) {
  const [armed, setArmed] = useState<string | number>();
  useEffect(() => {
    const timer = setTimeout(() => setArmed(key), ARM_MS);
    return () => clearTimeout(timer);
  }, [key]);
  return armed === key;
}

export const useSound = () => useSyncExternalStore(subscribeSound, soundEnabled, () => false);

/** Files waiting for an answer. Stays at the top of the screen while the page scrolls. */
export function Incoming({
  offers,
  bridge,
  peerName,
}: {
  offers: Transfer[];
  bridge: Bridge;
  peerName: (id: string) => string;
}) {
  const sound = useSound();
  const [noticed, setNoticed] = useState<string>("");
  // A save dialog opens once per click, so files that need one are accepted one by one.
  const batch = offers.filter((t) => !needsDialog(t.size) && !isTooLarge(t.size));
  const armed = useArmed(batch.length);
  const ids = offers.map((t) => t.id).join(" ");

  useEffect(() => {
    if (!ids) return;
    notifyOffers(ids.split(" "));
    const title = document.title;
    document.title = `(${ids.split(" ").length}) Incoming, Bridge`;
    return () => {
      document.title = title;
    };
  }, [ids]);

  if (!offers.length) return null;
  const senders = [...new Set(offers.map((t) => peerName(t.peerId)))].join(" and ");
  const acknowledge = () => setNoticed(ids);

  return (
    <section
      aria-label="Incoming"
      // Oldest first, so a new request never moves a button that is already there.
      className={`incoming sticky top-[max(0.5rem,env(safe-area-inset-top))] z-20 max-h-[70dvh] shrink-0 overflow-y-auto overscroll-contain rounded-2xl border-2 p-4 ${noticed === ids ? "" : "incoming-pulse"}`}
      onPointerDown={acknowledge}
      onPointerEnter={acknowledge}
      onFocus={acknowledge}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-3">
          <FileDownIcon aria-hidden className="size-7 shrink-0 text-primary" />
          <div className="min-w-0">
            <h2 className="text-lg font-bold">Incoming</h2>
            <p className="text-sm wrap-anywhere text-muted-foreground">
              {senders} wants to send you{" "}
              {offers.length === 1 ? "a file" : `${offers.length} files`}
            </p>
          </div>
        </div>
      </div>
      <ul className="mt-3 divide-y border-t">
        {offers.map((transfer) => (
          <Offer
            key={transfer.id}
            transfer={transfer}
            bridge={bridge}
            peer={peerName(transfer.peerId)}
          />
        ))}
      </ul>
      {batch.length > 1 && (
        // Below the list: appearing here moves no button that was already there.
        <Button
          className="mb-1 w-full sm:w-auto"
          disabled={!armed}
          onClick={() => batch.forEach((t) => bridge.accept(t.id))}
        >
          Accept {batch.length === offers.length ? "all" : batch.length}
        </Button>
      )}
      {!sound && (
        <Button variant="ghost" className="-ml-3" onClick={() => setSound(true)}>
          <BellIcon aria-hidden />
          Turn on sound for requests
        </Button>
      )}
    </section>
  );
}

function Offer({ transfer, bridge, peer }: { transfer: Transfer; bridge: Bridge; peer: string }) {
  const { id, name, size } = transfer;
  const armed = useArmed(id);
  const tooLarge = isTooLarge(size);
  return (
    <li className="enter flex flex-col gap-2 py-3" data-testid="transfer">
      <div>
        {/* In full: the extension matters before accepting. */}
        <p className="font-semibold wrap-anywhere">{name}</p>
        <p className="text-sm tabular-nums">
          {fileKind(name)}, {formatBytes(size)}
        </p>
        <p className="text-sm wrap-anywhere text-muted-foreground">From {peer}</p>
        {tooLarge && (
          <p className="text-sm text-destructive">
            {formatBytes(size)} is too large for this browser to receive. Use Chrome or Edge on a
            computer, over HTTPS.
          </p>
        )}
      </div>
      <div className="grid grid-cols-2 gap-3 sm:flex">
        {!tooLarge && (
          <Button
            className="sm:min-w-32"
            disabled={!armed}
            aria-label={`Accept ${name}`}
            onClick={() => bridge.accept(id)}
          >
            Accept
          </Button>
        )}
        <Button variant="outline" aria-label={`Decline ${name}`} onClick={() => bridge.decline(id)}>
          Decline
        </Button>
      </div>
      <details className="text-sm text-muted-foreground">
        <summary className="flex min-h-11 w-fit cursor-pointer items-center rounded-sm underline underline-offset-4">
          Details
        </summary>
        <p className="enter">
          {size.toLocaleString()} bytes.{" "}
          {needsDialog(size)
            ? "Accepting asks where to save it."
            : "Accepting saves it to this browser's downloads."}{" "}
          Nothing is transferred until you accept.
        </p>
      </details>
    </li>
  );
}
