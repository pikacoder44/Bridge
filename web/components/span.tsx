"use client";

import { motion, useReducedMotion } from "motion/react";

/** The state of the connection, drawn as a bridge being built. The text beside it says the same. */
export function Span({ reach, from, to }: { reach: number; from: string; to: string }) {
  const connected = reach === 1;
  const still = useReducedMotion();
  const transition = { duration: still ? 0 : 0.6, ease: "easeInOut" } as const;
  return (
    <div className="mx-auto w-full max-w-2xl">
      <svg viewBox="0 0 640 96" fill="none" aria-hidden className="w-full" strokeLinecap="round">
        <path d="M8 80H632" className="stroke-border" strokeWidth="2" strokeDasharray="2 8" />
        <motion.path
          d="M8 80H632"
          className="stroke-primary"
          strokeWidth="5"
          strokeLinecap="butt"
          initial={false}
          animate={{ pathLength: reach, opacity: reach ? 1 : 0 }}
          transition={transition}
        />
        <path d="M120 92V12" className="stroke-primary" strokeWidth="5" />
        <path
          d="M520 92V12"
          className={connected ? "stroke-primary" : "stroke-input"}
          strokeWidth="5"
        />
        <motion.path
          d="M8 78Q80 62 120 14Q320 136 520 14Q560 62 632 78"
          className="stroke-primary"
          strokeWidth="2.5"
          initial={false}
          animate={{ pathLength: connected ? 1 : 0, opacity: connected ? 1 : 0 }}
          transition={{ ...transition, delay: connected && !still ? 0.3 : 0 }}
        />
      </svg>
      <div className="mt-1 flex justify-between gap-4 text-sm text-muted-foreground">
        <span className="min-w-0 break-words">{from}</span>
        <span className="min-w-0 text-right break-words" data-testid="peer">
          {to}
        </span>
      </div>
    </div>
  );
}
