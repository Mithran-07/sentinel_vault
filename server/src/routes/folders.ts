import { AssociationError } from "../lib/vault-ownership";
import { lockActiveAccount } from "../lib/auth-transition";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth, AuthedRequest } from "../middleware/auth";
import { recordAuditEvent } from "../lib/audit";

const router = Router();
router.use(requireAuth);

const folderSchema = z.object({
  nameCiphertext: z.string().min(1),
  nameIv: z.string().min(1),
});

router.get("/", async (req: AuthedRequest, res) => {
  const folders = await prisma.folder.findMany({ where: { userId: req.userId } });
  res.json(folders);
});

router.post("/", async (req: AuthedRequest, res) => {
  const parsed = folderSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const folder = await prisma.folder.create({ data: { ...parsed.data, userId: req.userId! } });
  await recordAuditEvent(req.userId!, "FOLDER_CREATED", { folderId: folder.id });
  res.status(201).json(folder);
});

router.delete("/:id", async (req: AuthedRequest, res) => {
  await prisma.$transaction(async tx => {
    const userId = req.userId!;
    await lockActiveAccount(tx, userId);
    const folder = await tx.$queryRaw<{id:string}[]>`SELECT id FROM "Folder" WHERE id = ${req.params.id} AND "userId" = ${userId} FOR UPDATE`;
    if (!folder.length) throw new AssociationError(404);
    const foreign = await tx.vaultItem.findFirst({ where: { folderId: req.params.id, userId: { not: userId } }, select: { id: true } });
    if (foreign) throw new AssociationError(409);
    await tx.folder.delete({ where: { id: req.params.id } });
    await recordAuditEvent(userId, "FOLDER_DELETED", { folderId: req.params.id }, tx);
  });
  res.status(204).send();
});

export default router;
