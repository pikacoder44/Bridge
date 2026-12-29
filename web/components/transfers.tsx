"use client";

import { motion } from "motion/react";
import { useEffect, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { isTooLarge, needsDialog } from "@/lib/sink";
import type { Bridge, Transfer } from "@/lib/types";
import { cn } from "@/lib/utils";
import { formatBytes, formatDuration, rateOf, type Sample } from "./format";

export const isOffer = (t: Transfer) => t.direction === "receive" && t.status === "offered";

export function TransferList({
  title,
  transfers,
  bridge,
  peerName,
}: {
  title: string;
  transfers: Transfer[];
  bridge: Bridge;
  peerName: (id: string) => string;
}) {
  const offers = transfers.filter(isOffer);
  // A save dialog opens once per click, so files that need one are accepted one by one.
  const batch = offers.filter((t) => !needsDialog(t.size) && !isTooLarge(t.size));

  if (!transfers.length) return null;
  return (
    <section aria-label={title}>
      <div className="flex min-h-11 items-center justify-between gap-4">
        <h2 className="text-lg font-semibold">{title}</h2>
        {batch.length > 1 && (
          <Button onClick={() => batch.forEach((t) => bridge.accept(t.id))}>
            Accept {batch.length === offers.length ? "all" : batch.length}
          </Button>
        )}
      </div>
      <ul className="divide-y border-y">
        {transfers.toReversed().map((transfer) => (
          <motion.li
            key={transfer.id}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="flex flex-col gap-2 py-3"
            data-testid="transfer"
          >
            <Row transfer={transfer} bridge={bridge} peer={peerName(transfer.peerId)} />
          </motion.li>
        ))}
      </ul>
    </section>
  );
}

/** Speed over the last five seconds, from the bytes the receiver has really stored. */
function useRate(bridge: Bridge, id: string, active: boolean) {
  const [rate, setRate] = useState<number>();
  useEffect(() => {
    if (!active) return;
    let samples: Sample[] = [];
    const timer = setInterval(() => {
      const transfer = bridge.getSnapshot().transfers.find((t) => t.id === id);
      if (!transfer) return;
      const now = performance.now();
      samples = [...samples.filter(([at]) => now - at <= 5000), [now, transfer.bytes]];
      setRate(rateOf(samples));
    }, 500);
    return () => {
      clearInterval(timer);
      setRate(undefined);
    };
  }, [bridge, id, active]);
  return rate;
}

function Row({ transfer, bridge, peer }: { transfer: Transfer; bridge: Bridge; peer: string }) {
  const { id, name, size, bytes, status, direction, url, canRetry } = transfer;
  const offer = isOffer(transfer);
  const tooLarge = offer && isTooLarge(size);
  const moving = status === "active" || (status === "verifying" && bytes < size);
  const rate = useRate(bridge, id, moving);
  const cancellable =
    !offer && ["offered", "queued", "active", "paused", "resuming", "verifying"].includes(status);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          {/* In full: the extension matters before accepting. */}
          <p className="font-medium wrap-anywhere">{name}</p>
          <p
            className={`text-sm tabular-nums ${status === "failed" || tooLarge ? "text-destructive" : "text-muted-foreground"}`}
          >
            {tooLarge
              ? `${formatBytes(size)} is too large for this browser to receive. Use Chrome or Edge on a computer, over HTTPS.`
              : describe(transfer)}
            {rate &&
              `, ${formatBytes(rate)}/s, about ${formatDuration((size - bytes) / rate)} left`}
          </p>
          <p className="text-sm wrap-anywhere text-muted-foreground">
            {direction === "send" ? "To" : "From"} {peer}
          </p>
        </div>
        <div className="flex gap-2 empty:hidden">
          {offer && !tooLarge && (
            <Button aria-label={`Accept ${name}`} onClick={() => bridge.accept(id)}>
              Accept
            </Button>
          )}
          {offer && (
            <Button
              variant="outline"
              aria-label={`Decline ${name}`}
              onClick={() => bridge.decline(id)}
            >
              Decline
            </Button>
          )}
          {cancellable && (
            <Button
              variant="outline"
              aria-label={`Cancel ${name}`}
              onClick={() => bridge.cancel(id)}
            >
              Cancel
            </Button>
          )}
          {status === "failed" && canRetry && (
            <Button variant="outline" aria-label={`Retry ${name}`} onClick={() => bridge.retry(id)}>
              Retry
            </Button>
          )}
          {url && (
            <a
              href={url}
              download={name}
              aria-label={`Save ${name} again`}
              className={cn(buttonVariants({ variant: "outline" }))}
            >
              Save again
            </a>
          )}
        </div>
      </div>
      {["active", "paused", "resuming", "verifying"].includes(status) && (
        <Progress value={size ? (bytes / size) * 100 : 100} aria-label={`Progress of ${name}`} />
      )}
    </>
  );
}

function describe(t: Transfer): string {
  const { direction, status, size, bytes, error, resumedFrom, canRetry } = t;
  const total = formatBytes(size);
  const progress = `${formatBytes(bytes)} of ${total}`;
  const sending = direction === "send";
  switch (status) {
    case "offered":
      return sending ? `${total}, waiting for the other device to accept` : total;
    case "queued":
      return `${total}, next in line`;
    case "active":
      return `${sending ? "Sending" : "Receiving"} ${progress}${resumedFrom ? `, resumed from ${formatBytes(resumedFrom)}` : ""}`;
    case "paused":
      return sending
        ? `Paused at ${progress}. Continues when the devices reconnect.`
        : `Paused at ${progress}. Continues when the devices reconnect. If the other page was reloaded, choose the file again on the other device.`;
    case "resuming":
      return `Resuming at ${progress}`;
    case "verifying":
      // The sender is here once everything has left, which can be well before it has arrived.
      return sending && bytes < size
        ? `Sending ${progress}`
        : `${total}, checking that the file arrived intact`;
    case "done":
      return `${total}, ${sending ? "delivered" : "saved"}`;
    case "declined":
      return sending ? "Declined by the other device" : "Declined";
    case "cancelled":
      return error ?? "Cancelled";
    case "failed": {
      const reason = error ?? "Failed.";
      return sending && !canRetry ? `${reason} Choose the file again to resume.` : reason;
    }
  }
}
