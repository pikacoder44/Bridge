"use client";

import { LoaderCircleIcon } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { readCode, showCode } from "@/lib/protocol";
import type { Snapshot } from "@/lib/types";
import { CopyButton } from "./copy-button";

export function Start({
  busy,
  onCreate,
  onJoin,
}: {
  busy: boolean;
  onCreate: () => void;
  onJoin: (code: string) => void;
}) {
  const [invalid, setInvalid] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = readCode(String(new FormData(event.currentTarget).get("code")));
    setInvalid(!code);
    if (code) onJoin(code);
  }

  return (
    <div className="grid gap-8 border-t pt-8 sm:grid-cols-2 sm:gap-0 sm:divide-x">
      <section className="flex flex-col items-start gap-4 sm:pr-8">
        <div>
          <h2 className="text-lg font-semibold">On the first device</h2>
          <p className="text-muted-foreground">Get a code to show the other one.</p>
        </div>
        <Button className="w-full sm:w-auto" onClick={onCreate} disabled={busy}>
          {busy && <LoaderCircleIcon aria-hidden className="animate-spin" />}
          Create a code
        </Button>
      </section>
      <form onSubmit={submit} className="flex flex-col gap-4 sm:pl-8" noValidate>
        <div>
          <h2 className="text-lg font-semibold">On the second device</h2>
          <label htmlFor="code" className="text-muted-foreground">
            Enter the code from the first.
          </label>
        </div>
        <div className="flex gap-2">
          <Input
            id="code"
            name="code"
            className="font-mono"
            autoCapitalize="characters"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            aria-invalid={invalid}
            aria-describedby={invalid ? "code-error" : undefined}
            onChange={() => setInvalid(false)}
          />
          <Button type="submit" variant="outline" disabled={busy}>
            Connect
          </Button>
        </div>
        {invalid && (
          <p id="code-error" role="alert" className="text-sm text-destructive">
            A code has eight letters and numbers, like{" "}
            <span className="whitespace-nowrap">4F7K-92QX</span>.
          </p>
        )}
      </form>
    </div>
  );
}

export function Invite({
  invite,
  onNewCode,
}: {
  invite: Snapshot["invite"];
  onNewCode: () => void;
}) {
  return (
    <section aria-label="Add a device" className="flex flex-col gap-4">
      {invite ? (
        <Code key={invite.code} {...invite} onNewCode={onNewCode} />
      ) : (
        <>
          <p className="text-muted-foreground">No code is active.</p>
          <Button variant="outline" className="self-start" onClick={onNewCode}>
            Get a new code
          </Button>
        </>
      )}
    </section>
  );
}

function Code({
  code,
  expiresAt,
  onNewCode,
}: {
  code: string;
  expiresAt: number;
  onNewCode: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  // After "#", so the code never reaches a web server's logs.
  const link = `${location.origin}/#${code}`;
  const local = ["localhost", "127.0.0.1"].includes(location.hostname);

  if (!left)
    return (
      <>
        <p className="text-muted-foreground">That code has expired.</p>
        <Button variant="outline" className="self-start" onClick={onNewCode}>
          Get a new code
        </Button>
      </>
    );

  return (
    <div className="enter flex flex-col items-center gap-6 sm:flex-row sm:items-start">
      <div className="shrink-0 rounded-lg bg-(--qr-paper) p-3">
        <QRCodeSVG
          value={link}
          size={168}
          bgColor="var(--qr-paper)"
          fgColor="var(--qr-ink)"
          title="Pairing link"
        />
      </div>
      <div className="flex min-w-0 flex-col items-center gap-3 text-center sm:items-start sm:text-left">
        <p className="text-muted-foreground">Scan this, or open Bridge there and enter</p>
        <p className="font-mono text-4xl font-semibold" data-testid="code">
          {showCode(code)}
        </p>
        <p className="text-sm text-muted-foreground tabular-nums">
          Works once. Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}. Keep
          this page open.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
          <CopyButton text={link}>Copy link</CopyButton>
          <Button variant="ghost" onClick={onNewCode}>
            New code
          </Button>
        </div>
        {local && (
          <p className="text-sm text-muted-foreground">
            This page is on localhost, so only this computer can open it. To pair a phone, run{" "}
            <code className="font-mono">pnpm dev:lan</code>.
          </p>
        )}
      </div>
    </div>
  );
}
