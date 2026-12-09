import { generateSync } from 'otplib';
import { secretProtection } from '../../lib/mfa';
const request = require('supertest');
import { account, app, authValue, cleanup, prisma } from '../cp1a/helpers';

afterEach(() => jest.restoreAllMocks());
afterAll(cleanup);

it('challenges when TOTP commits between password verification and session issuance', async () => {
  const { user, token } = await account();
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  await prisma.mfaMethod.create({ data: { userId: user.id, type: 'TOTP', secretEncrypted: JSON.stringify(await secretProtection.encryptSecret(secret)) } });
  const sessions = await prisma.session.count({ where: { userId: user.id } });
  const original = prisma.session.findMany.bind(prisma.session);
  // Device evaluation runs after password verification and before the issuance lock.
  jest.spyOn(prisma.session, 'findMany').mockImplementationOnce((async (args: any) => {
    const enrollment = await request(app).post('/api/auth/mfa/totp/verify').auth(token,{type:'bearer'}).send({code:generateSync({secret})});
    expect(enrollment.status).toBe(200);
    return original(args);
  }) as any);
  const response = await request(app).post('/api/auth/login').send({ email: user.email, authHash: authValue });
  expect(response.body.mfaRequired).toBe(true);
  expect(response.body.methods).toContain('totp');
  expect(response.body.accessToken).toBeUndefined();
  expect(response.headers['set-cookie']).toBeUndefined();
  expect(await prisma.session.count({ where: { userId: user.id } })).toBe(sessions);
});

it('passkey enrollment after a completed login requires a challenge on the next login', async () => {
  const { user } = await account();
  const login = () => request(app).post('/api/auth/login').send({ email:user.email, authHash:authValue });
  expect((await login()).body.accessToken).toEqual(expect.any(String));
  await prisma.passkey.create({ data: { userId:user.id, credentialId:'fixture-passkey', publicKey:'unused', signCount:0, deviceType:'singleDevice' } });
  const next = await login();
  expect(next.body.methods).toEqual(['passkey','recovery']);
  expect(next.body.accessToken).toBeUndefined();
});
