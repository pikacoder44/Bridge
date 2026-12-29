"use client";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { Button } from "./button";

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
        <DialogPrimitive.Backdrop className="fixed inset-0 bg-foreground/40" />
        <DialogPrimitive.Popup className="fixed inset-x-0 bottom-0 mx-auto flex max-h-[90dvh] max-w-lg flex-col gap-4 overflow-y-auto overscroll-contain rounded-t-xl border bg-popover pt-4 pr-[max(1.25rem,env(safe-area-inset-right))] pb-[max(1.25rem,env(safe-area-inset-bottom))] pl-[max(1.25rem,env(safe-area-inset-left))] text-popover-foreground outline-none sm:top-1/2 sm:bottom-auto sm:-translate-y-1/2 sm:rounded-xl">
          {/* Stays in reach while a long panel scrolls. */}
          <div className="sticky -top-4 -mt-4 flex shrink-0 items-center justify-between gap-4 bg-popover pt-4">
            <DialogPrimitive.Title className="text-xl font-bold">{title}</DialogPrimitive.Title>
            <DialogPrimitive.Close
              render={<Button variant="ghost" size="icon" aria-label="Close" />}
            >
              <XIcon aria-hidden />
            </DialogPrimitive.Close>
          </div>
          {children}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export { Dialog };
