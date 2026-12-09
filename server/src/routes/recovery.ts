import { lockSsoContext } from "../lib/sso-context";
import { Router, Response } from "express";
import { z } from "zod";
import rateLimit from "express-rate-limit";
import { UAParser } from "ua-parser-js";
import crypto from "crypto";
import { prisma } from "../lib/prisma";
import { requireAuth, AuthedRequest } from "../middleware/auth";
import { verifyAccessToken } from "../lib/jwt";
import { recordAuditEvent } from "../lib/audit";
import { parseDeviceType, generateDeviceFingerprint, evaluateSuspiciousDevice } from "../lib/device";
import {
  generateRecoveryCodeBatch,
  hashRecoveryCode,
  verifyRecoveryCodeHash,
} from "../lib/recovery";
import { logger } from "../lib/logger";
import { AuthenticationRejected, lockActiveAccount, lockEnrollmentSession, issueSession } from "../lib/auth-transition";
import { consumeMfaChallengeJti } from "../lib/mfa";
import { ChallengeStoreUnavailableError } from "../lib/challenge-store";

const router = Router();

// IP Rate Limiter: 10 requests per 15 minutes
const recoveryIpRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === "production" ? 10 : 100,
  message: { error: "Too many recovery attempts from this IP. Try again in 15 minutes." },
});

import { getAccountThrottler } from "../lib/throttler-store";

async function checkAccountThrottle(accountKey: string): Promise<boolean> {
  return getAccountThrottler().check(accountKey);
}

async function incrementAccountThrottle(accountKey: string): Promise<void> {
  await getAccountThrottler().increment(accountKey, 15 * 60);
}

async function clearAccountThrottle(accountKey: string): Promise<void> {
  await getAccountThrottler().clear(accountKey);
}

import { setRefreshCookie } from "../lib/cookies";

// ── POST /api/auth/recovery/generate ───────────────────────────────────────
router.post("/generate", requireAuth, async (req: AuthedRequest, res: Response) => {
  const userId = req.userId!;
  const plaintextCodes = generateRecoveryCodeBatch(10);
  const batchId = crypto.randomUUID();

  // Hash each code using Argon2id
  const hashedCodes = await Promise.all(plaintextCodes.map((code) => hashRecoveryCode(code)));

  await prisma.$transaction(async (tx) => {
    await lockEnrollmentSession(tx, userId, req.sessionId);
    // Delete previous recovery codes for this user
    await tx.recoveryCode.deleteMany({ where: { userId } });

    // Create new batch of recovery codes
    for (const codeHash of hashedCodes) {
      await tx.recoveryCode.create({
        data: {
          userId,
          codeHash,
          batchId,
        },
      });
    }
    await recordAuditEvent(userId, "RECOVERY_CODES_GENERATED", { batchId, count: 10 }, tx);
  });

  res.json({
    codes: plaintextCodes,
    batchId,
  });
});

// ── GET /api/auth/recovery/status ──────────────────────────────────────────
router.get("/status", requireAuth, async (req: AuthedRequest, res: Response) => {
  const userId = req.userId!;

  const remainingCodes = await prisma.recoveryCode.count({
    where: { userId, usedAt: null },
  });

  res.json({
    enabled: remainingCodes > 0,
    remainingCodes,
  });
});

// ── POST /api/auth/recovery/verify ─────────────────────────────────────────
const verifySchema = z.object({
  mfaToken: z.string().min(1),
  recoveryCode: z.string().min(1),
});

router.post("/verify", recoveryIpRateLimiter, async (req, res) => {
  try {
    const parsed = verifySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid request payload" });
    }

    const { mfaToken, recoveryCode } = parsed.data;

    // 1. Verify 2-step mfaToken
    let tokenPayload: any;
    try {
      tokenPayload = verifyAccessToken(mfaToken);
    } catch {
      return res.status(401).json({ error: "Invalid recovery code or challenge token" });
    }

    if (tokenPayload.purpose !== "mfa_challenge" || !tokenPayload.sub || !tokenPayload.jti || !Number.isFinite(tokenPayload.exp)) {
      return res.status(401).json({ error: "Invalid recovery code or challenge token" });
    }

    const userId = tokenPayload.sub;

    // 2. Account throttling check
    if (await checkAccountThrottle(userId)) {
      return res.status(429).json({ error: "Too many recovery attempts for this account. Try again in 15 minutes." });
    }

    // 3. User & active recovery codes lookup
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.isSuspended || user.deletedAt) {
      await incrementAccountThrottle(userId);
      return res.status(401).json({ error: "Invalid recovery code or challenge token" });
    }

    const activeCodes = await prisma.recoveryCode.findMany({
      where: { userId, usedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    });

    if (activeCodes.length === 0) {
      await incrementAccountThrottle(userId);
      await recordAuditEvent(userId, "RECOVERY_CODE_REJECTED", { reason: "no_active_codes" });
      return res.status(401).json({ error: "Invalid recovery code or challenge token" });
    }

    // 4. Verify submitted code against active code hashes
    let matchedCodeId: string | null = null;
    for (const record of activeCodes) {
      const isMatch = await verifyRecoveryCodeHash(recoveryCode, record.codeHash);
      if (isMatch) {
        matchedCodeId = record.id;
        break;
      }
    }

    if (!matchedCodeId) {
      await incrementAccountThrottle(userId);
      await recordAuditEvent(userId, "RECOVERY_CODE_REJECTED", { reason: "invalid_code" });
      return res.status(401).json({ error: "Invalid recovery code or challenge token" });
    }

    // 5. Atomic single-use consumption & Session Creation in Prisma $transaction
    const userAgentStr = req.headers["user-agent"];
    const parser = new UAParser(userAgentStr);
    const browser = `${parser.getBrowser().name || "Unknown"} ${parser.getBrowser().version || ""}`.trim();
    const os = `${parser.getOS().name || "Unknown"} ${parser.getOS().version || ""}`.trim();
    const deviceType = parseDeviceType(userAgentStr);
    const deviceFingerprint = generateDeviceFingerprint(userId, userAgentStr);
    const isSuspicious = await evaluateSuspiciousDevice(userId, browser, os, deviceFingerprint);

    const ipAddress = req.ip || req.socket.remoteAddress || "127.0.0.1";
    // Shared with TOTP/passkey MFA: a challenge authorizes only one attempt.
    // On SQL rollback this stays burned; the unused code can be retried with a fresh challenge.
    const ttl = Math.max(1, tokenPayload.exp - Math.floor(Date.now() / 1000)) + 60;
    if (!await consumeMfaChallengeJti(tokenPayload.jti, ttl)) {
      return res.status(401).json({ error: "Invalid recovery code or challenge token" });
    }
    const { accessToken, refreshToken } = await prisma.$transaction(async (tx) => {
      const currentUser = await lockActiveAccount(tx, userId);
      if (tokenPayload?.sso) await lockSsoContext(tx, userId, tokenPayload.sso);
      const now = new Date();
      // Verification can be expensive; check expiration again at the transition.
      if (tokenPayload.exp * 1000 <= now.getTime()) throw new AuthenticationRejected();
      const consumed = await tx.recoveryCode.updateMany({
        where: { id: matchedCodeId!, userId, usedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        data: { usedAt: now },
      });
      if (consumed.count !== 1) throw new AuthenticationRejected();
      await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
      await tx.refreshToken.updateMany({ where: { userId, revoked: false }, data: { revoked: true } });
      const issued = await issueSession(tx, currentUser, {
        userAgent: userAgentStr, browser, os, deviceType, deviceFingerprint, isSuspicious, ipAddress,
      });
      const metadata = { sessionId: issued.session.id, browser, os, deviceType, ip: ipAddress, isSuspicious };
      await recordAuditEvent(userId, "DEVICE_SESSION_CREATED", { ...metadata, authMethod: "recovery_code" }, tx);
      if (isSuspicious) await recordAuditEvent(userId, "SUSPICIOUS_DEVICE_DETECTED", { ...metadata, reason: "new_unrecognized_device" }, tx);
      const remainingCodes = await tx.recoveryCode.count({ where: { userId, usedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } });
      await recordAuditEvent(userId, "RECOVERY_CODE_USED", { remainingCodes }, tx);
      return issued;
    });

    // A throttle-store outage after commit must not hide successfully issued credentials.
    await clearAccountThrottle(userId).catch(() => logger.warn("Recovery throttle reset unavailable"));
    setRefreshCookie(res, refreshToken);

    res.json({
      accessToken,
      user: {
        id: user.id,
        email: user.email,
      },
      kdf: {
        salt: user.kdfSalt,
        iterations: user.kdfIterations,
        memoryKb: user.kdfMemoryKb,
        parallelism: user.kdfParallelism,
      },
      encryptedVaultKey: {
        ciphertext: user.encryptedVaultKeyCiphertext,
        iv: user.encryptedVaultKeyIv,
      },
    });
  } catch (err) {
    if (err instanceof AuthenticationRejected) {
      return res.status(401).json({ error: "Invalid recovery code or challenge token" });
    }
    logger.warn(err instanceof ChallengeStoreUnavailableError ? "Recovery challenge store unavailable" : "Recovery transaction failed");
    return res.status(503).json({ error: "Authentication temporarily unavailable; sign in again to retry" });
  }
});

export default router;
