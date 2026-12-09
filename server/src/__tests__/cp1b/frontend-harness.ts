import fs from 'fs';
import path from 'path';
import vm from 'vm';
import ts from 'typescript';
const source = fs.readFileSync(path.resolve(__dirname, '../../../../client/src/app/login/page.tsx'), 'utf8');
export const full = { accessToken: 'synthetic-access', encryptedVaultKey: { iv: 'synthetic-iv', ciphertext: 'synthetic-wrapped-key' } };
export const challenge = { mfaRequired: true, mfaToken: 'synthetic-challenge', methods: ['totp', 'passkey', 'recovery'] };
const event = { preventDefault() {} };
export function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
export function harness(pathname = "/login") {
  let stateIndex = 0, refIndex = 0, cleanup: (() => void) | undefined;
  const states: any[] = [], refs: any[] = [];
  const key = new Uint8Array(32).fill(7), vaultKey = new Uint8Array(32).fill(9);
  const setTokens = jest.fn(), clearTokens = jest.fn(), setSession = jest.fn(), clearSession = jest.fn(), push = jest.fn();
  const decrypt = jest.fn(async () => vaultKey);
  const responses: Record<string, () => Promise<any>> = {};
  const post = jest.fn(async (url: string, body?: any) => responses[url] ? responses[url]() : ({ ok: true, json: async () => full }));
  const webauthn = jest.fn(async () => ({ id: 'synthetic-credential' }));
  const jsx = (type: any, props: any) => ({ type, props });
  const module = { exports: {} as any };
  const mocks: any = {
    react: {
      useState: (initial: any) => { const i = stateIndex++; if (!(i in states)) states[i] = initial; return [states[i], (v: any) => { states[i] = v; }]; },
      useRef: (initial: any) => { const i = refIndex++; return refs[i] || (refs[i] = { current: initial }); },
      useEffect: (fn: () => (() => void)) => { if (!cleanup) cleanup = fn(); },
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    'next/navigation': { usePathname: () => pathname, useRouter: () => ({ push }) },
    '@simplewebauthn/browser': { startAuthentication: webauthn },
    '@/lib/crypto': { deriveMasterKey: async () => key, deriveAuthHash: async () => 'synthetic-auth-hash', decryptVaultKey: decrypt },
    '@/lib/api': { api: { post }, setTokens, clearTokens },
    '@/context/VaultContext': { useVault: () => ({ setSession, clearSession }) },
  };
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  vm.runInNewContext(code, { module, exports: module.exports, require: (id: string) => mocks[id] || {}, process: { env: {} }, fetch: async () => ({ ok: true, json: async () => ({ salt: 'synthetic' }) }), Uint8Array });
  function render() { stateIndex = 0; refIndex = 0; return module.exports.default(); }
  function find(predicate: (node: any) => boolean, node = render()): any {
    if (!node || typeof node !== 'object') return;
    if (predicate(node)) return node;
    for (const child of [node.props?.children].flat(Infinity)) { const found = find(predicate, child ?? null); if (found) return found; }
  }
  function change(id: string, value: string) { find(n => n.props?.id === id).props.onChange({ target: { value } }); }
  if (pathname === '/login') change('email', 'user@example.test'); change('password', 'synthetic-password');
  const response = (url: string, value: any, ok = true) => { responses[url] = async () => ({ ok, json: async () => value }); };
  return { key, vaultKey, setTokens, clearTokens, setSession, clearSession, push, decrypt, post, webauthn, responses, response, find, change,
    submit: () => find(n => n.type === 'form').props.onSubmit(event),
    cancel: () => find(n => n.props?.children === 'Cancel and return to sign in').props.onClick(),
    unmount: () => cleanup!(),
  };
}
