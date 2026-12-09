import fs from 'fs';
import path from 'path';
import vm from 'vm';
import ts from 'typescript';
import { harness, full, challenge, deferred } from './frontend-harness';

it('non-MFA login decrypts before installing authorization and navigates once', async () => {
  const h = harness(); await h.submit();
  expect(h.decrypt).toHaveBeenCalledWith(full.encryptedVaultKey, h.key);
  expect(h.setTokens).toHaveBeenCalledWith(full.accessToken); expect(h.setSession).toHaveBeenCalledWith(h.vaultKey, 'user@example.test');
  expect(h.decrypt.mock.invocationCallOrder[0]).toBeLessThan(h.setTokens.mock.invocationCallOrder[0]);
  expect(h.push).toHaveBeenCalledTimes(1); expect(h.push).toHaveBeenCalledWith('/vault'); expect(h.key.every(v => v === 0)).toBe(true);
});
it('MFA challenge leaves vault locked, clears password, and retains only an in-memory key', async () => {
  const h = harness(); h.response('/auth/login', challenge); await h.submit();
  expect(h.setTokens).not.toHaveBeenCalled(); expect(h.decrypt).not.toHaveBeenCalled(); expect(h.setSession).not.toHaveBeenCalled(); expect(h.push).not.toHaveBeenCalled();
  expect(h.key.some(v => v !== 0)).toBe(true); expect(h.find(n => n.props?.id === 'password')).toBeUndefined();
  expect(h.post).toHaveBeenCalledWith('/auth/login', { email: 'user@example.test', authHash: 'synthetic-auth-hash' });
  expect(JSON.stringify(h.post.mock.calls)).not.toContain('synthetic-password');
});
it.each(['totp', 'recovery', 'passkey'])('valid %s completion unlocks and navigates', async factor => {
  const h = harness(); h.response('/auth/login', challenge); h.response('/auth/passkeys/authenticate/begin', { options: {}, challengeId: 'webauthn-challenge' });
  await h.submit(); h.change('factor', factor); if (factor !== 'passkey') h.change('mfa-code', '123456');
  await h.submit(); expect(h.setTokens).toHaveBeenCalledTimes(1); expect(h.setSession).toHaveBeenCalledTimes(1); expect(h.push).toHaveBeenCalledWith('/vault');
  const endpoint = factor === 'totp' ? '/auth/mfa/totp/authenticate' : factor === 'recovery' ? '/auth/recovery/verify' : '/auth/passkeys/authenticate/complete';
  expect(h.post).toHaveBeenCalledWith(endpoint, expect.objectContaining({ mfaToken: challenge.mfaToken }));
  expect(h.key.every(v => v === 0)).toBe(true);
});
it.each(['Invalid challenge', 'Expired challenge', 'Security verification unavailable'])('%s resets MFA and never unlocks', async error => {
  const h = harness(); h.response('/auth/login', challenge); await h.submit(); h.change('mfa-code', '123456');
  h.response('/auth/mfa/totp/authenticate', { error }, false); await h.submit();
  expect(h.setTokens).not.toHaveBeenCalled(); expect(h.decrypt).not.toHaveBeenCalled(); expect(h.push).not.toHaveBeenCalled();
  expect(h.find(n => n.props?.id === 'password').props.value).toBe(''); expect(h.key.every(v => v === 0)).toBe(true);
});
it('duplicate MFA submissions produce only one network transition', async () => {
  const h = harness(); h.response('/auth/login', challenge); await h.submit(); h.change('mfa-code', '123456');
  const gate = deferred<any>(); h.responses['/auth/mfa/totp/authenticate'] = () => gate.promise;
  const first = h.submit(); await h.submit();
  expect(h.post.mock.calls.filter(c => c[0] === '/auth/mfa/totp/authenticate')).toHaveLength(1);
  gate.resolve({ ok: true, json: async () => full }); await first; expect(h.push).toHaveBeenCalledTimes(1);
});
it('cancel clears pending key, authentication and password state', async () => {
  const h = harness(); h.response('/auth/login', challenge); await h.submit(); h.cancel();
  expect(h.key.every(v => v === 0)).toBe(true); expect(h.find(n => n.props?.id === 'password').props.value).toBe('');
  expect(h.clearTokens).toHaveBeenCalled(); expect(h.clearSession).toHaveBeenCalled(); expect(h.push).not.toHaveBeenCalled();
});
it.each(['cancel', 'unmount'])('%s during verification discards late success and logs out its issued cookie', async action => {
  const h = harness(); h.response('/auth/login', challenge); await h.submit(); h.change('mfa-code', '123456');
  const gate = deferred<any>(); h.responses['/auth/mfa/totp/authenticate'] = () => gate.promise;
  const pending = h.submit(); if (action === 'cancel') h.cancel(); else h.unmount(); gate.resolve({ ok: true, json: async () => full }); await pending;
  expect(h.key.every(v => v === 0)).toBe(true); expect(h.decrypt).not.toHaveBeenCalled(); expect(h.push).not.toHaveBeenCalled(); expect(h.setTokens).not.toHaveBeenCalled();
  expect(h.post).toHaveBeenCalledWith('/auth/logout');
});
it('local decryption failure never installs authorization and revokes the issued cookie', async () => {
  const h = harness(); h.decrypt.mockRejectedValueOnce(new Error('Local unlock failed')); await h.submit();
  expect(h.setTokens).not.toHaveBeenCalled(); expect(h.setSession).not.toHaveBeenCalled(); expect(h.push).not.toHaveBeenCalled();
  expect(h.post).toHaveBeenCalledWith('/auth/logout'); expect(h.key.every(v => v === 0)).toBe(true);
});
it.each([{}, { mfaRequired: true }, { accessToken: 'x' }, { ...full, mfaRequired: true, mfaToken: 'ambiguous' }])('malformed or ambiguous response fails closed: %j', async data => {
  const h = harness(); h.response('/auth/login', data); await h.submit();
  expect(h.setTokens).not.toHaveBeenCalled(); expect(h.decrypt).not.toHaveBeenCalled(); expect(h.push).not.toHaveBeenCalled(); expect(h.key.every(v => v === 0)).toBe(true);
});
it('primary credential failure clears authentication and pending secrets', async () => {
  const h = harness(); h.response('/auth/login', { error: 'Invalid credentials' }, false); await h.submit();
  expect(h.clearTokens).toHaveBeenCalled(); expect(h.clearSession).toHaveBeenCalled(); expect(h.key.every(v => v === 0)).toBe(true); expect(h.setTokens).not.toHaveBeenCalled();
});
it('unmount while waiting for MFA clears the in-memory key', async () => {
  const h = harness(); h.response('/auth/login', challenge); await h.submit(); h.unmount(); expect(h.key.every(v => v === 0)).toBe(true);
});
it('API transport does not refresh or automatically retry one-time authentication failures', async () => {
  const text = fs.readFileSync(path.resolve(__dirname, '../../../../client/src/lib/api.ts'), 'utf8');
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} as any }; const fetch = jest.fn(async (_url: string, _options: any) => ({ ok: false, status: 401 }));
  const storage = { getItem: () => null, setItem: jest.fn(), removeItem: jest.fn() };
  vm.runInNewContext(code, { module, exports: module.exports, process: { env: {} }, window: {}, sessionStorage: storage, localStorage: storage, fetch });
  for (const path of ['/auth/login', '/auth/mfa/totp/authenticate', '/auth/recovery/verify', '/auth/passkeys/authenticate/complete', '/auth/logout']) {
    fetch.mockClear(); await module.exports.api.post(path, {}); expect(fetch).toHaveBeenCalledTimes(1); expect(fetch.mock.calls[0][0]).toBe('http://localhost:4000/api' + path);
  }
});
