"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { copyText } from "./format";

export function CopyButton({
  text,
  children,
  label,
}: {
  text: string;
  children: string;
  label?: string;
}) {
  const [result, setResult] = useState<boolean>();
  return (
    <>
      <Button
        variant="outline"
        aria-label={result ? undefined : label}
        onClick={() => void copyText(text).then(setResult)}
      >
        {result ? "Copied" : children}
      </Button>
      {result === false && (
        <span role="alert" className="text-sm text-destructive">
          Could not copy. Select the text and copy it yourself.
        </span>
      )}
    </>
  );
}
