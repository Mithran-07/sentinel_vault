import 'express-async-errors';
import express from 'express';
import cookieParser from 'cookie-parser';
import argon2 from 'argon2';
import { createHash } from 'crypto';
import { prisma } from '../../lib/prisma';
import { signAccessToken } from '../../lib/jwt';
import auth from '../../routes/auth';
import mfa from '../../routes/mfa';
import recovery from '../../routes/recovery';
import sessions from '../../routes/sessions';
import vault from '../../routes/vault';
import wallets from '../../routes/wallets';
import orgs from '../../routes/orgs';
import audit from '../../routes/audit';
import admin from '../../routes/admin';
import { shareRouter } from '../../routes/share';
import { errorHandler } from '../../middleware/errorHandler';
export { prisma };
export const app=express();
app.use(express.json()); app.use(cookieParser());
for (const [path,route] of Object.entries({auth,'auth/mfa':mfa,'auth/recovery':recovery,'auth/sessions':sessions,vault,wallets,orgs,audit,admin,share:shareRouter})) app.use('/api/'+path,route);
app.use(errorHandler);
export const authValue='CP1A_SYNTHETIC_AUTH_VALUE_ONLY_000000';
let sequence=0;
export const owned:string[]=[];
export async function account() {
 const id='cp1a-'+(++sequence);
 const user=await prisma.user.create({data:{id,email:id+'@example.test',authHash:await argon2.hash(authValue,{type:argon2.argon2id}),kdfSalt:'0123456789abcdef0123456789abcdef',encryptedVaultKeyCiphertext:'synthetic-ciphertext',encryptedVaultKeyIv:'synthetic-iv',wallets:{create:{name:'Personal',isDefault:true}}},include:{wallets:true}});
 owned.push(id);
 const session=await prisma.session.create({data:{userId:id,lastTokenHash:'fixture',expiresAt:new Date(Date.now()+86400000)}});
 return {user,session,token:signAccessToken({sub:id,sessionId:session.id,email:user.email}),wallet:user.wallets[0]};
}
export const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export async function cleanup(){
 await prisma.auditEvent.deleteMany({where:{userId:{in:owned}}});
 await prisma.user.deleteMany({where:{id:{in:owned}}});
 await prisma.$disconnect();
}
// Preserve actual PostgreSQL reads/writes; only force both requests past the
// precondition read before either consumes the record. Timeout prevents deadlock.
export function barrierRead(delegate:any,method:string) {
 const actual=delegate[method].bind(delegate); let arrived=0;let release:()=>void;
 const barrier=new Promise<void>(r=>{release=r;});
 const timeout=setTimeout(()=>release(),5000);
 const spy=jest.spyOn(delegate,method).mockImplementation(async (...args:any[])=>{
  const result=await actual(...args); if(++arrived===2){clearTimeout(timeout);release();} await barrier;return result;
 });
 return ()=>{clearTimeout(timeout);release();spy.mockRestore();};
}
