"use client";

import { webLink } from "@/lib/protocol";
import type { TextItem } from "@/lib/types";
import { CopyButton } from "./copy-button";

const STATUS = {
  sending: "Sending",
  delivered: "Delivered",
  received: "Received",
  failed: "Not delivered. Send it again once connected.",
};

export function TextList({
  texts,
  peerName,
}: {
  texts: TextItem[];
  peerName: (id: string) => string;
}) {
  if (!texts.length) return null;
  return (
    <section aria-label="Texts and links">
      <h2 className="flex min-h-11 items-center text-lg font-semibold">Texts and links</h2>
      <ul className="divide-y border-y">
        {texts
          .toSorted((a, b) => b.at - a.at)
          .map((text) => {
            const link = webLink(text.body);
            return (
              <li key={text.id} className="flex flex-col gap-2 py-3" data-testid="text">
                <p className="max-h-60 overflow-y-auto break-words whitespace-pre-wrap">
                  {link ? (
                    <a
                      href={link}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline underline-offset-4"
                    >
                      {text.body}
                    </a>
                  ) : (
                    text.body
                  )}
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  <p
                    className={`mr-auto text-sm ${text.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
                  >
                    {`${text.direction === "send" ? "To" : "From"} ${peerName(text.peerId)}. ${STATUS[text.status]}`}
                  </p>
                  <CopyButton text={text.body} label="Copy text">
                    Copy
                  </CopyButton>
                </div>
              </li>
            );
          })}
      </ul>
    </section>
  );
}
