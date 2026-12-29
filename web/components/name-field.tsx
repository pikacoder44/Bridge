"use client";

import { useId } from "react";
import { Input } from "@/components/ui/input";
import { MAX_NAME, readName } from "@/lib/protocol";

/** Saves on Enter or when focus leaves. An empty name puts the old one back. */
export function NameField({ name, onRename }: { name: string; onRename: (name: string) => void }) {
  const id = useId();
  return (
    <form
      className="flex flex-col gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        (event.currentTarget.elements[0] as HTMLInputElement).blur();
      }}
    >
      <label htmlFor={id} className="text-sm text-muted-foreground">
        Device name
      </label>
      <Input
        key={name}
        id={id}
        defaultValue={name}
        maxLength={MAX_NAME}
        autoComplete="off"
        enterKeyHint="done"
        onBlur={(event) => {
          const next = readName(event.target.value);
          if (next && next !== name) onRename(next);
          else event.target.value = name;
        }}
      />
    </form>
  );
}
