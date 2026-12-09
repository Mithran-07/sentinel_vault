import { lockSsoContext } from "../lib/sso-context";
import { Router, Response } from "express";
import { z } from "zod";
import rateLimit from "express-rate-limit";
import { UAParser } from "ua-parser-js";
import { prisma } from "../lib/prisma";
import { requireAuth, AuthedRequest } from "../middleware/auth";
import {
  createPasskeyRegistrationOptions,
  verifyPasskeyRegistration,
  createPasskeyAuthenticationOptions,
  verifyPasskeyAuthentication,
} from "../lib/passkey";
import { verifyAccessToken } from "../lib/jwt";
import { consumeMfaChallengeJti } from "../lib/mfa";
import { AuthenticationRejected, lockEnrollmentSession, lockActiveAccount, issueSession } from "../lib/auth-transition";
import { ChallengeStoreUnavailableError } from "../lib/challenge-store";
import { recordAuditEvent } from "../lib/audit";
import { parseDeviceType, generateDeviceFingerprint, evaluateSuspiciousDevice } from "../lib/device";

const router = Router();

// Approved Rate Limiters
const registerRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: "Too many passkey registration attempts. Try again in 15 minutes." },
});

const authenticateRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === "production" ? 15 : 100,
  message: { error: "Too many passkey authentication attempts. Try again in 15 minutes." },
});

const managementRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: "Too many passkey management requests. Try again in 15 minutes." },
});

import { setRefreshCookie } from "../lib/cookies";

function parseDevice(userAgentStr?: string) {
  if (!userAgentStr) return { browser: "Unknown", os: "Unknown" };
  const parser = new UAParser(userAgentStr);
  const result = parser.getResult();
  return {
    browser: `${result.browser.name || "Unknown"} ${result.browser.version || ""}`.trim(),
    os: `${result.os.name || "Unknown"} ${result.os.version || ""}`.trim(),
  };
}

// ── GET /api/auth/passkeys — List user passkeys ─────────────────────────────
router.get("/", requireAuth, managementRateLimiter, async (req: AuthedRequest, res) => {
  const userId = req.userId!;
  const passkeys = await prisma.passkey.findMany({
    where: { userId },
    select: {
      id: true,
      credentialId: true,
      name: true,
      deviceType: true,
      createdAt: true,
      lastUsedAt: true,
    },
    orderBy: { createdAt: "desc" },
  });

  res.json(passkeys);
});

// ── POST /api/auth/passkeys/register/begin ──────────────────────────────────
router.post("/register/begin", requireAuth, registerRateLimiter, async (req: AuthedRequest, res) => {
  const userId = req.userId!;
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const existing = await prisma.passkey.findMany({ where: { userId }, select: { credentialId: true } });

  const { options, challengeId } = await createPasskeyRegistrationOptions(
    user.id,
    user.email,
    existing.map((e) => e.credentialId)
  );

  await recordAuditEvent(userId, "PASSKEY_REGISTRATION_STARTED", { challengeId });
  res.json({ options, challengeId });
});

// ── POST /api/auth/passkeys/register/complete ───────────────────────────────
const registerCompleteSchema = z.object({
  challengeId: z.string(),
  name: z.string().optional(),
  response: z.any(),
});

router.post("/register/complete", requireAuth, registerRateLimiter, async (req: AuthedRequest, res) => {
  const parsed = registerCompleteSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid registration payload" });

  const userId = req.userId!;
  const { challengeId, name, response } = parsed.data;

  try {
    const verification = await verifyPasskeyRegistration(challengeId, response, userId);
    if (!verification.verified || !verification.registrationInfo) {
      await recordAuditEvent(userId, "PASSKEY_AUTHENTICATION_FAILURE", { ceremony: "registration" });
      return res.status(400).json({ error: "Registration verification failed" });
    }

    const { credential, credentialDeviceType } = verification.registrationInfo;

    // Check duplicate credential ID
    const duplicate = await prisma.passkey.findUnique({
      where: { credentialId: credential.id },
    });
    if (duplicate) {
      return res.status(409).json({ error: "This passkey has already been registered" });
    }

    const passkey = await prisma.$transaction(async tx => {
      await lockEnrollmentSession(tx, userId, req.sessionId);
      const passkey = await tx.passkey.create({
        data: {
          userId,
          credentialId: credential.id,
          publicKey: Buffer.from(credential.publicKey).toString("base64url"),
          signCount: credential.counter,
          deviceType: credentialDeviceType || "multiDevice",
          name: name || "Security Key / Passkey",
          transports: credential.transports ? JSON.stringify(credential.transports) : null,
        },
      });

      await recordAuditEvent(userId, "PASSKEY_REGISTERED", { passkeyId: passkey.id, name: passkey.name }, tx);
      return passkey;
    });
    res.json({ success: true, passkey });
  } catch (err) {
    return res.status(err instanceof AuthenticationRejected ? 401 : 400).json({ error: "Passkey registration failed" });
  }
});

// ── POST /api/auth/passkeys/authenticate/begin ──────────────────────────────
const authBeginSchema = z.object({
  email: z.string().email().optional(),
});

router.post("/authenticate/begin", authenticateRateLimiter, async (req, res) => {
  const parsed = authBeginSchema.safeParse(req.body);
  const email = parsed.success ? parsed.data.email : undefined;

  let userPasskeys: Array<{ credentialId: string; transports?: string | null }> | undefined;
  if (email) {
    const user = await prisma.user.findUnique({ where: { email } });
    if (user) {
      userPasskeys = await prisma.passkey.findMany({
        where: { userId: user.id },
        select: { credentialId: true, transports: true },
      });
    }
  }

  const { options, challengeId } = await createPasskeyAuthenticationOptions(userPasskeys);

  if (email) {
    const user = await prisma.user.findUnique({ where: { email } });
    if (user) {
      await recordAuditEvent(user.id, "PASSKEY_AUTHENTICATION_STARTED", { challengeId });
    }
  }

  res.json({ options, challengeId });
});

// ── POST /api/auth/passkeys/authenticate/complete ───────────────────────────
const authCompleteSchema = z.object({
  challengeId: z.string(),
  mfaToken: z.string().optional(),
  response: z.any(),
});

router.post("/authenticate/complete", authenticateRateLimiter, async (req, res) => {
  const parsed = authCompleteSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid payload" });

  const { challengeId, response, mfaToken } = parsed.data;
  const credentialId = response?.id;
  if (typeof credentialId !== "string") return res.status(400).json({ error: "Invalid payload" });

  const passkey = await prisma.passkey.findUnique({
    where: { credentialId },
    include: { user: true },
  });

  if (!passkey || passkey.user.isSuspended || passkey.user.deletedAt) {
    return res.status(401).json({ error: "Unrecognized or deleted passkey credential" });
  }

  try {
    // When completing password + passkey MFA, bind both factors to the same user
    // and consume the same JTI namespace used by TOTP and recovery.
    let mfaPayload: (ReturnType<typeof verifyAccessToken> & { exp?: number }) | undefined;
    if (mfaToken) {
      try { mfaPayload = verifyAccessToken(mfaToken); } catch { throw new AuthenticationRejected(); }
      if (mfaPayload.purpose !== "mfa_challenge" || mfaPayload.sub !== passkey.userId || !mfaPayload.jti ||
          !mfaPayload.exp || mfaPayload.exp * 1000 <= Date.now()) throw new AuthenticationRejected();
      if (!await consumeMfaChallengeJti(mfaPayload.jti, Math.max(1, mfaPayload.exp - Math.floor(Date.now() / 1000)) + 60)) throw new AuthenticationRejected();
    }
    const verification = await verifyPasskeyAuthentication(challengeId, response, {
      credentialId: passkey.credentialId,
      publicKey: passkey.publicKey,
      signCount: passkey.signCount,
    });

    if (!verification.verified || !verification.authenticationInfo) {
      await recordAuditEvent(passkey.userId, "PASSKEY_AUTHENTICATION_FAILURE", { credentialId });
      return res.status(401).json({ error: "Passkey signature verification failed" });
    }

    const { newCounter } = verification.authenticationInfo;

    // Sign counter anomaly check
    if (passkey.signCount > 0 && newCounter <= passkey.signCount) {
      await recordAuditEvent(passkey.userId, "PASSKEY_AUTHENTICATION_FAILURE", {
        reason: "sign_counter_rollback",
        expectedCount: passkey.signCount,
        gotCount: newCounter,
      });
      return res.status(401).json({ error: "Security violation: Authenticator sign counter anomaly detected" });
    }

    // Create Session & tokens (integrating with Phase 3.2 Session architecture)
    const userAgentStr = req.headers["user-agent"];
    const { browser, os } = parseDevice(userAgentStr);
    const deviceType = parseDeviceType(userAgentStr);
    const deviceFingerprint = generateDeviceFingerprint(passkey.userId, userAgentStr);
    const isSuspicious = await evaluateSuspiciousDevice(passkey.userId, browser, os, deviceFingerprint);

    const { accessToken, refreshToken } = await prisma.$transaction(async (tx) => {
      const user = await lockActiveAccount(tx, passkey.userId);
      if (mfaPayload?.sso) await lockSsoContext(tx, passkey.userId, mfaPayload.sso);
      if (mfaPayload?.exp && mfaPayload.exp * 1000 <= Date.now()) throw new AuthenticationRejected();
      const updated = await tx.passkey.updateMany({
        where: { id: passkey.id, userId: user.id, signCount: passkey.signCount },
        data: { signCount: newCounter, lastUsedAt: new Date() },
      });
      if (updated.count !== 1) throw new AuthenticationRejected();
      const issued = await issueSession(tx, user, {
        ipAddress: req.ip, userAgent: userAgentStr, browser, os, deviceType, deviceFingerprint, isSuspicious,
      });
      const metadata = { sessionId: issued.session.id, browser, os, deviceType, ip: req.ip, isSuspicious };
      await recordAuditEvent(user.id, "DEVICE_SESSION_CREATED", { ...metadata, authMethod: "passkey" }, tx);
      if (isSuspicious) await recordAuditEvent(user.id, "SUSPICIOUS_DEVICE_DETECTED", { ...metadata, reason: "new_unrecognized_device" }, tx);
      await recordAuditEvent(user.id, "PASSKEY_AUTHENTICATION_SUCCESS", { passkeyId: passkey.id }, tx);
      await recordAuditEvent(user.id, "LOGIN_SUCCESS", { ip: req.ip, method: "passkey" }, tx);
      return issued;
    });

    setRefreshCookie(res, refreshToken);
    res.json({
      accessToken,
      kdf: {
        salt: passkey.user.kdfSalt,
        memoryKb: passkey.user.kdfMemoryKb,
        iterations: passkey.user.kdfIterations,
        parallelism: passkey.user.kdfParallelism,
      },
      encryptedVaultKey: {
        ciphertext: passkey.user.encryptedVaultKeyCiphertext,
        iv: passkey.user.encryptedVaultKeyIv,
      },
    });
  } catch (err) {
    return res.status(err instanceof ChallengeStoreUnavailableError ? 503 : 401).json({ error: "Passkey authentication failed; sign in again to retry" });
  }
});

// ── PATCH /api/auth/passkeys/:id — Rename passkey (with IDOR check) ──────────
const renameSchema = z.object({
  name: z.string().min(1).max(50),
});

router.patch("/:id", requireAuth, managementRateLimiter, async (req: AuthedRequest, res) => {
  const parsed = renameSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Name must be between 1 and 50 characters" });

  const userId = req.userId!;
  const passkeyId = req.params.id;

  // Strict IDOR Check
  const passkey = await prisma.passkey.findFirst({
    where: { id: passkeyId, userId },
  });

  if (!passkey) {
    return res.status(404).json({ error: "Passkey not found" });
  }

  const updated = await prisma.passkey.update({
    where: { id: passkey.id },
    data: { name: parsed.data.name },
  });

  await recordAuditEvent(userId, "PASSKEY_RENAMED", { passkeyId: passkey.id, newName: updated.name });
  res.json(updated);
});

// ── DELETE /api/auth/passkeys/:id — Remove passkey (with IDOR check) ─────────
router.delete("/:id", requireAuth, managementRateLimiter, async (req: AuthedRequest, res) => {
  const userId = req.userId!;
  const passkeyId = req.params.id;

  // Strict IDOR Check
  const passkey = await prisma.passkey.findFirst({
    where: { id: passkeyId, userId },
  });

  if (!passkey) {
    return res.status(404).json({ error: "Passkey not found" });
  }

  await prisma.passkey.delete({ where: { id: passkey.id } });
  await recordAuditEvent(userId, "PASSKEY_REMOVED", { passkeyId: passkey.id, name: passkey.name });

  res.status(204).send();
});

export default router;
