import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { inflateRawSync } from 'zlib';
import { account, cleanup, prisma } from '../cp1a/helpers';
import { hashRecoveryCode } from '../../lib/recovery';
import recovery from '../../routes/recovery';
import * as audit from '../../lib/audit';
jest.mock('openid-client', () => ({})); // Only OIDC uses this module.
import { ssoAuthRouter } from '../../routes/sso';
const { signXml } = require('@node-saml/node-saml/lib/xml');
const app = express().use(cookieParser()).use(express.json()).use('/api/auth/sso', ssoAuthRouter).use('/recovery', recovery);
const directory = mkdtempSync(join(tmpdir(), 'cp1c-idp-'));
let user: Awaited<ReturnType<typeof account>>, orgId: string, providerId: string, privateKey: string;
const issuer = 'https://idp.invalid';
const acs = () => process.env.API_URL + '/api/auth/sso/saml/acs/' + orgId;
const audience = () => process.env.API_URL + '/api/auth/sso/saml/metadata/' + orgId;
beforeAll(async () => {
  const key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=cp1c.invalid','-keyout',key,'-out',cert], { stdio: 'ignore' });
  privateKey = readFileSync(key,'utf8');
  user = await account();
  const org = await prisma.organization.create({ data: { name: 'fixture', members: { create: { userId: user.user.id } },
    identityProvider: { create: { type: 'SAML', entityId: issuer, ssoUrl: issuer + '/login', x509Certificate: readFileSync(cert,'utf8') } } }, include: { identityProvider: true } });
  orgId = org.id; providerId = org.identityProvider!.id;
  await prisma.ssoIdentity.create({ data: { providerId, userId: user.user.id, verifiedIssuer:'https://idp.invalid',verifiedProtocol:'SAML',subject: 'test-subject' } });
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  if (orgId) await prisma.organization.delete({ where: { id: orgId } });
  await cleanup();
  rmSync(directory, { recursive: true, force: true });
});
async function begin() {
  const res = await request(app).get('/api/auth/sso/login').query({ identifier: user.user.email });
  expect(res.status).toBe(200);
  const encoded = new URL(res.body.loginUrl).searchParams.get('SAMLRequest')!;
  const id = / ID="([^"]+)"/.exec(inflateRawSync(Buffer.from(encoded,'base64')).toString())![1];
  return { id, cookie: res.headers['set-cookie'][0].split(';')[0] };
}
function response(requestId: string, variant = 'valid', assertionId = '_' + randomUUID()) {
  const now = new Date().toISOString(), end = new Date(Date.now() + (variant === 'expired' ? -60000 : 60000)).toISOString();
  const sp = variant === 'audience' ? 'wrong' : audience();
  const target = variant === 'destination' ? 'https://wrong.invalid' : acs();
  let xml = `<p:Response xmlns:p="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:s="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${now}" Destination="${target}" InResponseTo="${requestId}">
  <s:Issuer>${issuer}</s:Issuer><p:Status><p:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></p:Status>
  <s:Assertion ID="${assertionId}" Version="2.0" IssueInstant="${now}"><s:Issuer>${variant === 'issuer' ? 'wrong' : issuer}</s:Issuer>
  <s:Subject><s:NameID>test-subject</s:NameID><s:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><s:SubjectConfirmationData Recipient="${variant === 'recipient' ? 'wrong' : acs()}" InResponseTo="${requestId}" NotOnOrAfter="${end}"/></s:SubjectConfirmation></s:Subject>
  <s:Conditions NotBefore="${now}" NotOnOrAfter="${end}"><s:AudienceRestriction><s:Audience>${sp}</s:Audience></s:AudienceRestriction></s:Conditions>
  <s:AuthnStatement AuthnInstant="${now}"/></s:Assertion></p:Response>`;
  for (const node of ['Assertion','Response']) {
    const path = "//*[local-name()='" + node + "']";
    xml = signXml(xml, path, { reference: path + "/*[local-name()='Issuer']", action: 'after' },
      { privateKey, signatureAlgorithm: 'sha256', digestAlgorithm: 'sha256' });
  }
  if (variant === 'signature') xml = xml.replace('test-subject','changed-subject');
  return Buffer.from(xml).toString('base64');
}
const callback = (cookie: string, xml: string) => request(app).post('/api/auth/sso/saml/acs/' + orgId).set('Cookie',cookie).type('form').send({ SAMLResponse: xml });
const complete = (cookie: string) => request(app).post('/api/auth/sso/complete').set('Cookie',cookie).set('X-Requested-With','SentinelVault');

it.each(['signature','issuer','audience','expired','destination','recipient'])('rejects SAML %s failure', async variant => {
  const start = await begin();
  expect((await callback(start.cookie, response(start.id, variant))).status).toBe(401);
});
it('isolates browser, consumes request/assertion once, rolls back failed issuance and defeats racing receipt replay', async () => {
  const start = await begin(), assertionId = '_' + randomUUID();
  const xml = response(start.id, 'valid', assertionId);
  expect((await callback('ssoBinding=wrong',xml)).status).toBe(401);
  const callbacks = await Promise.all([callback(start.cookie,xml),callback(start.cookie,response(start.id))]);
  expect(callbacks.map(r => r.status).sort()).toEqual([302,401]);
  const success = callbacks.find(r => r.status === 302)!;
  expect(success.headers.location).toBe(process.env.CLIENT_ORIGIN + '/sso-callback');
  expect(success.headers['cache-control']).toBe('no-store');
  const cookie = start.cookie + '; ' + success.headers['set-cookie'][0].split(';')[0];
  const accepted = await prisma.samlAssertionReplay.findFirstOrThrow({ where: { providerId } });
  const second = await begin();
  expect((await callback(second.cookie,response(second.id,'valid',accepted.assertionId))).status).toBe(401);
  const count = await prisma.session.count({ where: { userId: user.user.id } });
  jest.spyOn(audit,'recordAuditEvent').mockRejectedValueOnce(new Error('injected rollback'));
  expect((await complete(cookie)).status).toBe(401);
  expect(await prisma.session.count({ where: { userId: user.user.id } })).toBe(count);
  const results = await Promise.all([complete(cookie),complete(cookie)]);
  expect(results.map(r => r.status).sort()).toEqual([200,401]);
  expect(await prisma.session.count({ where: { userId: user.user.id } })).toBe(count+1);
});
it('rejects signed SSO MFA challenge after organization membership revocation', async () => {
  const start = await begin();
  const res = await callback(start.cookie, response(start.id));
  expect(res.status).toBe(302);
  await prisma.mfaMethod.create({ data: { userId: user.user.id, type:'TOTP', verifiedAt:new Date(), secretEncrypted:'synthetic' } });
  await prisma.recoveryCode.create({ data: { userId:user.user.id, codeHash:await hashRecoveryCode('CP1C-SYNTHETIC-CODE') } });
  const challenge = await complete(start.cookie + '; ' + res.headers['set-cookie'][0].split(';')[0]);
  expect(challenge.body.mfaRequired).toBe(true);
  expect(challenge.body.accessToken).toBeUndefined();
  await prisma.organizationMember.updateMany({ where: { orgId }, data: { status:'SUSPENDED' } });
  const proof = await request(app).post('/recovery/verify').send({ mfaToken:challenge.body.mfaToken, recoveryCode:'CP1C-SYNTHETIC-CODE' });
  expect(proof.status).toBe(401);
  expect(proof.body.accessToken).toBeUndefined();
});

it('rejects a changed provider and expired receipts at completion', async () => {
  await prisma.organizationMember.updateMany({where:{orgId},data:{status:'ACTIVE'}});
  for (const change of ['provider','expiry']) {
    const start = await begin();
    const res = await callback(start.cookie,response(start.id));
    expect(res.status).toBe(302);
    const cookie = start.cookie + '; ' + res.headers['set-cookie'][0].split(';')[0];
    if (change === 'provider') await prisma.identityProvider.update({where:{id:providerId},data:{ssoUrl:issuer+'/new-login'}});
    else await prisma.ssoCompletion.updateMany({where:{providerId,consumedAt:null},data:{expiresAt:new Date(0)}});
    expect((await complete(cookie)).status).toBe(401);
  }
});
