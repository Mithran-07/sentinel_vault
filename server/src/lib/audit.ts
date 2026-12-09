import crypto from "crypto";
import { prisma } from "./prisma";
import { Prisma } from "@prisma/client";
import { acquireUserAdvisoryLock } from "./advisory-lock";


export const GENESIS_HASH = "0".repeat(64);

export interface AuditPayloadParams {
  userId: string;
  eventType: string;
  metadata?: Record<string, unknown>;
  prevHash: string;
  ts: number;
}

function canonicalMetadata(value: unknown): Prisma.InputJsonValue | null {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(canonicalMetadata);
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value).filter(([, field]) => field !== undefined);
    return Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, field]) => [key, canonicalMetadata(field)]));
  }
  throw new Error("Unsupported audit metadata");
}

/**
 * Computes deterministic canonical JSON payload for an audit event.
 */
export function computeAuditEventPayload(params: AuditPayloadParams): string {
  return JSON.stringify({
    userId: params.userId,
    eventType: params.eventType,
    metadata: canonicalMetadata(params.metadata ?? {}),
    prevHash: params.prevHash,
    ts: params.ts,
  });
}

/**
 * Computes the SHA-256 hash for an audit event payload:
 * hash_n = SHA256(event_n + hash_{n-1}).
 */
export function computeAuditEventHash(params: AuditPayloadParams): string {
  const payload = computeAuditEventPayload(params);
  return crypto.createHash("sha256").update(payload).digest("hex");
}

export interface AuditChainVerificationItem {
  id: string;
  prevHash: string;
  hash: string;
  sequence?: number;
  userId?: string;
  eventType?: string;
  metadata?: unknown;
  ts?: number;
  createdAt?: Date;
}

/**
 * Pure verification of audit chain continuity.
 * Detects genesis tampering, broken links, reordering, and deleted records.
 */
export function verifyAuditChainEntries(
  events: AuditChainVerificationItem[]
): { valid: boolean; brokenAt: string | null; reason?: string } {
  let expectedPrev = GENESIS_HASH;
  for (const event of events) {
    if (event.prevHash !== expectedPrev) {
      return { valid: false, brokenAt: event.id };
    }
    expectedPrev = event.hash;
  }
  const ids = new Set<string>();
  let lastSequence = -Infinity;
  for (const event of events) {
    const { id, sequence, userId, eventType, prevHash } = event;
    if (ids.has(id) || (sequence !== undefined && (!Number.isSafeInteger(sequence) || sequence <= lastSequence)) || userId !== events[0].userId) {
      return { valid: false, brokenAt: id, reason: "invalid_sequence_or_owner" };
    }
    ids.add(id);
    if (sequence !== undefined) lastSequence = sequence;
    const ts = event.createdAt?.getTime() ?? event.ts;
    if (!userId || !eventType || ts === undefined || !Number.isSafeInteger(ts) || !event.metadata || typeof event.metadata !== "object" || Array.isArray(event.metadata)) {
      return { valid: false, brokenAt: id, reason: "unverifiable_content" };
    }
    const payload = { userId, eventType, metadata: event.metadata as Record<string, unknown>, prevHash, ts };
    if (computeAuditEventHash(payload) !== event.hash) {
      // Legacy writers used insertion order. Only accept the retained representation
      // when its exact digest matches; never guess timestamps or permutations.
      if (crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex") === event.hash) continue;
      return { valid: false, brokenAt: id, reason: "unverifiable_content" };
    }
  }
  return { valid: true, brokenAt: null };
}

/**
 * Appends a hash-chained audit event: hash_n = SHA256(event_n + hash_{n-1}).
 * Never pass sensitive contents (passwords, ciphertext) in metadata — only
 * event descriptors (what happened, when, from where).
 *
 * If externalTx is supplied, all operations execute within that transaction.
 * Otherwise, wraps execution in a standalone prisma.$transaction.
 */
export async function recordAuditEvent(
  userId: string,
  eventType: string,
  metadata: Record<string, unknown> = {},
  externalTx?: Prisma.TransactionClient
) {
  const executeInTx = async (tx: Prisma.TransactionClient) => {
    // Advisory lock in CLASS_USER namespace (1::int) — serializes concurrent appends
    // for this user without blocking appends for other users or organizations.
    await acquireUserAdvisoryLock(tx, userId);


    const last = await tx.auditEvent.findFirst({
      where: { userId },
      orderBy: { sequence: "desc" },
    });
    const prevHash = last?.hash ?? GENESIS_HASH;

    const ts = Date.now();
    const hash = computeAuditEventHash({ userId, eventType, metadata, prevHash, ts });

    return tx.auditEvent.create({
      data: { userId, eventType, metadata: canonicalMetadata(metadata) as Prisma.InputJsonObject, createdAt: new Date(ts), prevHash, hash },
    });
  };

  if (externalTx) {
    return executeInTx(externalTx);
  }

  return prisma.$transaction(executeInTx);
}

/** Verifies the supplied history. Suffix removal requires an independent trusted tip. */
export async function verifyAuditChain(userId: string) {
  const events = await prisma.auditEvent.findMany({
    where: { userId },
    orderBy: { sequence: "asc" },
  });

  return verifyAuditChainEntries(events);
}
