"use client";

import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleSlashIcon,
  ClockIcon,
  FilesIcon,
  LoaderCircleIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import type { Bridge, Transfer } from "@/lib/types";
import { cn } from "@/lib/utils";
import { formatBytes, formatDuration, rateOf, type Sample } from "./format";

/** A request that needs an answer. Files from a trusted device are accepted already. */
export const isOffer = (t: Transfer) =>
  t.direction === "receive" && t.status === "offered" && !t.auto;

export function TransferList({
  transfers,
  bridge,
  peerName,
}: {
  transfers: Transfer[];
  bridge: Bridge;
  peerName: (id: string) => string;
}) {
  return (
    <section aria-label="Files" className="surface surface-files">
      <h2 className="flex min-h-11 items-center gap-2 text-lg font-semibold">
        <FilesIcon aria-hidden className="size-5 text-(--accent-line)" />
        Files
      </h2>
      {transfers.length === 0 ? (
        <p className="text-muted-foreground">
          No files yet. What you send and receive shows here, and incoming files ask you first
          unless you trust the sender.
        </p>
      ) : (
        <ul className="divide-y border-t">
          {transfers.toReversed().map((transfer) => (
            <li
              key={transfer.id}
              className={`enter flex flex-col gap-2 py-3 ${transfer.direction === "receive" ? "flash" : ""}`}
              data-testid="transfer"
            >
              <Row transfer={transfer} bridge={bridge} peer={peerName(transfer.peerId)} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function StatusIcon({ status }: { status: Transfer["status"] }) {
  const [Icon, look] =
    status === "done"
      ? [CircleCheckIcon, "text-(--success) pop"]
      : status === "failed"
        ? [CircleAlertIcon, "text-destructive"]
        : status === "declined" || status === "cancelled"
          ? [CircleSlashIcon, "text-muted-foreground"]
          : status === "active" || status === "resuming" || status === "verifying"
            ? [LoaderCircleIcon, "animate-spin text-(--accent-line)"]
            : [ClockIcon, "text-muted-foreground"];
  return (
    // Keyed by the icon, so it fades in only when the picture changes.
    <span key={Icon.displayName} className="swap mt-0.5 shrink-0">
      <Icon aria-hidden className={`size-5 rounded-full ${look}`} />
    </span>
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
  const moving = status === "active" || (status === "verifying" && bytes < size);
  const rate = useRate(bridge, id, moving);
  const cancellable = ["offered", "queued", "active", "paused", "resuming", "verifying"].includes(
    status,
  );
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-56 gap-3">
          <StatusIcon status={status} />
          <div className="min-w-0">
            <p className="font-medium wrap-anywhere">{name}</p>
            <p
              className={`text-sm tabular-nums ${status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
            >
              {describe(transfer)}
              {rate &&
                `, ${formatBytes(rate)}/s, about ${formatDuration((size - bytes) / rate)} left`}
            </p>
            <p className="text-sm wrap-anywhere text-muted-foreground">
              {direction === "send" ? "To" : "From"} {peer}
            </p>
            {transfer.auto && direction === "receive" && (
              <p className="text-sm text-muted-foreground">
                Accepted automatically because this device is trusted.
              </p>
            )}
          </div>
        </div>
        <div className="flex gap-2 empty:hidden">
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
