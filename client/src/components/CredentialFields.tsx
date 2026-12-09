"use client";

import { useState } from "react";
import type { ItemPayload } from "@/components/ItemModal";

type Field = [label: string, value: string | undefined, secret?: boolean];

export function CredentialFields({ data, onCopy }: {
  data: ItemPayload;
  onCopy: (value: string, label: string) => void;
}) {
  let fields: Field[];

  switch (data.type) {
    case "CARD":
      fields = [["Cardholder", data.cardholder], ["Card number", data.number, true], ["Expiration", data.expiry], ["Security code", data.cvv, true]];
      break;
    case "IDENTITY":
      fields = [["First name", data.firstName], ["Last name", data.lastName], ["Email", data.email], ["Phone", data.phone], ["Address", data.address]];
      break;
    case "SSH_KEY":
      fields = [["Public key", data.publicKey], ["Private key", data.privateKey, true], ["Passphrase", data.passphrase, true]];
      break;
    case "API_CREDENTIAL":
      fields = [["API key", data.key, true], ["API secret", data.secret, true], ["Endpoint", data.endpoint]];
      break;
    default:
      return null;
  }

  return (
    <dl className="space-y-2">
      {fields.map(([label, value, secret]) => value ? (
        <FieldRow key={label} label={label} value={value} secret={secret} onCopy={onCopy} />
      ) : null)}
    </dl>
  );
}

function FieldRow({ label, value, secret, onCopy }: {
  label: string;
  value: string;
  secret?: boolean;
  onCopy: (value: string, label: string) => void;
}) {
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="min-w-0 rounded-btn border border-line bg-surface-2 p-3">
      <dt className="text-xs font-medium text-fg-muted">{label}</dt>
      <dd className="flex flex-wrap items-start gap-2 pt-1">
        <span className="min-w-0 grow basis-32 whitespace-pre-wrap break-all font-mono text-sm">
          {!secret || revealed ? value : "••••••••••••"}
        </span>
        {secret && <button type="button" className="min-h-9 px-2 text-xs font-semibold text-accent"
          aria-label={`${revealed ? "Hide" : "Reveal"} ${label}`}
          onClick={() => setRevealed(!revealed)}>{revealed ? "Hide" : "Reveal"}</button>}
        <button type="button" className="min-h-9 px-2 text-xs font-semibold text-accent"
          aria-label={`Copy ${label}`} onClick={() => onCopy(value, label)}>Copy</button>
      </dd>
    </div>
  );
}
