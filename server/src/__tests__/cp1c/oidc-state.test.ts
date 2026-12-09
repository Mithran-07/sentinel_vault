import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createHash } from 'crypto';
import { account, cleanup, prisma } from '../cp1a/helpers';
jest.mock('openid-client',()=>({authorizationCodeGrant:jest.fn()}));
jest.mock('../../lib/oidc',()=>({createOidcClient:async()=>({})}));
jest.mock('../../lib/kms',()=>({decryptOidcClientSecret:async()=> 'fixture'}));
import { authorizationCodeGrant } from 'openid-client';
import { ssoAuthRouter } from '../../routes/sso';

const app = express().use(cookieParser()).use('/sso',ssoAuthRouter);
let orgId: string;
afterAll(async () => {
  if (orgId) await prisma.organization.delete({where:{id:orgId}});
  await cleanup();
});
it('rejects unbound, wrong-browser, and unlinked subjects and atomically claims OIDC state', async () => {
  const a = await account();
  const org = await prisma.organization.create({data:{name:'fixture',members:{create:{userId:a.user.id}},
    identityProvider:{create:{type:'OIDC',issuer:'https://fixture.invalid',clientId:'client',clientSecretCiphertext:'synthetic'}}},include:{identityProvider:true}});
  orgId = org.id;
  const providerId = org.identityProvider!.id;
  const link = await prisma.ssoIdentity.create({data:{userId:a.user.id,providerId,verifiedIssuer:'https://fixture.invalid',verifiedProtocol:'OIDC',subject:'linked'}});
  const binding = createHash('sha256').update('test-browser').digest('hex');
  const state = (name:string, browserBindingHash:string|null) => prisma.ssoTransaction.create({data:{
    state:name, organizationId:orgId,providerId,browserBindingHash,nonce:'nonce',pkceVerifier:'fixture',expiresAt:new Date(Date.now()+60000)}});
  const callback = (name:string, cookie='test-browser') => request(app).get('/sso/oidc/callback').query({state:name,code:'fixture'}).set('Cookie','ssoBinding='+cookie);
  await state('legacy',null);
  expect((await callback('legacy')).status).toBe(401);
  await state('bound',binding);
  expect((await callback('bound','wrong')).status).toBe(401);
  expect(authorizationCodeGrant).not.toHaveBeenCalled();
  (authorizationCodeGrant as jest.Mock).mockResolvedValueOnce({claims:()=>({iss:'https://fixture.invalid',sub:'unknown',email:a.user.email})});
  expect((await callback('bound')).status).toBe(401);
  await state('race',binding);
  (authorizationCodeGrant as jest.Mock).mockResolvedValue({claims:()=>({iss:'https://fixture.invalid',sub:'linked'})});
  const res = await Promise.all([callback('race'),callback('race')]);
  expect(res.map(r=>r.status).sort()).toEqual([302,401]);
  expect(authorizationCodeGrant).toHaveBeenCalledTimes(2);
  expect(await prisma.ssoCompletion.count({where:{providerId}})).toBe(1);
  await prisma.ssoIdentity.update({where:{id:link.id},data:{verifiedProtocol:'SAML'}});
  await state('protocol-mismatch', binding);
  expect((await callback('protocol-mismatch')).status).toBe(401);
  await prisma.ssoIdentity.update({where:{id:link.id},data:{verifiedProtocol:'OIDC'}});
  const nextIssuer = 'https://fixture.invalid/other';
  await prisma.identityProvider.update({where:{id:providerId},data:{issuer:nextIssuer}});
  await state('issuer-replacement', binding);
  (authorizationCodeGrant as jest.Mock).mockResolvedValueOnce({claims:()=>({iss:nextIssuer,sub:'linked'})});
  expect((await callback('issuer-replacement')).status).toBe(401);
  expect(await prisma.ssoCompletion.count({where:{providerId}})).toBe(1);
  expect(await prisma.session.count({where:{userId:a.user.id}})).toBe(1); // original fixture session
});
