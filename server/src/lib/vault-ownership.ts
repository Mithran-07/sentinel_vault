import { Prisma } from "@prisma/client";

export class AssociationError extends Error {
  constructor(readonly status: number) { super("Resource unavailable"); }
}

export async function lockParents(tx: Prisma.TransactionClient, userId: string, walletId: string, folderId?: string | null, retainedFolder = false) {
  const wallets = await tx.$queryRaw<{id:string}[]>`SELECT id FROM "Wallet" WHERE id = ${walletId} AND "userId" = ${userId} FOR SHARE`;
  if (!wallets.length) throw new AssociationError(403);
  if (folderId) {
    const folders = await tx.$queryRaw<{id:string}[]>`SELECT id FROM "Folder" WHERE id = ${folderId} AND "userId" = ${userId} FOR SHARE`;
    if (!folders.length) throw new AssociationError(retainedFolder ? 409 : 404);
  }
}
