-- Restricted operator procedure. Independently authenticate the local user and
-- verify a signed provider proof of the exact subject, issuer and protocol before
-- supplying these values. Execute in an explicit transaction and audit it there.
-- A zero-row result denies the operation. Only a previously unbound link is eligible.
WITH authorized AS (
  SELECT i.id FROM "SsoIdentity" i
  JOIN "IdentityProvider" p ON p.id=i."providerId"
  JOIN "OrganizationMember" m ON m."orgId"=p."organizationId" AND m."userId"=i."userId"
  JOIN "User" u ON u.id=i."userId"
  WHERE i.id=$1 AND i."userId"=$2 AND p."organizationId"=$3 AND p.id=$4
    AND i.subject=$5 AND p.type=$6 AND
    CASE p.type WHEN 'SAML' THEN p."entityId" WHEN 'OIDC' THEN p.issuer END=$7
    AND p."isActive" AND m.status='ACTIVE' AND NOT u."isSuspended" AND u."deletedAt" IS NULL
    AND i."verifiedIssuer" IS NULL AND i."verifiedProtocol" IS NULL
  FOR UPDATE OF i FOR SHARE OF p,m,u
)
UPDATE "SsoIdentity" i SET "verifiedIssuer"=$7,"verifiedProtocol"=$6
FROM authorized WHERE i.id=authorized.id RETURNING i.id
