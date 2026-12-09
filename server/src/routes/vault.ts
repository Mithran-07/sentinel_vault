import { AssociationError, lockParents } from "../lib/vault-ownership";
import { lockActiveAccount } from "../lib/auth-transition";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth, AuthedRequest } from "../middleware/auth";
import { recordAuditEvent } from "../lib/audit";

const router = Router();
router.use(requireAuth);

// All 6 Phase 2 vault item types. Type is stored unencrypted for server-side
// filtering. All secret content lives inside the ciphertext blob.
const VAULT_ITEM_TYPES = ["LOGIN", "SECURE_NOTE", "CARD", "IDENTITY", "SSH_KEY", "API_CREDENTIAL"] as const;

const itemSchema = z.object({
  type: z.enum(VAULT_ITEM_TYPES),
  ciphertext: z.string().min(1),
  iv: z.string().min(1),
  walletId: z.string().uuid().optional(),
  folderId: z.string().uuid().nullable().optional(),
  favorite: z.boolean().optional(),
  passwordChangedAt: z.string().datetime().optional(),
});

// ── List items ──────────────────────────────────────────────────────────────
// Supports:
//   ?since=ISO   — sync: return only items updated after this timestamp
//   ?deleted=true — return trashed items instead of active items
//   ?walletId=UUID — filter by specific wallet
// Client decrypts all ciphertext locally — server never reads item contents.
router.get("/items", async (req: AuthedRequest, res) => {
  const since = req.query.since ? new Date(req.query.since as string) : undefined;
  const deleted = req.query.deleted === "true";
  const walletId = req.query.walletId as string | undefined;

  const where: Record<string, unknown> = { userId: req.userId };

  if (walletId) {
    const wallet = await prisma.wallet.findFirst({ where: { id: walletId, userId: req.userId } });
    if (!wallet) return res.status(403).json({ error: "Access denied to requested wallet" });
    where.walletId = walletId;
  }

  if (deleted) {
    where.deletedAt = { not: null };
  } else {
    where.deletedAt = null;
  }

  if (since) {
    where.updatedAt = { gt: since };
  }

  const items = await prisma.vaultItem.findMany({
    where,
    orderBy: { updatedAt: "desc" },
    include: {
      tags: { include: { tag: true } },
      attachments: { select: { id: true, filenameCiphertext: true, filenameIv: true, ciphertextSizeBytes: true, createdAt: true } },
    },
  });
  res.json(items);
});

// ── Create item ─────────────────────────────────────────────────────────────
router.post("/items", async (req: AuthedRequest, res) => {
  const parsed = itemSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });

  const item = await prisma.$transaction(async tx => {
    const userId = req.userId!;
    await lockActiveAccount(tx, userId);
    const walletId = parsed.data.walletId ?? (await tx.wallet.findFirst({ where: { userId, isDefault: true } }))?.id;
    if (!walletId) throw new AssociationError(404);
    await lockParents(tx, userId, walletId, parsed.data.folderId);
    const item = await tx.vaultItem.create({ data: { ...parsed.data, userId, walletId } });
    await recordAuditEvent(userId, "VAULT_ITEM_CREATED", { itemId: item.id, type: item.type, walletId }, tx);
    return item;
  });
  res.status(201).json(item);
});

// ── Update item (auto-snapshots previous version) ───────────────────────────
router.put("/items/:id", async (req: AuthedRequest, res) => {
  const parsed = itemSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const item = await prisma.$transaction(async tx => {
    const userId = req.userId!;
    await lockActiveAccount(tx, userId);
    await tx.$queryRaw`SELECT id FROM "VaultItem" WHERE id = ${req.params.id} AND "userId" = ${userId} FOR UPDATE`;
    const existing = await tx.vaultItem.findFirst({
      where: { id: req.params.id, userId: userId, deletedAt: null },
    });
    if (!existing) throw new AssociationError(404);
    await lockParents(tx, userId, parsed.data.walletId ?? existing.walletId, parsed.data.folderId === undefined ? existing.folderId : parsed.data.folderId, parsed.data.folderId === undefined);

    // Snapshot the current version before overwriting.
    await tx.vaultItemVersion.create({
      data: {
        itemId: existing.id,
        ciphertext: existing.ciphertext,
        iv: existing.iv,
      },
    });

    const item = await tx.vaultItem.update({
      where: { id: existing.id },
      data: parsed.data,
    });
    await recordAuditEvent(userId!, "VAULT_ITEM_UPDATED", { itemId: item.id, walletId: item.walletId }, tx);
    return item;
  });
  res.json(item);
});

// ── Soft delete (move to trash) ─────────────────────────────────────────────
router.delete("/items/:id", async (req: AuthedRequest, res) => {
  await prisma.$transaction(async tx => {
    const userId = req.userId!;
    await lockActiveAccount(tx, userId);
    const trashed = await tx.vaultItem.updateMany({
      where: { id: req.params.id, userId, deletedAt: null }, data: { deletedAt: new Date() },
    });
    if (!trashed.count) throw new AssociationError(404);
    await recordAuditEvent(userId, "VAULT_ITEM_TRASHED", { itemId: req.params.id }, tx);
  });
  res.status(204).send();
});

// ── Restore from trash ──────────────────────────────────────────────────────
router.post("/items/:id/restore", async (req: AuthedRequest, res) => {
  const item = await prisma.$transaction(async tx => {
    const userId = req.userId!;
    await lockActiveAccount(tx, userId);
    await tx.$queryRaw`SELECT id FROM "VaultItem" WHERE id = ${req.params.id} AND "userId" = ${userId} FOR UPDATE`;
    const existing = await tx.vaultItem.findFirst({
      where: { id: req.params.id, userId: userId, deletedAt: { not: null } },
    });
    if (!existing) throw new AssociationError(404);
    await lockParents(tx, userId, existing.walletId, existing.folderId, true);

    const item = await tx.vaultItem.update({
      where: { id: existing.id },
      data: { deletedAt: null },
    });
    await recordAuditEvent(userId!, "VAULT_ITEM_RESTORED", { itemId: item.id }, tx);
    return item;
  });
  res.json(item);
});

// ── Permanent delete (only works for trashed items) ─────────────────────────
router.delete("/items/:id/permanent", async (req: AuthedRequest, res) => {
  const existing = await prisma.vaultItem.findFirst({
    where: { id: req.params.id, userId: req.userId, deletedAt: { not: null } },
  });
  if (!existing) return res.status(404).json({ error: "Not found in trash — soft-delete first" });

  await prisma.$transaction(async tx => {
    const userId = req.userId!;
    await lockActiveAccount(tx, userId);
    const deleted = await tx.vaultItem.deleteMany({ where: { id: existing.id, userId, deletedAt: existing.deletedAt, updatedAt: existing.updatedAt } });
    if (!deleted.count) throw new AssociationError(409);
    await recordAuditEvent(userId, "VAULT_ITEM_PERMANENTLY_DELETED", { itemId: existing.id }, tx);
  });
  res.status(204).send();
});

// ── Version history ─────────────────────────────────────────────────────────
router.get("/items/:id/versions", async (req: AuthedRequest, res) => {
  const existing = await prisma.vaultItem.findFirst({
    where: { id: req.params.id, userId: req.userId },
  });
  if (!existing) return res.status(404).json({ error: "Not found" });

  const versions = await prisma.vaultItemVersion.findMany({
    where: { itemId: existing.id },
    orderBy: { createdAt: "desc" },
  });
  res.json(versions);
});

// ── Restore a prior version ─────────────────────────────────────────────────
router.post("/items/:id/versions/:versionId/restore", async (req: AuthedRequest, res) => {
  const item = await prisma.$transaction(async tx => {
    const userId = req.userId!;
    await lockActiveAccount(tx, userId);
    await tx.$queryRaw`SELECT id FROM "VaultItem" WHERE id = ${req.params.id} AND "userId" = ${userId} FOR UPDATE`;
    const existing = await tx.vaultItem.findFirst({
      where: { id: req.params.id, userId: userId, deletedAt: null },
    });
    if (!existing) throw new AssociationError(404);
    await lockParents(tx, userId, existing.walletId, existing.folderId, true);

    const version = await tx.vaultItemVersion.findFirst({
      where: { id: req.params.versionId, itemId: existing.id },
    });
    if (!version) throw new AssociationError(404);

    // Snapshot current state before restoring.
    await tx.vaultItemVersion.create({
      data: { itemId: existing.id, ciphertext: existing.ciphertext, iv: existing.iv },
    });

    const item = await tx.vaultItem.update({
      where: { id: existing.id },
      data: { ciphertext: version.ciphertext, iv: version.iv },
    });
    await recordAuditEvent(userId!, "VAULT_ITEM_VERSION_RESTORED", { itemId: item.id, versionId: version.id }, tx);
    return item;
  });
  res.json(item);
});

export default router;
