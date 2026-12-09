import { harness, full, challenge } from '../cp1b/frontend-harness';

const account = { email: 'sso@example.test', kdf: { salt: 'fixture', memoryKb: 65536, iterations: 3, parallelism: 4 } };
it('unlocks a completed SSO session with local decryption', async () => {
  const h = harness('/sso-callback');
  h.response('/auth/sso/complete', { ...account, ...full });
  await h.submit();
  expect(h.post.mock.calls.map(c => c[0])).toEqual(['/auth/sso/complete']);
  expect(h.decrypt).toHaveBeenCalledWith(full.encryptedVaultKey, h.key);
  expect(h.setSession).toHaveBeenCalledWith(h.vaultKey, account.email);
});
it('keeps SSO locked through the MFA challenge and rejects failed local decryption', async () => {
  const h = harness('/sso-callback');
  h.response('/auth/sso/complete', { ...account, ...challenge });
  await h.submit();
  expect(h.decrypt).not.toHaveBeenCalled();
  expect(h.setTokens).not.toHaveBeenCalled();
  h.decrypt.mockRejectedValueOnce(new Error('incorrect local unlock key'));
  await h.submit();
  expect(h.key.every(byte => byte === 0)).toBe(true);
  expect(h.setSession).not.toHaveBeenCalled();
  expect(h.post).toHaveBeenCalledWith('/auth/logout');
});
