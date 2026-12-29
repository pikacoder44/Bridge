"use client";

import { LinkIcon, MessagesSquareIcon, TextIcon } from "lucide-react";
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
  return (
    <section aria-label="Texts and links" className="surface surface-texts">
      <h2 className="flex min-h-11 items-center gap-2 text-lg font-semibold">
        <MessagesSquareIcon aria-hidden className="size-5 text-(--accent-line)" />
        Texts and links
      </h2>
      {texts.length === 0 && (
        <p className="text-muted-foreground">
          Nothing yet. Type or paste above and it arrives on the other device straight away.
        </p>
      )}
      <ul className="flex flex-col gap-2">
        {texts
          .toSorted((a, b) => b.at - a.at)
          .map((text) => {
            const link = webLink(text.body);
            const Icon = link ? LinkIcon : TextIcon;
            return (
              <li
                key={text.id}
                className={`enter surface flex flex-col gap-2 ${link ? "surface-link" : "surface-text"}`}
                data-testid="text"
              >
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
                  <Icon aria-hidden className="size-4 shrink-0 text-(--accent-line)" />
                  <p
                    className={`mr-auto min-w-0 wrap-anywhere text-sm ${text.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
                  >
                    {`${link ? "Link" : "Text"} ${text.direction === "send" ? "to" : "from"} ${peerName(text.peerId)}. ${STATUS[text.status]}`}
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
