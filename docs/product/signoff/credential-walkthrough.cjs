const fs = require('node:fs');
const assert = require('node:assert/strict');
const directory = process.argv[3];
const { generateSync } = require(require('node:path').resolve('server/node_modules/otplib'));
const site = 'http://127.0.0.1:3196';
const report = (name, data={}) => console.log(JSON.stringify({name,...data}));
(async () => {
  const tabs = await (await fetch('http://127.0.0.1:'+process.argv[2]+'/json/list')).json();
  const ws = new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
  let id=0;
  const rpc=(method,params={},sessionId)=>new Promise((resolve,reject)=>{
    const rid=++id;
    const fn=e=>{const msg=JSON.parse(e.data);if(msg.id!==rid)return;ws.removeEventListener('message',fn);msg.error?reject(new Error(msg.error.message)):resolve(msg.result);};
    ws.addEventListener('message',fn);ws.send(JSON.stringify({id:rid,method,params,sessionId}));
  });
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const evalJs=async expression=>{
    const response=await rpc('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(response.exceptionDetails)throw Error(response.exceptionDetails.exception?.description||response.exceptionDetails.text);
    return response.result.value;
  };
  const wait=async (expression,message)=>{
    for(let i=0;i<100;i++){if(await evalJs(expression))return;await sleep(100);}
    const summary=await evalJs('({path:location.pathname, headings:[...document.querySelectorAll("h1,h2,h3")].map(x=>x.innerText).slice(0,12), error:document.querySelector("[role=alert]")?.textContent})');throw Error(message+': '+JSON.stringify(summary));
  };
  const go=async path=>{
    await rpc('Page.navigate',{url:site+path});
    await wait('location.pathname === '+JSON.stringify(path)+' && document.readyState === "complete"','navigate '+path);
    await sleep(300);
  };
  const internal=async path=>{
    const clicked=await evalJs('(()=>{const a=[...document.querySelectorAll("a")].find(x=>x.getAttribute("href")==='+JSON.stringify(path)+'&&x.getClientRects().length);a?.click();return Boolean(a)})()');
    if(!clicked)throw Error('No navigation link '+path);
    await wait('location.pathname === '+JSON.stringify(path)+' && !!document.querySelector("aside")','workspace navigation');
  };
  const click=(label,within='document')=>evalJs(`(()=>{const el=[...${within}.querySelectorAll('button')].find(x=>x.getClientRects().length && (x.textContent.trim()===${JSON.stringify(label)}||x.getAttribute('aria-label')===${JSON.stringify(label)}));if(!el)throw Error('Missing button');el.click()})()`);
  const cssClick=selector=>evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const fill=(selector,value)=>evalJs(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw Error('No field');const proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  const screenshot=async name=>{const r=await rpc('Page.captureScreenshot',{format:'png'});fs.writeFileSync(directory+'/'+name+'.png',Buffer.from(r.data,'base64'));};
  const resize=async width=>{await rpc('Emulation.setDeviceMetricsOverride',{width,height:width<600?844:960,deviceScaleFactor:1,mobile:width<600});await sleep(120);};
  try {
    await rpc('Page.enable');await rpc('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'light'}]});
    await resize(1440);
    await go('/enterprise/login');await screenshot('enterprise-sign-in-chalk');
    await go('/register');
    const email='sv-ui-'+Date.now()+'@example.test';
    const password='Synthetic-Demo-Only-4593!';
    await fill('#email',email);await fill('#password',password);await fill('#confirm_password',password);
    await cssClick('form button[type=submit]');
    await wait('location.pathname === "/vault" && !!document.querySelector("aside")','registration');
    const dismiss=()=>evalJs(`[...document.querySelectorAll('button')].find(x=>/skip introduction|skip tour|skip/i.test(x.textContent))?.click()`);
    await dismiss(); report('registration');
    const fonts=await evalJs(`(async()=>{await Promise.all(['Space Grotesk','Inter','JetBrains Mono'].map(n=>document.fonts.load('500 16px "'+n+'"')));return [...new Set([...document.fonts].filter(f=>f.status==='loaded').map(f=>f.family))];})()`);
    report('fonts',{loaded:fonts});
    const recipes = [
      ['Login', [['input[placeholder="name@example.com"]','dummy@example.test'],['input[placeholder="••••••••••••••••"]','Only-a-fixture-123!'],['input[placeholder="https://example.com"]','https://example.test'],['input[placeholder^="Base32"]','SYNTHETIC'],['textarea','dummy login note']]],
      ['Secure Note', [['textarea','dummy confidential note']]],
      ['Payment Card', [['input[placeholder="Jane Doe"]','Dummy Cardholder'],['input[placeholder^="4532"]','0000000000000000'],['input[placeholder="08/28"]','12/99'],['input[placeholder="•••"]','000'],['textarea','dummy card note']]],
      ['Identity', [['input[placeholder="Jane"]','Dummy'],['input[placeholder="Doe"]','Identity'],['input[placeholder="jane@example.com"]','identity@example.test'],['input[type="tel"]','+1 555 0100'],['textarea[placeholder^="Street"]','Fixture Street']]],
      ['SSH Key', [['textarea[placeholder^="-----BEGIN"]','NOT AN SSH KEY - SYNTHETIC FIXTURE'],['textarea[placeholder^="ssh-ed25519"]','NOT A PUBLIC KEY - SYNTHETIC FIXTURE'],['input[type=password]','not-a-real-passphrase']]],
      ['API Credential', [['input[placeholder="sk_live_..."]','dummy-api-key'],['input[placeholder^="Secret token"]','dummy-api-secret'],['input[placeholder^="https://api.service"]','https://api.example.test']]],
    ];
    const dialog = '[role=dialog]';
    const tested = [];
    const hasButton = label => `Array.from(document.querySelectorAll("button")).some(b=>b.getClientRects().length && b.textContent.trim()===${JSON.stringify(label)})`;
    const openEdit = async (name) => {
      await wait(hasButton(name),'credential returned from vault');
      await click(name);
      await click('Edit', `document.querySelector('[aria-label="Credential details"]')`);
      await wait('Boolean(document.querySelector("[role=dialog] form"))','edit form');
    };
    const verifyFields = async fields => {
      for (const [selector,expected] of fields) {
        const actual = await evalJs(`document.querySelector(${JSON.stringify(dialog+' '+selector)})?.value`);
        if(actual!==expected)throw Error('Field round-trip mismatch at '+selector+'; present='+String(actual!==undefined));
      }
    };
    for(const [type,fields] of recipes){
      const name='RC fixture '+type;
      await click('New Credential');
      await click(type, `document.querySelector('${dialog}')`);
      await fill(dialog+' input[placeholder^="e.g."]',name);
      for(const [selector,value] of fields)await fill(dialog+' '+selector,value);
      await click('Save Credential',`document.querySelector('${dialog}')`);
      await wait('!document.querySelector("[role=dialog]")','save '+type);
      await openEdit(name);
      await verifyFields(fields);
      const revised=name+' edited';
      await fill(dialog+' input[placeholder^="e.g."]',revised);
      await click('Save Changes',`document.querySelector('${dialog}')`);
      await wait('!document.querySelector("[role=dialog]")','save edits '+type);
      await wait(hasButton(revised),'updated row '+type);
      tested.push([type,revised,fields]);
      report('created, decrypted, edited',{type,fields:fields.length});
    }
    await click('Lock & Sign Out');
    await wait('location.pathname === "/login"','logout');
    await fill('#email',email);await fill('#password',password);await cssClick('form button[type=submit]');
    await wait('location.pathname === "/vault" && !!document.querySelector("aside")','login unlock');
    for (const [type,name,fields] of tested) {
      await openEdit(name);await verifyFields(fields);await click('Cancel',`document.querySelector('${dialog}')`);
      report('verified after fresh unlock',{type,fields:fields.length});
    }
    await sleep(4200);
    await screenshot('vault-all-types-chalk');
    await internal('/settings/security');
    await click('Two-Factor (TOTP)');await wait(hasButton('Enable MFA'),'MFA setup available');
    await resize(390);
    await click('Enable MFA');
    await wait(`Boolean(document.querySelector('img[alt="TOTP QR Code"]'))`,'TOTP QR');
    const setupKey=await evalJs(`[...document.querySelectorAll('code')].find(x=>x.parentElement.textContent.includes('Manual Setup Key'))?.textContent.trim()`);
    assert(Boolean(setupKey),'setup secret available');
    await fill('input[placeholder="123456"]',generateSync({secret:setupKey}));
    await click('Verify & Enable');
    await wait(hasButton('Disable MFA'),'MFA verified');
    report('TOTP enrolled with synthetic authenticator');
    await click('Recovery codes');await wait(hasButton('Generate Recovery Codes'),'recovery code generation available');
    await click('Generate Recovery Codes');
    await wait('Boolean(document.querySelector("input[type=checkbox]"))','recovery acknowledgement');
    const codesCount=await evalJs(`[...document.querySelectorAll(".select-all")].filter(x=>x.closest(".interaction-sheet")).length`);
    assert.equal(codesCount,10);
    await cssClick('input[type=checkbox]');
    await click("I'm Done — Close Window");
    await wait('document.body.innerText.includes("10 single-use recovery code(s)")','recovery status');
    report('recovery management',{generated:codesCount, acknowledgement:true, storedStatus:true});
  } finally {ws.close();}
})().catch(error=>{console.error(error.message);process.exitCode=1;});
