"use client";

import { BellIcon, BellOffIcon, CircleHelpIcon, HistoryIcon, SettingsIcon } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import type { Bridge, Diagnostics, HistoryEntry, Snapshot, TrustedDevice } from "@/lib/types";
import { formatBytes } from "./format";
import { useSound } from "./incoming";
import { kindOf } from "./kinds";
import { NameField } from "./name-field";
import { setSound } from "./sound";

const icon = (label: string, Icon: typeof HistoryIcon) => (
  <Button variant="ghost" size="icon" aria-label={label}>
    <Icon aria-hidden className="size-5" />
  </Button>
);

export function Panels({ snapshot, bridge }: { snapshot: Snapshot; bridge: Bridge }) {
  return (
    <div className="-mr-3 flex">
      <SoundToggle />
      <History
        // A stored entry has only the shared name; this page's transfers say which device it was.
        history={snapshot.history.map((entry) => {
          const peerId = snapshot.transfers.find((t) => t.id === entry.id)?.peerId;
          const device = snapshot.devices.find((d) => d.id === peerId)?.name ?? entry.device;
          return { ...entry, device };
        })}
        onClear={bridge.clearHistory.bind(bridge)}
      />
      <Settings name={snapshot.self.name} trusted={snapshot.trusted} bridge={bridge} />
      <Help bridge={bridge} names={snapshot.devices.map((d) => d.name)} />
    </div>
  );
}

function SoundToggle() {
  const on = useSound();
  const Icon = on ? BellIcon : BellOffIcon;
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label="Sound for incoming items"
      aria-pressed={on}
      className={on ? "" : "text-muted-foreground"}
      title={on ? "Sound is on" : "Sound is off"}
      onClick={() => setSound(!on)}
    >
      <span key={String(on)} className="swap">
        <Icon aria-hidden className="size-5" />
      </span>
    </Button>
  );
}

const OUTCOME: Record<HistoryEntry["outcome"], string> = {
  done: "Completed",
  declined: "Declined",
  cancelled: "Cancelled",
  failed: "Failed",
};

function History({ history, onClear }: { history: HistoryEntry[]; onClear: () => void }) {
  return (
    <Dialog title="History" trigger={icon("History", HistoryIcon)}>
      {history.length === 0 ? (
        <p className="text-muted-foreground">
          Nothing sent or received yet. Pair a device and send a file to start.
        </p>
      ) : (
        <>
          <ul className="divide-y border-y">
            {history
              .toSorted((a, b) => b.at - a.at)
              .map((entry) => (
                <li key={`${entry.id} ${entry.at}`} className="py-2">
                  <p className="font-medium wrap-anywhere">{entry.name}</p>
                  <p className="text-sm text-muted-foreground">
                    {`${OUTCOME[entry.outcome]}, ${formatBytes(entry.size)}, ${entry.direction === "send" ? "to" : "from"} ${entry.device}, ${new Date(
                      entry.at,
                    ).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`}
                  </p>
                </li>
              ))}
          </ul>
          <Button variant="outline" className="self-start" onClick={onClear}>
            Clear history
          </Button>
        </>
      )}
    </Dialog>
  );
}

/** Enough of the fingerprint to tell two devices with one name apart. */
const shortId = (id: string) =>
  id
    .replace(/^sha-256\s*/i, "")
    .replace(/[^0-9a-z]/gi, "")
    .slice(0, 8)
    .toUpperCase()
    .replace(/^(.{4})(?=.)/, "$1 ");

function Trusted({
  trusted,
  onRemove,
}: {
  trusted: TrustedDevice[];
  onRemove: (id: string) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <section aria-label="Trusted devices" className="flex flex-col gap-2">
      <h3 ref={heading} tabIndex={-1} className="font-semibold outline-none">
        Trusted devices
      </h3>
      {trusted.length === 0 ? (
        <p className="text-muted-foreground">
          No trusted devices. Connect to a device and turn on Always accept from this device.
        </p>
      ) : (
        <ul className="divide-y border-y">
          {trusted.map((device) => (
            <li key={device.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="font-medium wrap-anywhere">{device.name}</p>
                <p className="text-sm text-muted-foreground">
                  {kindOf(device.kind)[0]}, trusted{" "}
                  {new Date(device.trustedAt).toLocaleDateString([], { dateStyle: "medium" })}, ID{" "}
                  <span className="font-mono whitespace-nowrap">{shortId(device.id)}</span>
                </p>
              </div>
              <Button
                variant="outline"
                aria-label={`Remove ${device.name} from trusted devices, ID ${shortId(device.id)}`}
                onClick={() => {
                  // The row and its button go away; focus must not go with them.
                  heading.current?.focus();
                  onRemove(device.id);
                }}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Settings({
  name,
  trusted,
  bridge,
}: {
  name: string;
  trusted: TrustedDevice[];
  bridge: Bridge;
}) {
  const [result, setResult] = useState("");
  function clear() {
    const moving = bridge.busy
      ? "Files are still moving. Clearing now makes files being received fail.\n\n"
      : "";
    const question =
      "Delete the history, partly received files, trusted devices and this browser's identity? Files you saved, Save again and your device name stay.";
    if (!confirm(moving + question)) return;
    bridge
      .clearStoredData()
      .then(() => {
        bridge.clearHistory();
        setResult("Stored data cleared.");
      })
      .catch(() => setResult("Could not clear the data. Close other Bridge tabs and try again."));
  }
  return (
    <Dialog title="Settings" trigger={icon("Settings", SettingsIcon)} onOpen={() => setResult("")}>
      <NameField name={name} onRename={(next) => bridge.rename(next)} />
      <Trusted trusted={trusted} onRemove={(id) => bridge.revokeTrust(id)} />
      <p className="text-muted-foreground">
        Bridge keeps your device name, history, unfinished files, trusted devices and an identity
        for this browser. Clearing removes the history, unfinished files, trusted devices and this
        identity, so devices that trusted this browser will ask again. Your device name, files you
        saved and the Save again buttons stay.
      </p>
      <Button variant="destructive" className="self-start" onClick={clear}>
        Clear stored data
      </Button>
      <p role="status">{result}</p>
    </Dialog>
  );
}

function Help({ bridge, names }: { bridge: Bridge; names: string[] }) {
  const [report, setReport] = useState<Diagnostics | "failed">();
  const check = () => {
    setReport(undefined);
    bridge.diagnostics().then(setReport, () => setReport("failed"));
  };
  return (
    <Dialog title="Help" trigger={icon("Help", CircleHelpIcon)} onOpen={check}>
      <h3 className="font-semibold">Where your files go</h3>
      <p>
        Files and texts are encrypted and go from one device to the other. When a network blocks
        that route, they pass through a relay if one is set up. The relay cannot read them. The
        Bridge server only introduces the devices and never receives file contents or file names.
      </p>
      <p>
        The Bridge server, the relay and the devices you pair with can see IP addresses. Paired
        devices also see your device name, and so does the server.
      </p>
      <h3 className="font-semibold">On iPhone and iPad</h3>
      <p>
        Keep Bridge open and on screen while files move. iOS pauses pages in the background, and a
        locked screen stops the transfer. Received files go to Downloads in the Files app.
      </p>
      <h3 className="font-semibold">If devices will not connect</h3>
      <p>
        Put both on the same Wi-Fi, turn off VPNs, and avoid guest networks. Then press Reconnect,
        or leave and pair again.
      </p>
      <details>
        <summary className="flex min-h-11 cursor-pointer items-center rounded-sm underline underline-offset-4">
          Technical details
        </summary>
        {report === undefined && <p>Checking.</p>}
        {report === "failed" && <p>The details could not be read. Close and open Help again.</p>}
        {typeof report === "object" && <Details report={report} names={names} />}
      </details>
    </Dialog>
  );
}

function Details({ report, names }: { report: Diagnostics; names: string[] }) {
  const yes = (value: boolean) => (value ? "Yes" : "No");
  const rows: [string, string][] = [
    ["Secure page (HTTPS or localhost)", yes(report.secureContext)],
    ["Bridge server", report.server],
    ["Relay configured", yes(report.relayConfigured)],
    ["Address helper (STUN) configured", yes(report.stunConfigured)],
    ["Browser storage", report.storage],
    ["Can save large files to disk", yes(report.saveToDisk)],
    // Same order as the device list.
    ...report.devices.map((d, i): [string, string] => [
      names[i] ?? d.name,
      [
        d.link,
        d.connectionState,
        d.localCandidate && `local ${d.localCandidate}`,
        d.remoteCandidate && `remote ${d.remoteCandidate}`,
        d.roundTripMs !== undefined && `${Math.round(d.roundTripMs)} ms`,
      ]
        .filter(Boolean)
        .join(", "),
    ]),
  ];
  return (
    <dl className="divide-y text-sm">
      {rows.map(([term, value], index) => (
        <div key={index} className="flex flex-wrap justify-between gap-x-4 py-2">
          <dt className="text-muted-foreground">{term}</dt>
          <dd className="break-all">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
