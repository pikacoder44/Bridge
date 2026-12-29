"use client";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { IncomingSlot } from "../incoming-slot";
import { Button } from "./button";

const backdropClass =
  "fixed inset-0 z-20 bg-foreground/40 transition-opacity duration-200 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0";
const popupClass =
  "fixed inset-x-0 bottom-0 mx-auto flex max-h-[90dvh] max-w-lg flex-col gap-4 overflow-y-auto overscroll-contain rounded-t-xl border bg-popover pt-4 pr-[max(1.25rem,env(safe-area-inset-right))] pb-[max(1.25rem,env(safe-area-inset-bottom))] pl-[max(1.25rem,env(safe-area-inset-left))] text-popover-foreground outline-none sm:top-1/2 sm:bottom-auto sm:-translate-y-1/2 sm:rounded-xl z-20 transition-[opacity,translate] duration-200 ease-out data-[ending-style]:opacity-0 data-[starting-style]:translate-y-4 data-[starting-style]:opacity-0";

/** A bottom sheet on phones, a centred panel on wider screens. */
function Dialog({
  title,
  trigger,
  onOpen,
  children,
}: {
  title: string;
  trigger: ReactElement;
  onOpen?: () => void;
  children: ReactNode;
}) {
  return (
    <DialogPrimitive.Root onOpenChange={(open) => open && onOpen?.()}>
      <DialogPrimitive.Trigger render={trigger} />
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className={backdropClass} />
        <DialogPrimitive.Popup className={popupClass}>
          {/* Stays in reach while a long panel scrolls. */}
          <div className="sticky -top-4 z-10 -mt-4 flex shrink-0 items-center justify-between gap-4 bg-popover pt-4">
            <DialogPrimitive.Title className="text-xl font-bold">{title}</DialogPrimitive.Title>
            <DialogPrimitive.Close
              render={<Button variant="ghost" size="icon" aria-label="Close" />}
            >
              <XIcon aria-hidden />
            </DialogPrimitive.Close>
          </div>
          <IncomingSlot />
          {children}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export { Dialog, backdropClass, popupClass };
