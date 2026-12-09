import request from 'supertest';
import {app,prisma,account,cleanup} from './helpers';
import {signAccessToken} from '../../lib/jwt';
let a:Awaited<ReturnType<typeof account>>, b:Awaited<ReturnType<typeof account>>,item:any,org:any,share:any;
beforeAll(async()=>{a=await account();b=await account();
 item=await prisma.vaultItem.create({data:{userId:a.user.id,walletId:a.wallet.id,type:'LOGIN',ciphertext:'synthetic',iv:'iv'}});
 org=await prisma.organization.create({data:{name:'CP1A owned org',members:{create:{userId:a.user.id,role:'OWNER',status:'ACTIVE'}}}});
 share=await prisma.sharedCredential.create({data:{vaultItemId:item.id,creatorId:a.user.id,ciphertext:'shared-synthetic',iv:'iv',expiresAt:new Date(Date.now()+60000)}});
});
afterAll(async()=>{if(org)await prisma.organization.delete({where:{id:org.id}});await cleanup();});
it('TENANT wallet authorized/foreign read boundary',async()=>{
 expect((await request(app).get('/api/vault/items?walletId='+a.wallet.id).auth(a.token,{type:'bearer'})).status).toBe(200);
 expect((await request(app).get('/api/vault/items?walletId='+a.wallet.id).auth(b.token,{type:'bearer'})).status).toBe(403);
});
it('TENANT credential owner can update; other tenant denied',async()=>{
 expect((await request(app).put('/api/vault/items/'+item.id).auth(a.token,{type:'bearer'}).send({ciphertext:'updated'})).status).toBe(200);
 expect((await request(app).put('/api/vault/items/'+item.id).auth(b.token,{type:'bearer'}).send({ciphertext:'foreign'})).status).toBe(404);
 expect((await request(app).get('/api/vault/items').auth(b.token,{type:'bearer'})).body).toEqual([]);
});
it('TENANT share create/revoke is owner scoped; ciphertext read intentionally public',async()=>{
 expect((await request(app).post('/api/share').auth(b.token,{type:'bearer'}).send({vaultItemId:item.id,ciphertext:'x',iv:'x',expiresInMinutes:5})).status).toBe(404);
 expect((await request(app).delete('/api/share/'+share.id).auth(b.token,{type:'bearer'})).status).toBe(404);
 expect((await request(app).get('/api/share/'+share.id)).status).toBe(200);
 expect((await request(app).delete('/api/share/'+share.id).auth(a.token,{type:'bearer'})).status).toBe(200);
 expect((await request(app).get('/api/share/'+share.id)).status).toBe(410);
});
it('TENANT organization membership read/update scoped',async()=>{
 expect((await request(app).get('/api/orgs/'+org.id+'/members').auth(a.token,{type:'bearer'})).status).toBe(200);
 expect((await request(app).get('/api/orgs/'+org.id+'/members').auth(b.token,{type:'bearer'})).status).toBe(403);
 expect((await request(app).patch('/api/orgs/'+org.id).auth(b.token,{type:'bearer'}).send({name:'foreign'})).status).toBe(403);
});
it('TENANT admin requires global privilege',async()=>{
 expect((await request(app).get('/api/admin/users').auth(a.token,{type:'bearer'})).status).toBe(403);
 const token=signAccessToken({sub:a.user.id,sessionId:a.session.id,isSuperAdmin:true});
 expect((await request(app).get('/api/admin/users').auth(token,{type:'bearer'})).status).toBe(200);
});
it('TENANT audit read ignores foreign userId filter',async()=>{
 const r=await request(app).get('/api/audit?userId='+a.user.id).auth(b.token,{type:'bearer'});
 expect(r.status).toBe(200);expect(JSON.stringify(r.body)).not.toContain(a.user.id);
});
it('REGRESSION TENANT rejects foreign folder association',async()=>{
 const folder=await prisma.folder.create({data:{userId:b.user.id,nameCiphertext:'folder',nameIv:'iv'}});
 const r=await request(app).put('/api/vault/items/'+item.id).auth(a.token,{type:'bearer'}).send({folderId:folder.id});
 expect([400,403,404]).toContain(r.status);
});
