// WebAuthn cryptographic verification is mocked; account/challenge/transaction
// integration below uses the actual routes and isolated PostgreSQL.
jest.mock('../../lib/passkey', () => ({
  verifyPasskeyAuthentication: jest.fn(async () => ({ verified: true, authenticationInfo: { newCounter: 2 } })),
  createPasskeyAuthenticationOptions: jest.fn(async () => ({ options: {}, challengeId: 'synthetic-webauthn' })),
}));
import express from 'express';
import request from 'supertest';
import { prisma, account, cleanup } from '../cp1a/helpers';
import passkeys from '../../routes/passkeys';
import { signMfaChallengeToken } from '../../lib/jwt';
import { getChallengeStore, ChallengeStoreUnavailableError } from '../../lib/challenge-store';
import { verifyPasskeyAuthentication } from '../../lib/passkey';
import { errorHandler } from '../../middleware/errorHandler';
const app = express(); app.use(express.json()); app.use('/api/auth/passkeys', passkeys); app.use(errorHandler);
async function fixture() {
  const a = await account();
  const passkey = await prisma.passkey.create({ data: { userId: a.user.id, credentialId: 'synthetic-' + a.user.id, publicKey: 'synthetic-public-key', signCount: 1 } });
  return { ...a, passkey, challenge: signMfaChallengeToken(a.user.id) };
}
const complete = (a: Awaited<ReturnType<typeof fixture>>, token: string | undefined = a.challenge) => request(app).post('/api/auth/passkeys/authenticate/complete').send({ challengeId: 'synthetic-webauthn', response: { id: a.passkey.credentialId }, mfaToken: token });
afterEach(() => jest.restoreAllMocks()); afterAll(cleanup);
it('passkey MFA binds factors, consumes shared challenge, creates complete session and rejects replay', async () => {
  const a = await fixture(); const r = await complete(a); expect(r.status).toBe(200); expect(r.body.accessToken).toBeDefined(); expect(r.body.encryptedVaultKey).toBeDefined();
  expect(r.headers['set-cookie']).toBeDefined(); expect((await complete(a)).status).toBe(401);
  expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(2);
});
it('passkey belonging to another user cannot complete a primary challenge', async () => {
  const a = await fixture(), b = await account(); expect((await complete(a, signMfaChallengeToken(b.user.id))).status).toBe(401);
  expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(1);
});
it.each(['suspended', 'deleted'])('passkey authentication rejects %s account', async state => {
  const a = await fixture(); await prisma.user.update({ where: { id: a.user.id }, data: state === 'suspended' ? { isSuspended: true } : { deletedAt: new Date() } });
  expect((await complete(a)).status).toBe(401); expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(1);
});
it('passkey rejects a challenge already consumed by another factor', async () => {
  const a = await fixture(); const payload = JSON.parse(Buffer.from(a.challenge.split('.')[1], 'base64url').toString());
  await getChallengeStore().consumeJti(payload.jti, 360); expect((await complete(a)).status).toBe(401);
});
it('passkey challenge store outage fails closed', async () => {
  const a = await fixture(); jest.spyOn(getChallengeStore(), 'consumeJti').mockRejectedValueOnce(new ChallengeStoreUnavailableError('synthetic'));
  expect((await complete(a)).status).toBe(503); expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(1);
});
it('passkey verification failure creates no session', async () => {
  const a = await fixture(); (verifyPasskeyAuthentication as jest.Mock).mockResolvedValueOnce({ verified: false });
  expect((await complete(a)).status).toBe(401); expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(1);
});
it('passkey rollback restores counter, session and refresh state', async () => {
  const a = await fixture(); const original = prisma.$transaction.bind(prisma);
  const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((work: any) => original(async (tx: any) => work(new Proxy(tx, { get(target, key) {
    if (key !== 'refreshToken') return target[key];
    return new Proxy(target.refreshToken, { get(delegate, operation) { if (operation !== 'create') return delegate[operation]; return async (args: any) => { await delegate.create(args); throw new Error('synthetic SQL fault'); }; } });
  } })))) as any);
  const r = await complete(a); spy.mockRestore(); expect(r.status).toBe(401); expect(r.headers['set-cookie']).toBeUndefined();
  expect((await prisma.passkey.findUniqueOrThrow({ where: { id: a.passkey.id } })).signCount).toBe(1);
  expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(1);
  expect(await prisma.refreshToken.count({ where: { userId: a.user.id } })).toBe(0);
  expect(await prisma.auditEvent.count({ where: { userId: a.user.id } })).toBe(0);
});
it('account suspension after WebAuthn verification is rechecked before session issuance', async () => {
  const a = await fixture(); (verifyPasskeyAuthentication as jest.Mock).mockImplementationOnce(async () => {
    await prisma.user.update({ where: { id: a.user.id }, data: { isSuspended: true } });
    return { verified: true, authenticationInfo: { newCounter: 2 } };
  });
  expect((await complete(a)).status).toBe(401); expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(1);
});
