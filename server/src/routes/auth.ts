import { Router, Response } from "express";
import argon2 from "argon2";
import crypto from "crypto";
import { z } from "zod";
import { UAParser } from "ua-parser-js";
import { prisma } from "../lib/prisma";
import { signAccessToken, signRefreshToken, verifyRefreshToken } from "../lib/jwt";
import { recordAuditEvent } from "../lib/audit";
import { parseDeviceType, generateDeviceFingerprint, evaluateSuspiciousDevice } from "../lib/device";
import rateLimit from "express-rate-limit";
import { requireAuth, AuthedRequest } from "../middleware/auth";
import { logger } from "../lib/logger";
import { acquireUserAdvisoryLock } from "../lib/advisory-lock";
import { AuthenticationRejected, lockActiveAccount, currentFactorChallenge, issueSession } from "../lib/auth-transition";

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // 20 attempts per 15 min
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === "test",
  message: { error: "Too many authentication attempts, please try again later" },
});

const router = Router();

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

import { setRefreshCookie, clearRefreshCookie } from "../lib/cookies";

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function parseDevice(userAgentStr?: string) {
  if (!userAgentStr) return { browser: "Unknown", os: "Unknown" };
  const parser = new UAParser(userAgentStr);
  const result = parser.getResult();
  return {
    browser: `${result.browser.name || "Unknown"} ${result.browser.version || ""}`.trim(),
    os: `${result.os.name || "Unknown"} ${result.os.version || ""}`.trim(),
  };
}

// ── Registration ─────────────────────────────────────────────────────────────
const registerSchema = z.object({
  email: z.string().email(),
  authHash: z.string().min(20),
  kdfSalt: z.string().min(16),
  kdfMemoryKb: z.number().int().positive().optional(),
  kdfIterations: z.number().int().positive().optional(),
  kdfParallelism: z.number().int().positive().optional(),
  encryptedVaultKeyCiphertext: z.string().min(1),
  encryptedVaultKeyIv: z.string().min(1),
});

router.post("/register", async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });
  }
  const data = parsed.data;

  const existing = await prisma.user.findUnique({ where: { email: data.email } });
  if (existing) {
    return res.status(409).json({ error: "Account already exists" });
  }

  // Double-hash authHash server-side with Argon2id
  const serverAuthHash = await argon2.hash(data.authHash, { type: argon2.argon2id });

  const user = await prisma.user.create({
    data: {
      email: data.email,
      authHash: serverAuthHash,
      kdfSalt: data.kdfSalt,
      kdfMemoryKb: data.kdfMemoryKb ?? 65536,
      kdfIterations: data.kdfIterations ?? 3,
      kdfParallelism: data.kdfParallelism ?? 4,
      encryptedVaultKeyCiphertext: data.encryptedVaultKeyCiphertext,
      encryptedVaultKeyIv: data.encryptedVaultKeyIv,
      lastLoginAt: new Date(),
      lastLoginIp: req.ip,
      wallets: {
        create: {
          name: "Personal",
          isDefault: true,
          type: "INTERNAL"
        }
      }
    },
  });

  await recordAuditEvent(user.id, "ACCOUNT_CREATED", { email: user.email });

  // Create initial Session
  const userAgentStr = req.headers["user-agent"];
  const { browser, os } = parseDevice(userAgentStr);
  const session = await prisma.session.create({
    data: {
      userId: user.id,
      tokenFamily: crypto.randomUUID(),
      lastTokenHash: "",
      ipAddress: req.ip,
      userAgent: userAgentStr,
      browser,
      os,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  });

  const accessToken = signAccessToken({ sub: user.id, sessionId: session.id, email: user.email, isSuperAdmin: user.isSuperAdmin });
  const refreshToken = signRefreshToken(user.id, session.id, session.tokenFamily);

  const tokenHash = hashToken(refreshToken);
  await prisma.refreshToken.create({
    data: {
      sessionId: session.id,
      userId: user.id,
      tokenHash,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  });

  await prisma.session.update({
    where: { id: session.id },
    data: { lastTokenHash: tokenHash },
  });

  await recordAuditEvent(user.id, "SESSION_CREATED", { sessionId: session.id, ip: req.ip });

  setRefreshCookie(res, refreshToken);
  res.status(201).json({ accessToken });
});

// ── KDF prelogin (account-enumeration resistant) ───────────────────────────
router.get("/kdf", authLimiter, async (req, res) => {
  const email = String(req.query.email || "");
  const user = email ? await prisma.user.findFirst({ where: { email, deletedAt: null } }) : null;

  if (!user) {
    // Deterministic fake salt per email to prevent timing/response enumeration
    const fakeSalt = crypto.createHash("sha256").update(email).digest("hex").slice(0, 32);
    return res.json({ salt: fakeSalt, memoryKb: 65536, iterations: 3, parallelism: 4 });
  }

  res.json({
    salt: user.kdfSalt,
    memoryKb: user.kdfMemoryKb,
    iterations: user.kdfIterations,
    parallelism: user.kdfParallelism,
  });
});

// ── Login ────────────────────────────────────────────────────────────────────
const loginSchema = z.object({
  email: z.string().email(),
  authHash: z.string().min(20),
});

router.post("/login", authLimiter, async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input" });
  }
  const { email, authHash } = parsed.data;

  const user = await prisma.user.findUnique({ where: { email } });

  // Progressive lockout check
  if (user && user.lockoutUntil && user.lockoutUntil > new Date()) {
    const minutesLeft = Math.ceil((user.lockoutUntil.getTime() - Date.now()) / 60000);
    return res.status(429).json({
      error: `Account temporarily locked due to multiple failed login attempts. Try again in ${minutesLeft} minute(s).`,
    });
  }

  // Constant-time verify pattern to avoid user enumeration by response time
  const dummyHash = "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$c29tZWhhc2g";
  const ok = await argon2.verify(user?.authHash ?? dummyHash, authHash).catch(() => false);

  if (!user || !ok) {
    if (user) {
      const failedAttempts = user.failedLoginAttempts + 1;
      const lockoutUntil = failedAttempts >= MAX_FAILED_ATTEMPTS ? new Date(Date.now() + LOCKOUT_DURATION_MS) : null;
      await prisma.user.update({
        where: { id: user.id },
        data: { failedLoginAttempts: failedAttempts, lockoutUntil },
      });
      await recordAuditEvent(user.id, "LOGIN_FAILURE", { ip: req.ip, attempts: failedAttempts });
    }
    return res.status(401).json({ error: "Invalid email or master password" });
  }
  if (user.isSuspended || user.deletedAt) {
    return res.status(401).json({ error: "User is suspended or deactivated. Please contact support." });
  }

  const userAgentStr = req.headers["user-agent"];
  const { browser, os } = parseDevice(userAgentStr);
  const deviceType = parseDeviceType(userAgentStr);
  const deviceFingerprint = generateDeviceFingerprint(user.id, userAgentStr);
  const isSuspicious = await evaluateSuspiciousDevice(user.id, browser, os, deviceFingerprint);

  let issued;
  try {
    issued = await prisma.$transaction(async (tx) => {
      const currentUser = await lockActiveAccount(tx, user.id);
      if (currentUser.authHash !== user.authHash || (currentUser.lockoutUntil && currentUser.lockoutUntil > new Date())) {
        throw new AuthenticationRejected();
      }
      // Reset lockout tracking on successful auth
      await tx.user.update({
        where: { id: user.id },
        data: { failedLoginAttempts: 0, lockoutUntil: null, lastLoginAt: new Date(), lastLoginIp: req.ip },
      });

      await recordAuditEvent(user.id, "LOGIN_SUCCESS", { ip: req.ip }, tx);

      const challenge = await currentFactorChallenge(tx, user.id);
      if (challenge) return challenge;

      const issued = await issueSession(tx, currentUser, {
        ipAddress: req.ip, userAgent: userAgentStr, browser, os, deviceType, deviceFingerprint, isSuspicious,
      });
      const metadata = { sessionId: issued.session.id, browser, os, deviceType, ip: req.ip, isSuspicious };
      await recordAuditEvent(user.id, "SESSION_CREATED", { sessionId: issued.session.id, ip: req.ip }, tx);
      await recordAuditEvent(user.id, "DEVICE_SESSION_CREATED", metadata, tx);
      if (isSuspicious) await recordAuditEvent(user.id, "SUSPICIOUS_DEVICE_DETECTED", { ...metadata, reason: "new_unrecognized_device" }, tx);
      return issued;
    });
  } catch (err) {
    logger.warn("Login session transaction failed");
    return res.status(err instanceof AuthenticationRejected ? 401 : 503).json({ error: "Authentication failed; sign in again to retry" });
  }
  if ("mfaRequired" in issued) return res.json(issued);
  const { accessToken, refreshToken } = issued;

  setRefreshCookie(res, refreshToken);
  res.json({
    accessToken,
    kdf: {
      salt: user.kdfSalt,
      memoryKb: user.kdfMemoryKb,
      iterations: user.kdfIterations,
      parallelism: user.kdfParallelism,
    },
    encryptedVaultKey: {
      ciphertext: user.encryptedVaultKeyCiphertext,
      iv: user.encryptedVaultKeyIv,
    },
  });
});

// ── Refresh Token Rotation with Replay Detection ────────────────────────────
router.post("/refresh", async (req, res) => {
  const tokenFromCookie = req.cookies?.refreshToken;
  const tokenFromBody = req.body?.refreshToken;
  const rawToken = tokenFromCookie || tokenFromBody;

  if (!rawToken) {
    return res.status(400).json({ error: "Missing refresh token" });
  }

  // Anti-CSRF defense: If refreshed via ambient cookie, enforce custom request header
  if (tokenFromCookie) {
    const customHeader = req.headers["x-requested-with"];
    const validHeaders = ["XMLHttpRequest", "SentinelVault"];
    const headerValue = Array.isArray(customHeader) ? customHeader[0] : customHeader;
    if (!headerValue || !validHeaders.includes(headerValue)) {
      return res.status(403).json({ error: "Missing required CSRF protection header" });
    }
  }

  let payload;
  try {
    payload = verifyRefreshToken(rawToken);
    if (!payload.sub || !payload.sessionId || !payload.family || !payload.jti) throw new Error();
  } catch {
    clearRefreshCookie(res);
    return res.status(401).json({ error: "Invalid refresh token" });
  }

  try {
    const incomingHash = hashToken(rawToken);
    // This observation distinguishes an overlapping loser from a later replay.
    // It is NOT the authorization/consumption decision: those occur under locks.
    const observed = await prisma.refreshToken.findUnique({ where: { tokenHash: incomingHash } });
    if (!observed || observed.userId !== payload.sub || observed.sessionId !== payload.sessionId) {
      throw new AuthenticationRejected();
    }
    const result = await prisma.$transaction(async (tx) => {
      const user = await lockActiveAccount(tx, payload.sub);
      try { verifyRefreshToken(rawToken); } catch { throw new AuthenticationRejected(); }
      await tx.$queryRaw`SELECT id FROM "Session" WHERE id = ${payload.sessionId} FOR UPDATE`;
      const session = await tx.session.findUnique({ where: { id: payload.sessionId } });
      const now = new Date();
      if (!session || session.userId !== user.id || session.tokenFamily !== payload.family ||
          session.revokedAt || session.expiresAt <= now ||
          now.getTime() - session.lastActiveAt.getTime() > 30 * 60 * 1000) {
        throw new AuthenticationRejected();
      }
      if (observed.usedAt || observed.revoked) {
        await tx.session.update({ where: { id: session.id }, data: { revokedAt: now } });
        await tx.refreshToken.updateMany({ where: { sessionId: session.id }, data: { revoked: true } });
        await recordAuditEvent(user.id, "REFRESH_TOKEN_REUSE_DETECTED", { sessionId: session.id }, tx);
        return { kind: "replay" as const };
      }
      // PostgreSQL rechecks this predicate after a concurrent writer commits.
      const consumed = await tx.refreshToken.updateMany({
        where: { id: observed.id, tokenHash: incomingHash, userId: user.id, sessionId: session.id,
          usedAt: null, revoked: false, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (consumed.count !== 1) return { kind: "conflict" as const };
      const refreshToken = signRefreshToken(user.id, session.id, session.tokenFamily);
      const newHash = hashToken(refreshToken);
      await tx.refreshToken.create({ data: {
        sessionId: session.id, userId: user.id, tokenHash: newHash,
        expiresAt: new Date(Math.min(session.expiresAt.getTime(), now.getTime() + 30 * 24 * 60 * 60 * 1000)),
      } });
      await tx.session.update({ where: { id: session.id }, data: { lastTokenHash: newHash, lastActiveAt: now } });
      const accessToken = signAccessToken({ sub: user.id, sessionId: session.id, email: user.email, isSuperAdmin: user.isSuperAdmin });
      await recordAuditEvent(user.id, "REFRESH_TOKEN_ROTATED", { sessionId: session.id }, tx);
      return { kind: "success" as const, refreshToken, accessToken };
    });
    if (result.kind !== "success") {
      // Do not overwrite a concurrent winner's Set-Cookie with a clearing cookie.
      if (result.kind === "replay") clearRefreshCookie(res);
      return res.status(401).json({ error: "Invalid or already used refresh token" });
    }
    setRefreshCookie(res, result.refreshToken);
    return res.json({ accessToken: result.accessToken });
  } catch (err) {
    if (err instanceof AuthenticationRejected) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: "Invalid refresh token" });
    }
    // ORM errors can contain credential parameters: never log the raw error.
    logger.warn("Refresh transaction failed");
    return res.status(503).json({ error: "Authentication temporarily unavailable" });
  }
});

// ── Logout (Single Session) ──────────────────────────────────────────────────
router.post("/logout", async (req, res) => {
  const tokenFromCookie = req.cookies?.refreshToken;
  const tokenFromBody = req.body?.refreshToken;
  const rawToken = tokenFromCookie || tokenFromBody;

  if (rawToken) {
    try {
      const incomingHash = hashToken(rawToken);
      const stored = await prisma.refreshToken.findUnique({ where: { tokenHash: incomingHash } });
      if (stored) {
        await prisma.$transaction(async (tx) => {
          // Revocation is allowed even for disabled accounts.
          await acquireUserAdvisoryLock(tx, stored.userId);
          if (stored.sessionId) {
            await tx.session.update({ where: { id: stored.sessionId }, data: { revokedAt: new Date() } });
            await tx.refreshToken.updateMany({ where: { sessionId: stored.sessionId }, data: { revoked: true } });
            await recordAuditEvent(stored.userId, "SESSION_REVOKED", { sessionId: stored.sessionId }, tx);
          } else {
            await tx.refreshToken.update({ where: { id: stored.id }, data: { revoked: true } });
          }
          await recordAuditEvent(stored.userId, "LOGOUT", { sessionId: stored.sessionId }, tx);
        });
      }
    } catch {
      return res.status(503).json({ error: "Logout temporarily unavailable" });
    }
  }

  clearRefreshCookie(res);
  res.status(204).send();
});

// ── Logout All Sessions ──────────────────────────────────────────────────────
router.post("/logout-all", requireAuth, async (req: AuthedRequest, res) => {
  const userId = req.userId!;

  await prisma.$transaction(async (tx) => {
    await acquireUserAdvisoryLock(tx, userId);
    await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.refreshToken.updateMany({ where: { userId, revoked: false }, data: { revoked: true } });
    await recordAuditEvent(userId, "SESSION_REVOKED_ALL", { ip: req.ip }, tx);
  });

  clearRefreshCookie(res);
  res.status(204).send();
});

export default router;
