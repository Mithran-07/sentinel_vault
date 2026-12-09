import request from 'supertest';
import jwt from 'jsonwebtoken';
import { generateSync } from 'otplib';
import { app, prisma, account, cleanup, hash, barrierRead, authValue } from '../cp1a/helpers';
import { signMfaChallengeToken, signRefreshToken } from '../../lib/jwt';
import { hashRecoveryCode } from '../../lib/recovery';
import { secretProtection } from '../../lib/mfa';
import { getChallengeStore, ChallengeStoreUnavailableError } from '../../lib/challenge-store';
import { totpRateLimiter } from '../../routes/mfa';
import { logger } from '../../lib/logger';

const refresh = (token: string) => request(app).post('/api/auth/refresh').send({ refreshToken: token });
const recover = (mfaToken: string, recoveryCode = 'CP1B-SYNTHETIC-CODE') => request(app).post('/api/auth/recovery/verify').send({ mfaToken, recoveryCode });
const totp = (mfaToken: string, code: string) => request(app).post('/api/auth/mfa/totp/authenticate').send({ mfaToken, code });
const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const cookie = (r: any) => r.headers['set-cookie'][0].split(';')[0];
async function fixture() {
  const a = await account();
  const token = signRefreshToken(a.user.id, a.session.id, a.session.tokenFamily);
  const stored = await prisma.refreshToken.create({ data: { userId: a.user.id, sessionId: a.session.id, tokenHash: hash(token), expiresAt: a.session.expiresAt } });
  return { ...a, token, stored };
}
async function recoveryFixture() {
  const a = await fixture();
  const code = await prisma.recoveryCode.create({ data: { userId: a.user.id, codeHash: await hashRecoveryCode('CP1B-SYNTHETIC-CODE') } });
  return { ...a, code, challenge: signMfaChallengeToken(a.user.id) };
}
async function enroll(userId: string) {
  await prisma.mfaMethod.create({ data: { userId, type: 'TOTP', verifiedAt: new Date(), secretEncrypted: JSON.stringify(await secretProtection.encryptSecret(secret)) } });
}
// Inject a failure AFTER a real SQL write, retaining a real transaction/rollback.
function failWrite(model: string, method: string) {
  const original = prisma.$transaction.bind(prisma);
  return jest.spyOn(prisma, '$transaction').mockImplementation(((work: any, options: any) => original(async (tx: any) => work(new Proxy(tx, {
    get(target, key) {
      if (key !== model) return target[key];
      return new Proxy(target[key], { get(delegate, operation) {
        if (operation !== method) return delegate[operation];
        return async (...args: any[]) => { await delegate[operation](...args); throw new Error('SYNTHETIC_SECRET_MUST_NOT_LEAK'); };
      } });
    },
  })), options)) as any);
}
async function state(a: Awaited<ReturnType<typeof fixture>>) {
  return {
    sessions: await prisma.session.findMany({ where: { userId: a.user.id }, orderBy: { id: 'asc' } }),
    tokens: await prisma.refreshToken.findMany({ where: { userId: a.user.id }, orderBy: { id: 'asc' } }),
    codes: await prisma.recoveryCode.findMany({ where: { userId: a.user.id } }),
    audit: await prisma.auditEvent.findMany({ where: { userId: a.user.id } }),
  };
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
beforeEach(() => { for (const ip of ['127.0.0.1', '::ffff:127.0.0.1', '::1']) totpRateLimiter.resetKey(ip); });
afterEach(() => jest.restoreAllMocks());
afterAll(cleanup);

it('refresh commits one successor, preserves family and caps expiry at session expiry', async () => {
  const a = await fixture(); const r = await refresh(a.token); expect(r.status).toBe(200);
  expect(r.body.refreshToken).toBeUndefined(); expect(r.headers['set-cookie']).toBeDefined();
  const tokens = await prisma.refreshToken.findMany({ where: { sessionId: a.session.id } });
  expect(tokens).toHaveLength(2); expect(tokens.filter(t => t.usedAt === null)).toHaveLength(1);
  expect(tokens.find(t => t.usedAt === null)!.expiresAt).toEqual(a.session.expiresAt);
});
it('sequential replay revokes the winner family and access', async () => {
  const a = await fixture(); const first = await refresh(a.token); expect(first.status).toBe(200);
  expect((await refresh(a.token)).status).toBe(401);
  expect(await prisma.refreshToken.count({ where: { sessionId: a.session.id, revoked: false } })).toBe(0);
  expect((await request(app).get('/api/vault/items').auth(first.body.accessToken, { type: 'bearer' })).status).toBe(401);
});
it.each(['revoked-token', 'revoked-session', 'expired-session', 'idle-session', 'suspended', 'deleted', 'expired-record'])('refresh rejects %s without issuance', async (kind) => {
  const a = await fixture();
  if (kind === 'revoked-token') await prisma.refreshToken.update({ where: { id: a.stored.id }, data: { revoked: true } });
  if (kind === 'expired-record') await prisma.refreshToken.update({ where: { id: a.stored.id }, data: { expiresAt: new Date(0) } });
  if (kind === 'revoked-session') await prisma.session.update({ where: { id: a.session.id }, data: { revokedAt: new Date() } });
  if (kind === 'expired-session') await prisma.session.update({ where: { id: a.session.id }, data: { expiresAt: new Date(0) } });
  if (kind === 'idle-session') await prisma.session.update({ where: { id: a.session.id }, data: { lastActiveAt: new Date(Date.now() - 31 * 60000) } });
  if (kind === 'suspended') await prisma.user.update({ where: { id: a.user.id }, data: { isSuspended: true } });
  if (kind === 'deleted') await prisma.user.update({ where: { id: a.user.id }, data: { deletedAt: new Date() } });
  expect((await refresh(a.token)).status).toBe(401);
  expect(await prisma.refreshToken.count({ where: { userId: a.user.id } })).toBe(1);
  expect((await prisma.refreshToken.findUniqueOrThrow({ where: { id: a.stored.id } })).usedAt).toBeNull();
});
it.each(['subject', 'session', 'family', 'missing-session'])('refresh rejects mismatched %s binding', async (kind) => {
  const a = await fixture(); const other = await account();
  const bad = signRefreshToken(kind === 'subject' ? other.user.id : a.user.id, kind === 'session' ? other.session.id : a.session.id, kind === 'family' ? 'wrong-family' : a.session.tokenFamily);
  await prisma.refreshToken.update({ where: { id: a.stored.id }, data: { tokenHash: hash(bad), ...(kind === 'missing-session' ? { sessionId: null } : {}) } });
  expect((await refresh(bad)).status).toBe(401);
  expect(await prisma.refreshToken.count({ where: { userId: a.user.id } })).toBe(1);
});
it.each(['refreshToken.create', 'session.update', 'auditEvent.create'])('refresh rolls back after %s failure and permits retry', async (point) => {
  const a = await fixture(); const before = await state(a); const log = jest.spyOn(logger, 'warn').mockImplementation(() => {});
  const [model, method] = point.split('.'); const fault = failWrite(model, method);
  const failed = await refresh(a.token); fault.mockRestore();
  expect(failed.status).toBe(503); expect(failed.headers['set-cookie']).toBeUndefined();
  expect(failed.text).not.toContain('SYNTHETIC_SECRET'); expect(JSON.stringify(log.mock.calls)).not.toContain('SYNTHETIC_SECRET');
  expect(await state(a)).toEqual(before); expect((await refresh(a.token)).status).toBe(200);
});
it('overlapping refresh loser neither clears cookie nor revokes winner', async () => {
  const a = await fixture(); const release = barrierRead(prisma.refreshToken, 'findUnique');
  let results: any[]; try { results = await Promise.all([refresh(a.token), refresh(a.token)]); } finally { release(); }
  expect(results!.map(r => r.status).sort()).toEqual([200, 401]);
  const loser = results!.find(r => r.status === 401); expect(loser.headers['set-cookie']).toBeUndefined();
  const winner = results!.find(r => r.status === 200);
  expect((await request(app).post('/api/auth/refresh').set('Cookie', cookie(winner)).set('X-Requested-With', 'SentinelVault').send({})).status).toBe(200);
});
it('committing session revocation while refresh waits on its row prevents issuance', async () => {
  const a = await fixture(); const locked = deferred(), release = deferred(), waiting = deferred();
  const transaction = prisma.$transaction.bind(prisma);
  const revoke = transaction(async tx => { await tx.session.update({ where: { id: a.session.id }, data: { revokedAt: new Date() } }); locked.resolve(); await release.promise; });
  await locked.promise;
  const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((work: any) => transaction(async (tx: any) => work(new Proxy(tx, { get(target, key) {
    if (key !== '$queryRaw') return target[key];
    return (...args: any[]) => { if (String(args[0]).includes('"Session"')) waiting.resolve(); return target.$queryRaw(...args); };
  } })))) as any);
  const pending = refresh(a.token).then(r => r);
  try { await waiting.promise; release.resolve(); await revoke; expect((await pending).status).toBe(401); }
  finally { release.resolve(); spy.mockRestore(); await revoke; }
  expect(await prisma.refreshToken.count({ where: { sessionId: a.session.id } })).toBe(1);
});
it('suspension after refresh observation is rechecked in transaction', async () => {
  const a = await fixture(); const read = prisma.refreshToken.findUnique.bind(prisma.refreshToken);
  jest.spyOn(prisma.refreshToken, 'findUnique').mockImplementationOnce((async (args: any) => { const result = await read(args); await prisma.user.update({ where: { id: a.user.id }, data: { isSuspended: true } }); return result; }) as any);
  expect((await refresh(a.token)).status).toBe(401);
});
it('recovery revokes old sessions/tokens and creates a usable complete session', async () => {
  const a = await recoveryFixture(); const r = await recover(a.challenge); expect(r.status).toBe(200);
  expect(r.body.encryptedVaultKey).toEqual({ iv: a.user.encryptedVaultKeyIv, ciphertext: a.user.encryptedVaultKeyCiphertext });
  expect((await prisma.session.findUniqueOrThrow({ where: { id: a.session.id } })).revokedAt).not.toBeNull();
  expect((await prisma.refreshToken.findUniqueOrThrow({ where: { id: a.stored.id } })).revoked).toBe(true);
  expect((await request(app).get('/api/vault/items').auth(r.body.accessToken, { type: 'bearer' })).status).toBe(200);
});
it.each(['invalid-code', 'consumed-code', 'expired-code', 'expired-challenge', 'missing-jti', 'wrong-purpose', 'wrong-owner', 'suspended', 'deleted'])('recovery rejects %s without a session or code transition', async (kind) => {
  const a = await recoveryFixture(); let challenge = a.challenge;
  if (kind === 'consumed-code') await prisma.recoveryCode.update({ where: { id: a.code.id }, data: { usedAt: new Date() } });
  if (kind === 'expired-code') await prisma.recoveryCode.update({ where: { id: a.code.id }, data: { expiresAt: new Date(0) } });
  if (kind === 'expired-challenge' || kind === 'missing-jti' || kind === 'wrong-purpose') challenge = jwt.sign({ sub: a.user.id, purpose: kind === 'wrong-purpose' ? 'access' : 'mfa_challenge', ...(kind === 'missing-jti' ? {} : { jti: 'synthetic-' + a.user.id }) }, process.env.JWT_ACCESS_SECRET!, { expiresIn: kind === 'expired-challenge' ? -1 : 300 });
  if (kind === 'wrong-owner') challenge = signMfaChallengeToken((await account()).user.id);
  if (kind === 'suspended') await prisma.user.update({ where: { id: a.user.id }, data: { isSuspended: true } });
  if (kind === 'deleted') await prisma.user.update({ where: { id: a.user.id }, data: { deletedAt: new Date() } });
  const before = await state(a); expect((await recover(challenge, kind === 'invalid-code' ? 'wrong' : undefined)).status).toBe(401);
  const after = await state(a); expect(after.sessions).toEqual(before.sessions); expect(after.tokens).toEqual(before.tokens); expect(after.codes).toEqual(before.codes);
});
it.each(['refreshToken.create', 'session.update', 'auditEvent.create'])('recovery rolls back after %s failure, burns challenge and permits fresh-challenge retry', async (point) => {
  const a = await recoveryFixture(); const before = await state(a); const [model, method] = point.split('.'); const fault = failWrite(model, method);
  const r = await recover(a.challenge); fault.mockRestore(); expect(r.status).toBe(503); expect(r.headers['set-cookie']).toBeUndefined();
  expect(r.text).not.toContain('SYNTHETIC_SECRET'); expect(await state(a)).toEqual(before);
  expect((await recover(a.challenge)).status).toBe(401);
  expect((await recover(signMfaChallengeToken(a.user.id))).status).toBe(200);
});
it('challenge-store failure leaves recovery SQL state untouched', async () => {
  const a = await recoveryFixture(); const before = await state(a);
  jest.spyOn(getChallengeStore(), 'consumeJti').mockRejectedValueOnce(new ChallengeStoreUnavailableError('synthetic outage'));
  expect((await recover(a.challenge)).status).toBe(503); expect(await state(a)).toEqual(before);
});
it.each([1, 2, 3])('different challenges racing for one recovery code have one winner %i', async () => {
  const a = await recoveryFixture(); const release = barrierRead(prisma.recoveryCode, 'findMany');
  let results: any[]; try { results = await Promise.all([recover(a.challenge), recover(signMfaChallengeToken(a.user.id))]); } finally { release(); }
  expect(results!.map(r => r.status).sort()).toEqual([200, 401]);
  expect(await prisma.session.count({ where: { userId: a.user.id, revokedAt: null } })).toBe(1);
  expect(await prisma.recoveryCode.count({ where: { userId: a.user.id, usedAt: { not: null } } })).toBe(1);
});
it('same challenge cannot consume two different recovery codes', async () => {
  const a = await recoveryFixture(); await prisma.recoveryCode.create({ data: { userId: a.user.id, codeHash: await hashRecoveryCode('SECOND-SYNTHETIC-CODE') } });
  const release = barrierRead(prisma.recoveryCode, 'findMany'); let results: any[];
  try { results = await Promise.all([recover(a.challenge), recover(a.challenge, 'SECOND-SYNTHETIC-CODE')]); } finally { release(); }
  expect(results!.map(r => r.status).sort()).toEqual([200, 401]);
  expect(await prisma.recoveryCode.count({ where: { userId: a.user.id, usedAt: null } })).toBe(1);
});
it.each(['deletedAt', 'isSuspended'])('recovery rechecks account %s after code observation', async field => {
  const a = await recoveryFixture(); const read = prisma.recoveryCode.findMany.bind(prisma.recoveryCode);
  jest.spyOn(prisma.recoveryCode, 'findMany').mockImplementationOnce((async (args: any) => { const result = await read(args); await prisma.user.update({ where: { id: a.user.id }, data: { [field]: field === 'deletedAt' ? new Date() : true } }); return result; }) as any);
  expect((await recover(a.challenge)).status).toBe(401);
  expect((await prisma.recoveryCode.findUniqueOrThrow({ where: { id: a.code.id } })).usedAt).toBeNull();
});
it.each(['totp-first', 'recovery-first'])('MFA challenge is single-use across factors: %s', async order => {
  const a = await recoveryFixture(); await enroll(a.user.id); const code = generateSync({ secret });
  const first = order === 'totp-first' ? await totp(a.challenge, code) : await recover(a.challenge);
  const second = order === 'totp-first' ? await recover(a.challenge) : await totp(a.challenge, code);
  expect(first.status).toBe(200); expect(second.status).toBe(401);
});
it.each(['suspended', 'deleted'])('TOTP refuses %s account', async kind => {
  const a = await fixture(); await enroll(a.user.id);
  await prisma.user.update({ where: { id: a.user.id }, data: kind === 'suspended' ? { isSuspended: true } : { deletedAt: new Date() } });
  expect((await totp(signMfaChallengeToken(a.user.id), generateSync({ secret }))).status).toBe(401);
  expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(1);
});
it('TOTP issuance failure rolls back session/token/audit and burns challenge', async () => {
  const a = await fixture(); await enroll(a.user.id); const challenge = signMfaChallengeToken(a.user.id); const before = await state(a);
  const fault = failWrite('refreshToken', 'create'); const result = await totp(challenge, generateSync({ secret })); fault.mockRestore();
  expect(result.status).toBe(503); expect(result.headers['set-cookie']).toBeUndefined(); expect(await state(a)).toEqual(before);
  expect((await totp(challenge, generateSync({ secret }))).status).toBe(401);
});
it('partial MFA challenge never authorizes vault access or creates a login session', async () => {
  const a = await fixture(); await enroll(a.user.id);
  const login = await request(app).post('/api/auth/login').send({ email: a.user.email, authHash: authValue });
  expect(login.body.mfaRequired).toBe(true); expect(login.headers['set-cookie']).toBeUndefined();
  expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(1);
  expect((await request(app).get('/api/vault/items').auth(login.body.mfaToken, { type: 'bearer' })).status).toBe(401);
});
it('logout invalidates both the old access token and any successor refresh', async () => {
  const a = await fixture(); const r = await refresh(a.token);
  expect((await request(app).post('/api/auth/logout').set('Cookie', cookie(r)).send({})).status).toBe(204);
  expect((await request(app).get('/api/vault/items').auth(r.body.accessToken, { type: 'bearer' })).status).toBe(401);
  expect((await request(app).post('/api/auth/refresh').set('Cookie', cookie(r)).set('X-Requested-With', 'SentinelVault').send({})).status).toBe(401);
});
it('ordinary login issuance rollback leaves no partial session or refresh token', async () => {
  const a = await fixture(); const fault = failWrite('refreshToken', 'create');
  const r = await request(app).post('/api/auth/login').send({ email: a.user.email, authHash: authValue }); fault.mockRestore();
  expect(r.status).toBe(503); expect(r.headers['set-cookie']).toBeUndefined(); expect(r.text).not.toContain('SYNTHETIC_SECRET');
  expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(1);
  expect(await prisma.refreshToken.count({ where: { userId: a.user.id } })).toBe(1);
});
it('TOTP rechecks account after factor verification', async () => {
  const a = await fixture(); await enroll(a.user.id); const read = prisma.mfaMethod.findFirst.bind(prisma.mfaMethod);
  jest.spyOn(prisma.mfaMethod, 'findFirst').mockImplementationOnce((async (args: any) => { const result = await read(args); await prisma.user.update({ where: { id: a.user.id }, data: { deletedAt: new Date() } }); return result; }) as any);
  expect((await totp(signMfaChallengeToken(a.user.id), generateSync({ secret }))).status).toBe(401);
  expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(1);
});
it('recovery invalidates a successor issued by a concurrent refresh', async () => {
  const a = await recoveryFixture(); const observed = deferred(), release = deferred(); const read = prisma.recoveryCode.findMany.bind(prisma.recoveryCode);
  const spy = jest.spyOn(prisma.recoveryCode, 'findMany').mockImplementationOnce((async (args: any) => { const result = await read(args); observed.resolve(); await release.promise; return result; }) as any);
  const pending = recover(a.challenge).then(r => r); await observed.promise;
  try {
    const rotated = await refresh(a.token); expect(rotated.status).toBe(200); release.resolve(); expect((await pending).status).toBe(200);
    expect((await request(app).get('/api/vault/items').auth(rotated.body.accessToken, { type: 'bearer' })).status).toBe(401);
    expect(await prisma.session.count({ where: { userId: a.user.id, revokedAt: null } })).toBe(1);
    expect(await prisma.refreshToken.count({ where: { sessionId: a.session.id, revoked: false } })).toBe(0);
  } finally { release.resolve(); spy.mockRestore(); }
});
