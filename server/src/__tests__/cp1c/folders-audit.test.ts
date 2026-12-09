import request from 'supertest';
import express from 'express';
import { app, prisma, account, cleanup } from '../cp1a/helpers';
import folders from '../../routes/folders';
import { errorHandler } from '../../middleware/errorHandler';
import * as audit from '../../lib/audit';
import { randomUUID } from 'crypto';

const folderApp = express().use('/folders', folders).use(errorHandler);
afterEach(() => jest.restoreAllMocks());
afterAll(cleanup);

it('protects malformed historical relations and permits owner-directed detach', async () => {
  const a = await account(), b = await account();
  const folder = await prisma.folder.create({ data: { userId: b.user.id, nameCiphertext: 'synthetic', nameIv: 'iv' } });
  const data = { type: 'LOGIN' as const, ciphertext: 'synthetic', iv: 'iv', folderId: folder.id };
  for (const folderId of [folder.id, randomUUID()]) {
    expect((await request(app).post('/api/vault/items').auth(a.token,{type:'bearer'}).send({ ...data, folderId })).status).toBe(404);
  }
  const item = await prisma.vaultItem.create({ data: { ...data, userId: a.user.id, walletId: a.wallet.id } });
  const update = (body: object) => request(app).put('/api/vault/items/' + item.id).auth(a.token,{type:'bearer'}).send(body);
  const del = () => request(folderApp).delete('/folders/' + folder.id).auth(b.token,{type:'bearer'});
  expect((await del()).status).toBe(409);
  expect((await update({ favorite: true })).status).toBe(409);
  expect(await prisma.vaultItemVersion.count({ where: { itemId: item.id } })).toBe(0);
  await prisma.vaultItem.update({ where: { id: item.id }, data: { deletedAt: new Date() } });
  expect((await request(app).post('/api/vault/items/' + item.id + '/restore').auth(a.token,{type:'bearer'})).status).toBe(409);
  await prisma.vaultItem.update({ where: { id: item.id }, data: { deletedAt: null } });
  expect((await update({ folderId: null })).status).toBe(200);
  expect((await del()).status).toBe(204);
});

it('rolls back item version and ciphertext when the success audit fails', async () => {
  const a = await account();
  const item = await prisma.vaultItem.create({ data: { userId: a.user.id, walletId: a.wallet.id, type: 'LOGIN', ciphertext: 'before', iv: 'iv' } });
  jest.spyOn(audit,'recordAuditEvent').mockRejectedValueOnce(new Error('synthetic audit failure'));
  expect((await request(app).put('/api/vault/items/'+item.id).auth(a.token,{type:'bearer'}).send({ ciphertext: 'after' })).status).toBe(500);
  expect((await prisma.vaultItem.findUniqueOrThrow({ where: { id: item.id } })).ciphertext).toBe('before');
  expect(await prisma.vaultItemVersion.count({ where: { itemId: item.id } })).toBe(0);
});

it('reconstructs nested JSONB and the persisted millisecond after transaction delay', async () => {
  const a = await account();
  const row = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_sleep(0.025)`;
    return audit.recordAuditEvent(a.user.id, 'CP1C', { z: 1, a: [{ y: 3, b: 2 }] }, tx);
  });
  expect(await audit.verifyAuditChain(a.user.id)).toEqual({ valid: true, brokenAt: null });
  await prisma.auditEvent.update({ where: { id: row.id }, data: { createdAt: new Date(row.createdAt.getTime() - 1) } });
  expect(await audit.verifyAuditChain(a.user.id)).toMatchObject({ valid: false, reason: 'unverifiable_content' });
});

it('allows legitimate global sequence gaps and rejects duplicate sequence, id and mixed owners', () => {
  const payload = {userId:'owner',eventType:'A',metadata:{},ts:1,prevHash:audit.GENESIS_HASH};
  const first = {...payload,id:'a',sequence:1,hash:audit.computeAuditEventHash(payload)};
  const next = {...payload,id:'b',sequence:8,prevHash:first.hash};
  const last = {...next,hash:audit.computeAuditEventHash(next)};
  expect(audit.verifyAuditChainEntries([first,last]).valid).toBe(true);
  for (const change of [{sequence:1},{id:'a'},{userId:'other'}]) {
    expect(audit.verifyAuditChainEntries([first,{...last,...change}]).valid).toBe(false);
  }
});

it('serializes owned folder association with deletion in either order', async () => {
  const a = await account();
  const data = { type:'LOGIN', ciphertext:'synthetic', iv:'iv' };
  for (const deletionFirst of [false,true]) {
    const folder = await prisma.folder.create({data:{userId:a.user.id,nameCiphertext:'fixture',nameIv:'iv'}});
    const create = () => request(app).post('/api/vault/items').auth(a.token,{type:'bearer'}).send({...data,folderId:folder.id});
    const del = () => request(folderApp).delete('/folders/'+folder.id).auth(a.token,{type:'bearer'});
    const transition = require('../../lib/auth-transition');
    const lock = transition.lockActiveAccount;
    let acquired!: () => void, resume!: () => void;
    const held = new Promise<void>(r => { acquired = r; });
    const release = new Promise<void>(r => { resume = r; });
    jest.spyOn(transition,'lockActiveAccount').mockImplementationOnce(async (...args: any[]) => {
      const result = await lock(...args); acquired(); await release; return result;
    });
    const first = (deletionFirst ? del() : create()).then(r=>r);
    await held;
    const second = (deletionFirst ? create() : del()).then(r=>r);
    resume();
    expect((await first).status).toBe(deletionFirst ? 204 : 201);
    expect((await second).status).toBe(deletionFirst ? 404 : 204);
    expect(await prisma.vaultItem.count({where:{folderId:folder.id}})).toBe(0);
    jest.restoreAllMocks();
  }
});

it('verifies only reproducible legacy preimages without changing the row', () => {
  const crypto = require('crypto');
  const legacy = {userId:'owner',eventType:'OLD',metadata:{z:1,a:2},prevHash:audit.GENESIS_HASH,ts:123};
  const hash = crypto.createHash('sha256').update(JSON.stringify(legacy)).digest('hex');
  const row = { ...legacy, hash, id:'legacy' };
  expect(audit.verifyAuditChainEntries([row]).valid).toBe(true);
  expect(audit.verifyAuditChainEntries([{...row,metadata:{a:2,z:1},ts:122}])).toMatchObject({ valid:false, brokenAt:'legacy' });
});
