import { Prisma } from "@prisma/client";
import { AuthenticationRejected } from "./auth-transition";

export interface SsoContext {
  providerId: string;
  organizationId: string;
  ssoIdentityId: string;
  subject: string;
  issuer: string;
  protocol: string;
  providerUpdatedAt: string;
}

// Hold relationship locks until the surrounding session/receipt transaction commits.
export async function lockSsoContext(tx: Prisma.TransactionClient, userId: string, ctx: SsoContext) {
  if (!ctx.issuer || !ctx.protocol) throw new AuthenticationRejected();
  const rows = await tx.$queryRaw<{updatedAt: Date}[]>`
    SELECT p."updatedAt" FROM "SsoIdentity" i
    JOIN "User" u ON u.id = i."userId" AND NOT u."cryptoSetupPending"
    JOIN "IdentityProvider" p ON p.id = i."providerId"
    JOIN "OrganizationMember" m ON m."orgId" = p."organizationId" AND m."userId" = i."userId"
    WHERE i.id = ${ctx.ssoIdentityId} AND i.subject = ${ctx.subject} AND i."userId" = ${userId}
      AND p.id = ${ctx.providerId} AND p."organizationId" = ${ctx.organizationId}
      AND i."verifiedProtocol" = ${ctx.protocol} AND i."verifiedIssuer" = ${ctx.issuer}
      AND i."verifiedProtocol" = p.type AND i."verifiedIssuer" =
        CASE p.type WHEN 'SAML' THEN p."entityId" WHEN 'OIDC' THEN p.issuer END
      AND p."isActive" AND m.status = 'ACTIVE'
    FOR SHARE OF i, p, m`;
  if (rows[0]?.updatedAt.toISOString() !== ctx.providerUpdatedAt) throw new AuthenticationRejected();
}
