"use client";

import { AlertDialog } from "@base-ui/react/alert-dialog";
import Link from "next/link";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { backdropClass, popupClass } from "@/components/ui/dialog";
import { IncomingSlot } from "./incoming-slot";

/** The way home. Home ends the session, so it asks first. */
export function Brand({
  connected,
  busy,
  onHome,
}: {
  connected: boolean;
  busy: boolean;
  onHome: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const stay = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog.Root open={asking} onOpenChange={setAsking}>
      <Link
        href="/"
        aria-label="Bridge home"
        className="-ml-1 flex min-h-11 items-center gap-2 rounded-lg px-1 text-xl font-bold outline-none focus-visible:ring-3 focus-visible:ring-ring"
        onClick={(event) => {
          // Another tab keeps this session, so let the browser open it.
          if (event.metaKey || event.ctrlKey || event.shiftKey) return;
          event.preventDefault();
          if (connected) setAsking(true);
          else onHome();
        }}
      >
        <svg viewBox="0 0 28 20" fill="none" aria-hidden className="h-5 w-7 stroke-primary">
          <path d="M1 16h26M7 18V2M21 18V2M1 14Q4 11 7 3q7 16 14 0 3 8 6 11" strokeWidth="2" />
        </svg>
        Bridge
      </Link>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className={backdropClass} />
        {/* Not the first button in the card, where Enter would answer a request. */}
        <AlertDialog.Popup className={popupClass} initialFocus={stay}>
          <AlertDialog.Title className="text-xl font-bold">Leave this session?</AlertDialog.Title>
          <AlertDialog.Description>
            Going home disconnects this device.
            {busy && " Files are still moving and will stop."}
          </AlertDialog.Description>
          <div className="grid gap-3 sm:flex sm:justify-end">
            <Button
              variant="destructive"
              onClick={() => {
                setAsking(false);
                onHome();
              }}
            >
              Leave connection
            </Button>
            <AlertDialog.Close ref={stay} render={<Button />}>
              Stay connected
            </AlertDialog.Close>
          </div>
          <IncomingSlot />
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
