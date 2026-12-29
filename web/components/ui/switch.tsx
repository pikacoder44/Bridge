"use client";

import { Switch as SwitchPrimitive } from "@base-ui/react/switch";

/** The button is 44px high for touch; the track inside it is what shows. */
export function Switch(props: SwitchPrimitive.Root.Props) {
  return (
    <SwitchPrimitive.Root
      nativeButton
      render={<button type="button" />}
      className="group flex h-11 w-14 shrink-0 items-center justify-center rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring data-disabled:opacity-50"
      {...props}
    >
      <span className="flex h-7 w-12 items-center rounded-full border border-input bg-muted px-0.5 transition-colors group-data-checked:border-foreground group-data-checked:bg-foreground">
        <SwitchPrimitive.Thumb className="size-5.5 rounded-full bg-foreground transition-[translate] data-checked:translate-x-5 data-checked:bg-background" />
      </span>
    </SwitchPrimitive.Root>
  );
}
