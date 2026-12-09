import fs from 'fs';import path from 'path';import vm from 'vm';import ts from 'typescript';
// Execute the actual compiled component and its submit handler with mocked hooks,
// crypto and transport. This is a component contract test, not a browser E2E test.
const source=fs.readFileSync(path.resolve(__dirname,'../../../../client/src/app/login/page.tsx'),'utf8');
async function submit(response:any){
 let stateIndex=0;const setTokens=jest.fn(),decrypt=jest.fn(async(blob:any)=>{if(!blob)throw new Error('missing wrapped key');return new Uint8Array(32);}),push=jest.fn();
 const jsx=(type:any,props:any)=>({type,props});
 const module={exports:{} as any};
 const mocks:any={react:{useRef:(v:any)=>({current:v}),useEffect:()=>{},useState:()=>[['user@example.test','synthetic-password'][stateIndex++],jest.fn()]},'react/jsx-runtime':{jsx,jsxs:jsx},'next/navigation':{usePathname:()=>'/login',useRouter:()=>({push})},'@/lib/crypto':{deriveMasterKey:async()=>new Uint8Array(32),deriveAuthHash:async()=> 'synthetic-auth',decryptVaultKey:decrypt},'@/lib/api':{api:{post:async()=>({ok:true,json:async()=>response})},setTokens,clearTokens:jest.fn()},'@/context/VaultContext':{useVault:()=>({setSession:jest.fn(),clearSession:jest.fn()})}};
 const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 vm.runInNewContext(code,{module,exports:module.exports,require:(id:string)=>mocks[id]||{},process:{env:{}},fetch:async()=>({ok:true,json:async()=>({salt:'s',memoryKb:65536,iterations:3,parallelism:4})}),Uint8Array});
 const tree=module.exports.default();function find(n:any):any{if(!n)return;if(n.type==='form')return n;for(const c of [n.props?.children].flat(Infinity)){const f=find(c);if(f)return f;}}
 await find(tree).props.onSubmit({preventDefault(){}});return {setTokens,decrypt,push};
}
it('FRONTEND normal login consumes wrapped key and navigates',async()=>{const r=await submit({accessToken:'synthetic',encryptedVaultKey:{iv:'iv',ciphertext:'cipher'}});expect(r.push).toHaveBeenCalledWith('/vault');});
it('REGRESSION FRONTEND MFA challenge must not be treated as full login',async()=>{const r=await submit({mfaRequired:true,mfaToken:'synthetic-challenge'});expect(r.setTokens).not.toHaveBeenCalled();expect(r.decrypt).not.toHaveBeenCalled();});
