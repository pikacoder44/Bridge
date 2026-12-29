"use client";

import { motion, useReducedMotion, useSpring } from "motion/react";
import { useState, type ComponentProps, type PointerEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** A button with a ripple from where it was pressed; from the middle for the keyboard. */
export function RippleButton({
  className,
  children,
  onClick,
  ...props
}: ComponentProps<typeof Button>) {
  const [ripple, setRipple] = useState<{ x: number; y: number; n: number }>();
  return (
    <Button
      {...props}
      className={cn("relative overflow-hidden", className)}
      onClick={(event) => {
        const box = event.currentTarget.getBoundingClientRect();
        // `detail` is 0 for a click made by the keyboard.
        const x = event.detail ? event.clientX - box.left : box.width / 2;
        const y = event.detail ? event.clientY - box.top : box.height / 2;
        setRipple((last) => ({ x, y, n: (last?.n ?? 0) + 1 }));
        onClick?.(event);
      }}
    >
      {children}
      {ripple && (
        <span
          key={ripple.n}
          aria-hidden
          className="ripple"
          style={{ left: ripple.x, top: ripple.y }}
          onAnimationEnd={() => setRipple(undefined)}
        />
      )}
    </Button>
  );
}

const PULL = 0.2;
const LIMIT = 8;
const clamp = (value: number) => Math.max(-LIMIT, Math.min(LIMIT, value * PULL));

/** Leans a few pixels towards a mouse. Still for touch, pens and reduced motion. */
export function Magnetic({ children, className }: { children: ReactNode; className?: string }) {
  const still = useReducedMotion();
  const x = useSpring(0, { stiffness: 250, damping: 20 });
  const y = useSpring(0, { stiffness: 250, damping: 20 });

  function move(event: PointerEvent<HTMLDivElement>) {
    if (still || event.pointerType !== "mouse") return;
    // Measured on the outer box, which does not move.
    const box = event.currentTarget.getBoundingClientRect();
    x.set(clamp(event.clientX - box.left - box.width / 2));
    y.set(clamp(event.clientY - box.top - box.height / 2));
  }
  function rest() {
    x.set(0);
    y.set(0);
  }

  return (
    <div className={className} onPointerMove={move} onPointerLeave={rest}>
      <motion.div style={{ x, y }}>{children}</motion.div>
    </div>
  );
}
