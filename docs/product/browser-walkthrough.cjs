const fs = require('node:fs');
const assert = require('node:assert/strict');
const directory = process.argv[3];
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
    await click('New Credential');
    for(const [name, selector] of [
      ['Secure Note','textarea[placeholder^="Type sensitive"]'],
      ['Payment Card','input[placeholder="Jane Doe"]'],
      ['Identity','input[placeholder="Jane"]'],
      ['SSH Key','textarea[placeholder^="-----BEGIN"]'],
      ['API Credential','input[placeholder="sk_live_..."]'],
      ['Login','input[placeholder="name@example.com"]'],
    ]){
      await click(name);
      await wait('Boolean(document.querySelector('+JSON.stringify(selector)+'))','credential type '+name);
      report('credential form',{nameOfType:name});
    }
    await wait('!!document.querySelector("input[placeholder*=GitHub]")','credential editor');
    await fill('input[placeholder*=GitHub]','Synthetic demo login');
    await fill('input[placeholder="name@example.com"]','fixture@example.test');
    await fill('input[placeholder="••••••••••••••••"]','Sample-only-12345!');
    await click('Save Credential');
    await wait('document.body.innerText.includes("Synthetic demo login") && !document.querySelector("[role=dialog]")','credential create');
    await click('Synthetic demo login');
    await wait(`!!document.querySelector('[aria-label="Credential details"]')`,'inspector');
    await screenshot('vault-desktop-chalk');await resize(390);await screenshot('credential-mobile-chalk');await resize(1440);report('credential create and inspector');
    await click('Edit',`document.querySelector('[aria-label="Credential details"]')`);
    await fill('input[placeholder*=GitHub]','Synthetic demo edited');
    await click('Save Changes');await wait('document.body.innerText.includes("Synthetic demo edited") && !document.querySelector("[role=dialog]")','credential update');
    await fill('input[aria-label="Search credentials"]','edited');
    await wait('document.body.innerText.includes("Synthetic demo edited")','search');
    report('credential edit and search');
    await click('Share Link','document.querySelector(\'[aria-label="Credential details"]\')');
    await click('Generate Secure Link');
    await wait('document.body.innerText.includes("Your share link is ready.")','share result');
    report('share link generated');
    const share=await evalJs('[...document.querySelectorAll("code")].find(i=>i.textContent.includes("/share/"))?.textContent.trim()');
    if(share) {
      const target=new URL(share);
      assert.equal(target.origin,site);
      const recipient=await rpc('Target.createTarget',{url:target.href});
      const {sessionId}=await rpc('Target.attachToTarget',{targetId:recipient.targetId,flatten:true});
      try{
        let ready=false;
        for(let i=0;i<50;i++){
          const r=await rpc('Runtime.evaluate',{expression:'document.body?.textContent.includes("Shared credential.") && document.body?.textContent.includes("Synthetic demo edited")',returnByValue:true},sessionId);
          if(r.result.value){ready=true;break;}
          await sleep(100);
        }
        assert(ready,'Recipient did not decrypt fixture');
        const {data}=await rpc('Page.captureScreenshot',{format:'png'},sessionId);
        fs.writeFileSync(directory+'/share-recipient-chalk.png',Buffer.from(data,'base64'));
        report('recipient decrypted synthetic share');
      }finally{await rpc('Target.closeTarget',{targetId:recipient.targetId});}
    }
    await click('Revoke Access');
    await wait('document.body.innerText.includes("Link revoked.")','share revoke');
    await click('Done');
    report('share revoked');
    await click('Trash','document.querySelector(\'[aria-label="Credential details"]\')');
    await click('Move to Trash');await wait('!document.querySelector("[role=dialog]")','trash commit');
    await internal('/trash');
    await wait('document.body.innerText.includes("Synthetic demo edited")','trash item');
    await click('Restore');
    await wait('!document.body.innerText.includes("Synthetic demo edited")','restore item');
    report('credential create/edit/search/share/trash/restore');
    await click('Manage wallets');await click('Add Wallet');
    await fill('input[placeholder="e.g. Work"]','Synthetic secondary');
    await click('Create Wallet');
    await wait('document.body.innerText.includes("Synthetic secondary")','wallet create');
    await click('Edit Current Wallet');
    await wait('!!document.querySelector("[role=dialog] input")','wallet edit');
    await fill('[role=dialog] input','Synthetic renamed wallet');
    await click('Save');
    await wait('document.body.innerText.includes("Synthetic renamed wallet")','wallet rename');
    await click('Edit Current Wallet');
    await click('Delete Wallet');
    await wait('!document.body.innerText.includes("Synthetic renamed wallet")','wallet delete');
    await click('Close dialog');
    report('wallet create, switch, rename and delete');
    for(const [path,name] of [['/settings/security','security'],['/enterprise','enterprise'],['/audit','audit'],['/profile','profile']]){
      await internal(path);await sleep(450);await screenshot(name+'-desktop-chalk');report('authenticated route',{path});
    }
    await internal('/settings/security');
    for(const tab of ['Passkeys & FIDO2','Two-Factor (TOTP)','Recovery codes','Active Sessions']){
      await click(tab);
      await wait('Array.from(document.querySelectorAll("[aria-pressed=true]")).some(x=>x.textContent.trim()==='+JSON.stringify(tab)+')','security tab');
      report('security tab',{tab});
    }
    await internal('/enterprise');
    await wait(`Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Create Organization')`,'organization create action');
    await click('Create Organization');
    report('organization create dialog');
    await fill('input[placeholder="e.g. Acme Cyber Defense"]','Synthetic frontend organization');
    await click('Create Organization','document.querySelector("[role=dialog]")');
    await wait('!document.querySelector("[role=dialog]") && document.body.innerText.includes("Synthetic frontend organization")','organization create');
    await screenshot('enterprise-desktop-chalk');
    report('organization created');
    await click('Invite Member');
    await wait(`Boolean(document.querySelector('input[placeholder="colleague@company.com"]'))`,'invite modal');
    await click('Cancel','document.querySelector("[role=dialog]")');
    report('invite dialog rendered');
    await click('Single Sign-On (SSO)');
    await wait(`Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='OIDC / OAuth 2.0')`,'SSO settings loaded');
    await click('OIDC / OAuth 2.0');
    await wait(`Boolean(document.querySelector('input[placeholder="0oa...xyz"]'))`,'OIDC form');
    await click('SAML 2.0');
    await wait(`Boolean(document.querySelector('input[placeholder="https://idp.company.com/entityid"]'))`,'SAML form');
    report('organization creation, invite modal, OIDC and SAML forms');
    await internal('/vault');await click('Toggle visual theme');await wait('document.documentElement.classList.contains("dark")','Ember toggle');
    await wait(`Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Synthetic demo edited')`,'restored credential loaded');
    await click('Synthetic demo edited');
    await screenshot('vault-desktop-ember');
    await evalJs(`document.querySelector('[aria-label="Credential details"] button').click()`);
    for(const theme of ['ember','chalk']){
    if(theme==='chalk'){await resize(1440);await click('Toggle visual theme');}
    for(const width of [320,375,390,414,768,1024,1280,1440,1920]){
      await resize(width);
      const metrics=await evalJs('({width:document.documentElement.clientWidth,content:document.documentElement.scrollWidth})');
      report('viewport',{theme,...metrics}); assert(metrics.content<=metrics.width);
    }
    }
    await resize(390);await click('More');await screenshot('navigation-mobile-chalk');
    await click('Lock Vault');
    await wait('location.pathname === "/login"','logout');
    await fill('#email',email);await fill('#password',password);await cssClick('form button[type=submit]');
    await wait('location.pathname === "/vault" && !!document.querySelector("aside")','login unlock');
    report('logout and login unlock');
  } finally {ws.close();}
})().catch(error=>{console.error(error.message);process.exitCode=1;});
