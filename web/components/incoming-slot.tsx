"use client";

import { createContext, useContext } from "react";

/**
 * A modal panel makes everything behind it unreachable, so the incoming card moves into whichever
 * panel is open, and new arrivals are announced from there.
 */
export const IncomingHost = createContext<{
  announcement: string;
  register?: (node: HTMLElement | null) => (() => void) | undefined;
}>({ announcement: "" });

export function IncomingSlot() {
  const { announcement, register } = useContext(IncomingHost);
  return (
    <>
      <p role="status" className="sr-only">
        {announcement}
      </p>
      <div ref={register} className="contents" />
    </>
  );
}
