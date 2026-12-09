import { recordAuditEvent } from "./audit";
import type { SsoContext } from "./sso-context";
import { Prisma, User } from "@prisma/client";
import crypto from "crypto";
import { acquireUserAdvisoryLock } from "./advisory-lock";
import { signAccessToken, signRefreshToken, signMfaChallengeToken } from "./jwt";

export class AuthenticationRejected extends Error {}

// Match lifecycle/audit lock ordering. The row lock also coordinates writers
// that do not use our advisory lock (for example account suspension).
export async function lockActiveAccount(tx: Prisma.TransactionClient, userId: string) {
  await acquireUserAdvisoryLock(tx, userId);
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
  const user = await tx.user.findUnique({ where: { id: userId } });
  if (!user || user.isSuspended || user.deletedAt) throw new AuthenticationRejected();
  return user;
}

// An enrollment ceremony can outlive its initiating access session.
export async function lockEnrollmentSession(tx: Prisma.TransactionClient, userId: string, sessionId?: string) {
  await lockActiveAccount(tx, userId);
  if (!sessionId) throw new AuthenticationRejected();
  const sessions = await tx.$queryRaw<{id:string}[]>`
    SELECT id FROM "Session" WHERE id = ${sessionId} AND "userId" = ${userId} AND "revokedAt" IS NULL
    AND "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
    AND "lastActiveAt" > (clock_timestamp() AT TIME ZONE 'UTC') - interval '30 minutes' FOR UPDATE`;
  if (!sessions.length) throw new AuthenticationRejected();
}

// Caller must hold the account lock and include every dependent write/audit
// in the same transaction. Credentials are returned to HTTP only after commit.
export async function issueSession(
  tx: Prisma.TransactionClient,
  user: User,
  metadata: Omit<Prisma.SessionUncheckedCreateInput, "userId" | "tokenFamily" | "lastTokenHash" | "expiresAt">,
) {
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const session = await tx.session.create({ data: {
    ...metadata, userId: user.id, tokenFamily: crypto.randomUUID(), lastTokenHash: "", expiresAt,
  } });
  const accessToken = signAccessToken({ sub: user.id, sessionId: session.id, email: user.email, isSuperAdmin: user.isSuperAdmin });
  const refreshToken = signRefreshToken(user.id, session.id, session.tokenFamily);
  const tokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");
  await tx.refreshToken.create({ data: { userId: user.id, sessionId: session.id, tokenHash, expiresAt } });
  await tx.session.update({ where: { id: session.id }, data: { lastTokenHash: tokenHash } });
  return { session, accessToken, refreshToken };
}

// Called while holding the same account lock used by verified factor enrollment.
export async function currentFactorChallenge(tx: Prisma.TransactionClient, userId: string, sso?: SsoContext) {
  const totp = await tx.mfaMethod.findFirst({ where: { userId, type: "TOTP", verifiedAt: { not: null } } });
  const passkeys = await tx.passkey.count({ where: { userId } });
  if (!totp && !passkeys) return null;
  await recordAuditEvent(userId, "MFA_CHALLENGE_CREATED", { type: totp ? "TOTP" : "WEBAUTHN", providerId: sso?.providerId }, tx);
  return {
    mfaRequired: true as const, mfaToken: signMfaChallengeToken(userId, sso),
    methods: [...(totp ? ["totp"] : []), ...(passkeys ? ["passkey"] : []), "recovery"],
  };
}
