import { AuthenticationRejected, currentFactorChallenge, issueSession, lockActiveAccount } from "../lib/auth-transition";
import { lockSsoContext } from "../lib/sso-context";
import { IdentityProvider, Prisma } from "@prisma/client";
import { DOMParser } from "@xmldom/xmldom";
import { Router, Response, urlencoded } from "express";
import { z } from "zod";
import crypto from "crypto";
import { v4 as uuidv4 } from "uuid";
import {
  randomState,
  randomNonce,
  randomPKCECodeVerifier,
  calculatePKCECodeChallenge,
  buildAuthorizationUrl,
} from "openid-client";
import { prisma } from "../lib/prisma";
import { requireAuth, AuthedRequest } from "../middleware/auth";
import { requireOrgPermission } from "../middleware/orgAuth";
import { recordAuditEvent } from "../lib/audit";

import { setRefreshCookie } from "../lib/cookies";
import {
  assertKmsConfigured,
  decryptOidcClientSecret,
  encryptOidcClientSecret,
  KmsConfigurationError,
  verifyKmsKeyAccess,
} from "../lib/kms";

// We will implement SAML and OIDC logic here or in separate libs.

const router = Router();

// Zod schemas for SSO config
const SamlConfigSchema = z.object({
  entityId: z.string().min(1),
  ssoUrl: z.string().url(),
  x509Certificate: z.string().min(1),
  isActive: z.boolean().default(true),
});

const OidcConfigSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1), // Plaintext from client, we encrypt it
  issuer: z.string().url(),
  isActive: z.boolean().default(true),
});

/**
 * GET /api/orgs/:orgId/sso
 * Fetches SSO configuration for an organization (no secrets).
 */
router.get("/:orgId/sso", requireAuth, requireOrgPermission("sso.manage"), async (req: AuthedRequest, res) => {
  const { orgId } = req.params;
  const config = await prisma.identityProvider.findUnique({
    where: { organizationId: orgId }
  });

  if (!config) {
    return res.status(404).json({ error: "SSO configuration not found" });
  }

  // Sanitize response
  return res.json({
    id: config.id,
    type: config.type,
    isActive: config.isActive,
    entityId: config.entityId,
    ssoUrl: config.ssoUrl,
    x509Certificate: config.x509Certificate,
    clientId: config.clientId,
    issuer: config.issuer,
    createdAt: config.createdAt,
    updatedAt: config.updatedAt,
  });
});

/**
 * PUT /api/orgs/:orgId/sso/saml
 * Configures SAML IdP
 */
router.put("/:orgId/sso/saml", requireAuth, requireOrgPermission("sso.manage"), async (req: AuthedRequest, res) => {
  const { orgId } = req.params;
  const parsed = SamlConfigSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });
  }
  const data = parsed.data;

  const config = await prisma.identityProvider.upsert({
    where: { organizationId: orgId },
    update: {
      type: "SAML",
      entityId: data.entityId,
      ssoUrl: data.ssoUrl,
      x509Certificate: data.x509Certificate,
      isActive: data.isActive,
      // Clear OIDC fields
      clientId: null,
      clientSecretCiphertext: null,
      issuer: null,
    },
    create: {
      organizationId: orgId,
      type: "SAML",
      entityId: data.entityId,
      ssoUrl: data.ssoUrl,
      x509Certificate: data.x509Certificate,
      isActive: data.isActive,
    }
  });

  await recordAuditEvent(req.userId!, "sso.configured", { orgId, type: "SAML", isActive: data.isActive });

  res.json({ message: "SAML configured successfully", config: { type: config.type, isActive: config.isActive } });
});

/**
 * PUT /api/orgs/:orgId/sso/oidc
 * Configures OIDC IdP
 */
router.put("/:orgId/sso/oidc", requireAuth, requireOrgPermission("sso.manage"), async (req: AuthedRequest, res) => {
  const { orgId } = req.params;
  const parsedOidc = OidcConfigSchema.safeParse(req.body);
  if (!parsedOidc.success) {
    return res.status(400).json({ error: "Invalid input", details: parsedOidc.error.flatten() });
  }
  const data = parsedOidc.data;

  try {
    assertKmsConfigured();
    await verifyKmsKeyAccess();
  } catch (error) {
    // Do not fall back to the development MFA cipher or reveal KMS details.
    return res.status(error instanceof KmsConfigurationError ? 503 : 503).json({
      error: "OIDC configuration is temporarily unavailable",
    });
  }

  // A new UUID can safely be used in the encryption context before the row is
  // created. This avoids ever persisting an enabled OIDC provider without a
  // KMS-protected secret, and preserves an existing configuration on failure.
  const existing = await prisma.identityProvider.findUnique({ where: { organizationId: orgId } });
  const providerId = existing?.id ?? uuidv4();
  let clientSecretCiphertext: string;
  try {
    clientSecretCiphertext = await encryptOidcClientSecret(providerId, data.clientSecret);
  } catch {
    // Never fall back to a local cipher or alter a working configuration.
    return res.status(503).json({ error: "OIDC configuration is temporarily unavailable" });
  }
  const config = await prisma.identityProvider.upsert({
    where: { organizationId: orgId },
    update: {
      type: "OIDC",
      clientId: data.clientId,
      clientSecretCiphertext,
      issuer: data.issuer,
      isActive: data.isActive,
      entityId: null,
      ssoUrl: null,
      x509Certificate: null,
    },
    create: {
      id: providerId,
      organizationId: orgId,
      type: "OIDC",
      clientId: data.clientId,
      clientSecretCiphertext,
      issuer: data.issuer,
      isActive: data.isActive,
    },
  });

  await recordAuditEvent(req.userId!, "sso.configured", { orgId, type: "OIDC", isActive: data.isActive });

  res.json({ message: "OIDC configured successfully", config: { type: config.type, isActive: config.isActive } });
});

/**
 * GET /api/orgs/:orgId/sso/attributes
 * Fetch attribute mappings
 */
router.get("/:orgId/sso/attributes", requireAuth, requireOrgPermission("sso.manage"), async (req: AuthedRequest, res) => {
  const { orgId } = req.params;
  const provider = await prisma.identityProvider.findUnique({ where: { organizationId: orgId } });
  if (!provider) return res.status(404).json({ error: "SSO not configured" });

  const mappings = await prisma.idpAttributeMapping.findMany({
    where: { providerId: provider.id }
  });
  res.json({ mappings });
});

const AttributeMappingSchema = z.object({
  idpAttribute: z.string().min(1),
  appAttribute: z.string().min(1),
});

/**
 * POST /api/orgs/:orgId/sso/attributes
 * Create attribute mapping
 */
router.post("/:orgId/sso/attributes", requireAuth, requireOrgPermission("sso.manage"), async (req: AuthedRequest, res) => {
  const { orgId } = req.params;
  const parsed = AttributeMappingSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const provider = await prisma.identityProvider.findUnique({ where: { organizationId: orgId } });
  if (!provider) return res.status(404).json({ error: "SSO not configured" });

  try {
    const mapping = await prisma.idpAttributeMapping.create({
      data: {
        providerId: provider.id,
        idpAttribute: parsed.data.idpAttribute,
        appAttribute: parsed.data.appAttribute
      }
    });
    await recordAuditEvent(req.userId!, "sso.mapping.created", { orgId, idpAttribute: mapping.idpAttribute, appAttribute: mapping.appAttribute });
    res.json({ mapping });
  } catch (err) {
    res.status(400).json({ error: "Mapping already exists" });
  }
});

/**
 * DELETE /api/orgs/:orgId/sso/attributes/:id
 * Delete attribute mapping
 */
router.delete("/:orgId/sso/attributes/:id", requireAuth, requireOrgPermission("sso.manage"), async (req: AuthedRequest, res) => {
  const { orgId, id } = req.params;
  const provider = await prisma.identityProvider.findUnique({ where: { organizationId: orgId } });
  if (!provider) return res.status(404).json({ error: "SSO not configured" });

  const mapping = await prisma.idpAttributeMapping.findUnique({ where: { id } });
  if (!mapping || mapping.providerId !== provider.id) {
    return res.status(404).json({ error: "Mapping not found" });
  }

  await prisma.idpAttributeMapping.delete({ where: { id } });
  await recordAuditEvent(req.userId!, "sso.mapping.deleted", { orgId, idpAttribute: mapping.idpAttribute, appAttribute: mapping.appAttribute });
  res.json({ message: "Mapping deleted" });
});

export const ssoAuthRouter = Router();

ssoAuthRouter.use((_req, res, next) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  if (process.env.NODE_ENV === "production" && !supportsSsoOrigin(callbackBase, frontend)) {
    return res.status(503).json({ error: "SSO requires a shared public HTTPS origin for the application and API" });
  }
  next();
});

export function supportsSsoOrigin(api: string, client: string) {
  try {
    const url = new URL(api);
    return url.protocol === "https:" && api === url.origin && client === url.origin;
  } catch { return false; }
}

const callbackBase = process.env.API_URL || "http://127.0.0.1:4000";
const frontend = process.env.CLIENT_ORIGIN || "http://localhost:3000";
const cookiePath = "/api/auth/sso";
const secure = process.env.NODE_ENV === "production" || callbackBase.startsWith("https:");
const hash = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const secret = () => crypto.randomBytes(32).toString("base64url");

async function samlProvider(idp: IdentityProvider, binding: string) {
  const { createSamlProvider } = await import("../lib/saml");
  return createSamlProvider({
    entityId: idp.entityId!, ssoUrl: idp.ssoUrl!, x509Certificate: idp.x509Certificate!,
    callbackUrl: callbackBase + "/api/auth/sso/saml/acs/" + idp.organizationId,
    issuer: callbackBase + "/api/auth/sso/saml/metadata/" + idp.organizationId,
    cacheProvider: {
      async saveAsync(requestId, value) {
        const createdAt = new Date(value);
        await prisma.samlAuthRequest.create({ data: { requestId, providerId: idp.id, organizationId: idp.organizationId,
          browserBindingHash: binding, createdAt, expiresAt: new Date(createdAt.getTime() + 300000) } });
        return { value, createdAt: createdAt.getTime() };
      },
      async getAsync(requestId) {
        const row = await prisma.samlAuthRequest.findFirst({ where: { requestId, providerId: idp.id, organizationId: idp.organizationId,
          browserBindingHash: binding, createdAt: { gte: idp.updatedAt }, consumedAt: null, expiresAt: { gt: new Date() } } });
        return row?.createdAt.toISOString() ?? null;
      },
      // The signed response's request and assertion are consumed together during receipt creation.
      async removeAsync() { return null; },
    },
  });
}

ssoAuthRouter.get("/login", async (req, res) => {
  const parsed = z.string().trim().email().safeParse(req.query.identifier);
  if (!parsed.success) return res.status(400).json({ error: "Invalid identifier" });
  const members = await prisma.organizationMember.findMany({ where: { status: "ACTIVE",
    user: { email: parsed.data.toLowerCase(), deletedAt: null, isSuspended: false, cryptoSetupPending: false },
    org: { identityProvider: { isActive: true } } }, include: { org: { include: { identityProvider: true } } }, take: 2 });
  if (members.length !== 1) return res.status(404).json({ error: "SSO provider unavailable or ambiguous" });
  const idp = members[0].org.identityProvider!;
  const binding = secret();
  res.cookie("ssoBinding", binding, { httpOnly: true, secure, sameSite: idp.type === "SAML" ? "none" : "lax", path: cookiePath, maxAge: 360000 });
  if (idp.type === "SAML") {
    const saml = await samlProvider(idp, hash(binding));
    return res.json({ protocol: "SAML", loginUrl: await saml.getAuthorizeUrlAsync("", "", {}) });
  } else if (idp.type === "OIDC") {
    const { createOidcClient } = await import("../lib/oidc");
    if (!idp.clientSecretCiphertext) {
      return res.status(503).json({ error: "OIDC is temporarily unavailable" });
    }
    const decryptedSecret = await decryptOidcClientSecret(idp.id, idp.clientSecretCiphertext);
    const client = await createOidcClient({
      issuer: idp.issuer!,
      clientId: idp.clientId!,
      clientSecret: decryptedSecret,
    });
    
    const state = randomState();
    const code_verifier = randomPKCECodeVerifier();
    const code_challenge = await calculatePKCECodeChallenge(code_verifier);
    const nonce = randomNonce();

    // Persist transaction securely in the database
    await prisma.ssoTransaction.create({
      data: {
        providerId: idp.id,
        organizationId: idp.organizationId,
        state,
        browserBindingHash: hash(binding),
        nonce,
        pkceVerifier: code_verifier,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000), // 5 minutes expiry
      }
    });

    const redirect_uri = `${callbackBase}/api/auth/sso/oidc/callback`;
    
    const url = buildAuthorizationUrl(client, {
      redirect_uri,
      state,
      code_challenge,
      code_challenge_method: "S256",
      nonce,
      scope: "openid profile email"
    }).href;
    
    return res.json({ protocol: "OIDC", loginUrl: url });
  }

  return res.status(400).json({ error: "Invalid SSO configuration" });
});

export default router;

// ────────────────────────────────────────────────────────────────────────────
// Public SSO auth router (no requireAuth — these are callback endpoints)
// ────────────────────────────────────────────────────────────────────────────

// The stored receipt hash authenticates both random nonce and context tag.
function contextTag(nonce: string, subject: string, issuer: string, protocol: string, providerUpdatedAt: string) {
  return hash(JSON.stringify([nonce, subject, issuer, protocol, providerUpdatedAt]));
}

async function receipt(tx: Prisma.TransactionClient, idp: IdentityProvider, subject: string, issuer: string, binding: string) {
  const identity = await tx.ssoIdentity.findUnique({ where: { providerId_subject: { providerId: idp.id, subject } } });
  if (!identity || !issuer || identity.verifiedIssuer !== issuer || identity.verifiedProtocol !== idp.type) throw new AuthenticationRejected();
  const user = await lockActiveAccount(tx, identity.userId);
  if (user.cryptoSetupPending) throw new AuthenticationRejected();
  const context = { providerId: idp.id, organizationId: idp.organizationId, ssoIdentityId: identity.id };
  const providerUpdatedAt = idp.updatedAt.toISOString();
  await lockSsoContext(tx, user.id, { ...context, subject, issuer, protocol: idp.type, providerUpdatedAt });
  const nonce = secret();
  const ticket = nonce + "." + contextTag(nonce, subject, issuer, idp.type, providerUpdatedAt);
  await tx.ssoCompletion.create({ data: { ...context, userId: user.id, ticketHash: hash(ticket), browserBindingHash: binding, expiresAt: new Date(Date.now() + 60000) } });
  return ticket;
}

function redirect(res: Response, ticket: string) {
  res.cookie("ssoReceipt", ticket, { httpOnly: true, secure, sameSite: "lax", path: cookiePath, maxAge: 60000 });
  return res.redirect(302, frontend + "/sso-callback");
}

const samlProtocol = "urn:oasis:names:tc:SAML:2.0:protocol";

function directProtocolChild(parent: Element, name: string) {
  const children = Array.from(parent.childNodes).filter((node): node is Element => node.nodeType === 1);
  const matches = children.filter(child => child.namespaceURI === samlProtocol && child.localName === name);
  return matches.length === 1 ? matches[0] : null;
}

ssoAuthRouter.post("/saml/acs/:orgId", urlencoded({ extended: false, limit: "1mb" }), async (req, res) => {
  try {
    if (!req.cookies?.ssoBinding) throw new AuthenticationRejected();
    const binding = hash(req.cookies.ssoBinding);
    const idp = await prisma.identityProvider.findUniqueOrThrow({ where: { organizationId: req.params.orgId } });
    if (!idp.isActive || idp.type !== "SAML") throw new AuthenticationRejected();
    const saml = await samlProvider(idp, binding);
    const { profile } = await saml.validatePostResponseAsync(req.body);
    const assertion = profile?.getAssertion?.()?.Assertion as any;
    const subject = assertion?.Subject?.[0];
    const subjectId = subject?.NameID?.[0]?._;
    const requestId = profile?.inResponseTo;
    const assertionId = assertion?.$?.ID;
    const destination = callbackBase + "/api/auth/sso/saml/acs/" + idp.organizationId;
    const xml = profile?.getSamlResponseXml?.();
    const root = xml && new DOMParser().parseFromString(xml, "text/xml").documentElement;
    const confirmation = subject?.SubjectConfirmation?.[0]?.SubjectConfirmationData?.[0]?.$;
    const status = root && root.namespaceURI === samlProtocol && root.localName === "Response" && directProtocolChild(root, "Status");
    const code = status && directProtocolChild(status, "StatusCode");
    if (!code || code.getAttribute("Value") !== "urn:oasis:names:tc:SAML:2.0:status:Success" || code.getElementsByTagNameNS(samlProtocol, "StatusCode").length > 0 ||
        subject?.SubjectConfirmation?.[0]?.$?.Method !== "urn:oasis:names:tc:SAML:2.0:cm:bearer" ||
        !root || root.getAttribute("Destination") !== destination || assertion?.Issuer?.[0]?._ !== idp.entityId ||
        !subjectId || !assertionId || typeof requestId !== "string" || subject?.SubjectConfirmation?.length !== 1 ||
        confirmation?.Recipient !== destination || confirmation?.InResponseTo !== requestId ||
        !(Date.parse(confirmation?.NotOnOrAfter) > Date.now())) throw new AuthenticationRejected();
    const ticket = await prisma.$transaction(async tx => {
      const claim = await tx.samlAuthRequest.updateMany({ where: { requestId, organizationId: idp.organizationId, providerId: idp.id,
        browserBindingHash: binding, createdAt: { gte: idp.updatedAt }, consumedAt: null, expiresAt: { gt: new Date() } }, data: { consumedAt: new Date() } });
      if (claim.count !== 1) throw new AuthenticationRejected();
      await tx.samlAssertionReplay.create({ data: { providerId: idp.id, assertionId } });
      return receipt(tx, idp, subjectId, assertion.Issuer[0]._, binding);
    });
    return redirect(res, ticket);
  } catch { return res.status(401).json({ error: "SAML authentication failed" }); }
});

ssoAuthRouter.get("/oidc/callback", async (req, res) => {
  const state = req.query.state as string;
  if (typeof state !== "string" || !state) {
    return res.status(400).json({ error: "Missing state parameter" });
  }

  // Atomically claim the transaction
  const transaction = await prisma.ssoTransaction.findUnique({ where: { state } });
  
  if (!transaction) {
    return res.status(401).json({ error: "Invalid or missing OIDC transaction state" });
  }
  
  if (transaction.expiresAt.getTime() < Date.now()) {
    return res.status(401).json({ error: "OIDC transaction expired" });
  }
  if (transaction.consumedAt) {
    return res.status(401).json({ error: "OIDC transaction already consumed" });
  }

  if (!req.cookies?.ssoBinding) return res.status(401).json({ error: "Invalid SSO binding" });
  const binding = hash(req.cookies.ssoBinding);
  const claim = await prisma.ssoTransaction.updateMany({
    where: { id: transaction.id, browserBindingHash: binding, consumedAt: null, expiresAt: { gt: new Date() } },
    data: { consumedAt: new Date() },
  });
  if (claim.count !== 1) return res.status(401).json({ error: "Invalid SSO state" });

  const orgId = transaction.organizationId;
  
  const idp = await prisma.identityProvider.findUnique({ where: { organizationId: orgId } });

  if (!idp || idp.type !== "OIDC" || !idp.isActive || idp.id !== transaction.providerId || idp.updatedAt > transaction.createdAt) {
    return res.status(400).json({ error: "Invalid or inactive OIDC configuration" });
  }

  const { createOidcClient } = await import("../lib/oidc");
  const openidClient = await import("openid-client");
  if (!idp.clientSecretCiphertext) {
    return res.status(503).json({ error: "OIDC is temporarily unavailable" });
  }
  let decryptedSecret: string;
  try {
    decryptedSecret = await decryptOidcClientSecret(idp.id, idp.clientSecretCiphertext);
  } catch {
    return res.status(503).json({ error: "OIDC is temporarily unavailable" });
  }
  const client = await createOidcClient({
    issuer: idp.issuer!,
    clientId: idp.clientId!,
    clientSecret: decryptedSecret,
  });

  const callbackBase = process.env.API_URL || "http://127.0.0.1:4000";
  const redirect_uri = `${callbackBase}/api/auth/sso/oidc/callback`;

  const nonce = transaction.nonce;
  const code_verifier = transaction.pkceVerifier;

  try {
    // OpenID Client v6 syntax for auth code exchange
    // URL containing the query string from IdP
    const currentUrl = new URL(redirect_uri);
    currentUrl.search = new URL(req.originalUrl, callbackBase).search;
    const tokens = await openidClient.authorizationCodeGrant(client, currentUrl, {
      expectedState: state,
      expectedNonce: nonce,
      pkceCodeVerifier: code_verifier
    });

    const claims = tokens.claims();
    if (!claims || typeof claims.sub !== "string" || !claims.sub || claims.iss !== idp.issuer || !claims.iss) throw new AuthenticationRejected();
    const ticket = await prisma.$transaction(tx => receipt(tx, idp, claims.sub!, claims.iss!, binding));
    return redirect(res, ticket);
  } catch (err) {
    return res.status(401).json({ error: "OIDC authentication failed" });
  }
});


ssoAuthRouter.post("/complete", async (req, res) => {
  if ((req.get("Origin") && req.get("Origin") !== frontend) || req.get("X-Requested-With") !== "SentinelVault" || !req.cookies?.ssoReceipt || !req.cookies?.ssoBinding)
    return res.status(401).json({ error: "Missing SSO completion context" });
  try {
    const result = await prisma.$transaction(async tx => {
      const ticketHash = hash(req.cookies.ssoReceipt);
      const ticket = await tx.ssoCompletion.findUniqueOrThrow({ where: { ticketHash }, include: { identity: true, provider: true } });
      const user = await lockActiveAccount(tx, ticket.userId);
      const { verifiedIssuer: issuer, verifiedProtocol: protocol, subject } = ticket.identity;
      if (!issuer || !protocol) throw new AuthenticationRejected();
      const providerUpdatedAt = ticket.provider.updatedAt.toISOString();
      const sso = { providerId: ticket.providerId, organizationId: ticket.organizationId,
        ssoIdentityId: ticket.ssoIdentityId, subject, issuer, protocol, providerUpdatedAt };
      const [nonce, tag] = req.cookies.ssoReceipt.split(".");
      if (tag !== contextTag(nonce, subject, issuer, protocol, providerUpdatedAt)) throw new AuthenticationRejected();
      await lockSsoContext(tx, user.id, sso);
      if (user.cryptoSetupPending) throw new AuthenticationRejected();
      const claim = await tx.ssoCompletion.updateMany({ where: { ticketHash, consumedAt: null, expiresAt: { gt: new Date() },
        browserBindingHash: hash(req.cookies.ssoBinding) }, data: { consumedAt: new Date() } });
      if (claim.count !== 1) throw new AuthenticationRejected();
      const account = { email: user.email, kdf: { salt: user.kdfSalt, memoryKb: user.kdfMemoryKb, iterations: user.kdfIterations, parallelism: user.kdfParallelism } };
      const challenge = await currentFactorChallenge(tx, user.id, sso);
      if (challenge) return { body: { ...account, ...challenge } };
      const issued = await issueSession(tx, user, { ipAddress: req.ip, userAgent: req.get("user-agent") });
      await recordAuditEvent(user.id, "user.login.sso", { sessionId: issued.session.id, orgId: sso.organizationId }, tx);
      return { refresh: issued.refreshToken, body: { ...account, accessToken: issued.accessToken,
        encryptedVaultKey: { ciphertext: user.encryptedVaultKeyCiphertext, iv: user.encryptedVaultKeyIv } } };
    });
    res.clearCookie("ssoReceipt", { path: cookiePath });
    res.clearCookie("ssoBinding", { path: cookiePath });
    if (result.refresh) setRefreshCookie(res, result.refresh);
    return res.json(result.body);
  } catch { return res.status(401).json({ error: "SSO completion failed" }); }
});
