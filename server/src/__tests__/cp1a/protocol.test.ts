import request from 'supertest';
import jwt from 'jsonwebtoken';
import { generateSync } from 'otplib';
import { app,prisma,account,cleanup,authValue,hash,barrierRead } from './helpers';
import { signMfaChallengeToken,signRefreshToken } from '../../lib/jwt';
import { secretProtection } from '../../lib/mfa';
import { hashRecoveryCode } from '../../lib/recovery';
import { totpRateLimiter } from '../../routes/mfa';
const cookie=(r:any)=>r.headers['set-cookie'][0].split(';')[0];
const refresh=(c:string)=>request(app).post('/api/auth/refresh').set('Cookie',c).set('X-Requested-With','XMLHttpRequest').send({});
afterAll(cleanup);
beforeEach(()=>{for(const ip of ['127.0.0.1','::ffff:127.0.0.1','::1'])totpRateLimiter.resetKey(ip);});
it('AUTH normal login, refresh, logout and revoked access',async()=>{
 const a=await account();const login=await request(app).post('/api/auth/login').send({email:a.user.email,authHash:authValue});
 expect(login.status).toBe(200);expect(login.body.encryptedVaultKey).toBeDefined();expect(login.body.refreshToken).toBeUndefined();
 const rotated=await refresh(cookie(login));expect(rotated.status).toBe(200);
 expect((await request(app).post('/api/auth/logout').set('Cookie',cookie(rotated)).send({})).status).toBe(204);
 expect((await request(app).get('/api/vault/items').auth(rotated.body.accessToken,{type:'bearer'})).status).toBe(401);
});
it('AUTH invalid credentials and invalid refresh rejected',async()=>{
 const a=await account();expect((await request(app).post('/api/auth/login').send({email:a.user.email,authHash:'wrong_synthetic_auth_value_0000'})).status).toBe(401);
 expect((await refresh('refreshToken=invalid')).status).toBe(401);
});
it('AUTH expired signed refresh and expired database record rejected',async()=>{
 const a=await account();const expired=jwt.sign({sub:a.user.id,sessionId:a.session.id,family:a.session.tokenFamily},process.env.JWT_REFRESH_SECRET!,{expiresIn:-1});
 expect((await refresh('refreshToken='+expired)).status).toBe(401);
 const token=signRefreshToken(a.user.id,a.session.id,a.session.tokenFamily);
 await prisma.refreshToken.create({data:{userId:a.user.id,sessionId:a.session.id,tokenHash:hash(token),expiresAt:new Date(0)}});
 expect((await refresh('refreshToken='+token)).status).toBe(401);
});
it('AUTH session revocation endpoint invalidates access',async()=>{
 const a=await account();expect((await request(app).delete('/api/auth/sessions/'+a.session.id).auth(a.token,{type:'bearer'})).status).toBe(204);
 expect((await request(app).get('/api/vault/items').auth(a.token,{type:'bearer'})).status).toBe(401);
});
it('MFA login returns challenge; valid TOTP establishes session; replay fails',async()=>{
 const a=await account();const secret='JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
 await prisma.mfaMethod.create({data:{userId:a.user.id,type:'TOTP',verifiedAt:new Date(),secretEncrypted:JSON.stringify(await secretProtection.encryptSecret(secret))}});
 const login=await request(app).post('/api/auth/login').send({email:a.user.email,authHash:authValue});
 expect(login.body.mfaRequired).toBe(true);expect(login.body.accessToken).toBeUndefined();
 const payload={mfaToken:login.body.mfaToken,code:generateSync({secret})};
 const complete=await request(app).post('/api/auth/mfa/totp/authenticate').send(payload);
 expect(complete.status).toBe(200);expect(complete.body.accessToken).toBeDefined();
 expect((await request(app).post('/api/auth/mfa/totp/authenticate').send(payload)).status).toBe(401);
});
it('MFA invalid and expired challenge rejected',async()=>{
 const a=await account();const token=jwt.sign({sub:a.user.id,purpose:'mfa_challenge',jti:'expired'},process.env.JWT_ACCESS_SECRET!,{expiresIn:-1});
 for(const mfaToken of ['invalid',token]) expect((await request(app).post('/api/auth/mfa/totp/authenticate').send({mfaToken,code:'000000'})).status).toBe(401);
});
it('MFA wrong TOTP fails and consumes challenge',async()=>{
 const a=await account();const secret='JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';await prisma.mfaMethod.create({data:{userId:a.user.id,type:'TOTP',verifiedAt:new Date(),secretEncrypted:JSON.stringify(await secretProtection.encryptSecret(secret))}});
 const mfaToken=signMfaChallengeToken(a.user.id);const code=generateSync({secret});const bad=code==='000000'?'111111':'000000';
 expect((await request(app).post('/api/auth/mfa/totp/authenticate').send({mfaToken,code:bad})).status).toBe(401);
 expect((await request(app).post('/api/auth/mfa/totp/authenticate').send({mfaToken,code})).status).toBe(401);
});
it('RECOVERY sequential single use and no plaintext audit metadata',async()=>{
 const a=await account();const code='CP1A-SYNTHETIC-RECOVERY';await prisma.recoveryCode.create({data:{userId:a.user.id,codeHash:await hashRecoveryCode(code)}});
 const payload={mfaToken:signMfaChallengeToken(a.user.id),recoveryCode:code};
 expect((await request(app).post('/api/auth/recovery/verify').send(payload)).status).toBe(200);
 expect((await request(app).post('/api/auth/recovery/verify').send(payload)).status).toBe(401);
 expect(JSON.stringify(await prisma.auditEvent.findMany({where:{userId:a.user.id}}))).not.toContain(code);
});
it.each([1,2,3])('REGRESSION refresh exactly one winner under controlled interleaving %i',async()=>{
 const a=await account();const token=signRefreshToken(a.user.id,a.session.id,a.session.tokenFamily);
 await prisma.refreshToken.create({data:{userId:a.user.id,sessionId:a.session.id,tokenHash:hash(token),expiresAt:new Date(Date.now()+86400000)}});
 const restore=barrierRead(prisma.refreshToken,'findUnique');let responses:any[];
 try{responses=await Promise.all([refresh('refreshToken='+token),refresh('refreshToken='+token)]);}finally{restore();}
 const children=await prisma.refreshToken.count({where:{sessionId:a.session.id,usedAt:null,revoked:false}});
 expect({statuses:responses!.map(r=>r.status).sort(),children}).toEqual({statuses:[200,401],children:1});
});
it.each([1,2,3])('REGRESSION recovery exactly one winner under controlled interleaving %i',async()=>{
 const a=await account();const code='CP1A-CONCURRENT-CODE';await prisma.recoveryCode.create({data:{userId:a.user.id,codeHash:await hashRecoveryCode(code)}});
 const payload={mfaToken:signMfaChallengeToken(a.user.id),recoveryCode:code};const restore=barrierRead(prisma.recoveryCode,'findMany');let responses:any[];
 try{responses=await Promise.all([request(app).post('/api/auth/recovery/verify').send(payload),request(app).post('/api/auth/recovery/verify').send(payload)]);}finally{restore();}
 console.info('CP1A recovery outcome', {statuses:responses!.map(r=>r.status), createdSessions:await prisma.session.count({where:{userId:a.user.id,id:{not:a.session.id}}}), activeSessions:await prisma.session.count({where:{userId:a.user.id,revokedAt:null}}), usedCodes:await prisma.recoveryCode.count({where:{userId:a.user.id,usedAt:{not:null}}})});
 expect(responses!.map(r=>r.status).sort()).toEqual([200,401]);
});
