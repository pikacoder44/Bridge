"use client";

import { FileUpIcon, SendIcon } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { MAX_TEXT } from "@/lib/protocol";
import type { Device } from "@/lib/types";
import { isReady } from "./devices";
import { Magnetic, RippleButton } from "./effects";

export function SendPanel({
  device,
  onFiles,
  onText,
}: {
  device: Device;
  onFiles: (peerId: string, files: File[]) => void;
  onText: (peerId: string, body: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const [text, setText] = useState("");
  const ready = isReady(device);
  const { id } = device;

  useEffect(() => {
    // The whole window accepts files; without this a missed drop would navigate away.
    const drag = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      setOver(ready && event.type === "dragover");
      if (event.type !== "drop" || !ready) return;
      const items = [...event.dataTransfer.items].filter((item) => item.kind === "file");
      const files = items
        .filter((item) => !item.webkitGetAsEntry?.()?.isDirectory)
        .flatMap((item) => item.getAsFile() ?? []);
      setSkipped(files.length < items.length);
      if (files.length) onFiles(id, files);
    };
    const events = ["dragover", "dragleave", "drop"] as const;
    for (const name of events) window.addEventListener(name, drag);
    return () => {
      for (const name of events) window.removeEventListener(name, drag);
    };
  }, [ready, id, onFiles]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || !text.trim()) return;
    onText(id, text);
    setText("");
  }

  return (
    <section aria-label="Send" className="flex flex-col gap-4">
      {!ready && (
        <p className="text-muted-foreground">You can send once {device.name} is connected.</p>
      )}
      <div
        className={`surface surface-files flex flex-col items-center gap-2 border-2 border-dashed text-center transition-[border-color,scale] ${over ? "scale-[1.01] border-primary" : ""}`}
      >
        <Magnetic className="p-2 pointer-coarse:w-full pointer-coarse:p-0">
          <Button
            className="pointer-coarse:w-full"
            disabled={!ready}
            onClick={() => input.current?.click()}
          >
            <FileUpIcon aria-hidden />
            Choose files
          </Button>
        </Magnetic>
        <p className="text-muted-foreground pointer-coarse:hidden">
          or drop them anywhere on this page
        </p>
        {skipped && (
          <p role="alert" className="text-sm text-destructive">
            Folders cannot be sent. Zip the folder first.
          </p>
        )}
        {/* No `accept`: iOS then offers the photo library, the camera and Files. */}
        <input
          ref={input}
          type="file"
          multiple
          hidden
          aria-label="Files to send"
          onChange={(event) => {
            setSkipped(false);
            const files = [...(event.target.files ?? [])];
            if (files.length) onFiles(id, files);
            event.target.value = ""; // Lets the same file be chosen again.
          }}
        />
      </div>
      <form onSubmit={submit} className="surface surface-text flex flex-col gap-2">
        <label htmlFor="message" className="font-semibold">
          Text or link
        </label>
        <textarea
          id="message"
          rows={2}
          maxLength={MAX_TEXT}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // A held key must not send twice.
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.repeat)
              submit(event);
          }}
          className="field-sizing-content max-h-48 min-h-20 w-full rounded-lg border border-input bg-card px-3 py-2 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring"
        />
        <RippleButton type="submit" className="self-end" disabled={!ready || !text.trim()}>
          <SendIcon aria-hidden />
          Send text
        </RippleButton>
      </form>
    </section>
  );
}
