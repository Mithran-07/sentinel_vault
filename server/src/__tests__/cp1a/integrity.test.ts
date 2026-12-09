import {computeAuditEventHash,GENESIS_HASH,verifyAuditChainEntries} from '../../lib/audit';
function chain(){let prevHash=GENESIS_HASH;return [1,2,3].map(n=>{const payload={userId:'synthetic',eventType:'EVENT',metadata:{n},prevHash,ts:n};const hash=computeAuditEventHash(payload);prevHash=hash;return {id:String(n),...payload,hash};});}
it('AUDIT detects broken links',()=>{const c=chain();c[1].prevHash='broken';expect(verifyAuditChainEntries(c).valid).toBe(false);});
it('AUDIT detects reorder',()=>{const c=chain();expect(verifyAuditChainEntries([c[0],c[2],c[1]]).valid).toBe(false);});
it('AUDIT detects interior deletion',()=>{const c=chain();expect(verifyAuditChainEntries([c[0],c[2]]).valid).toBe(false);});
it('AUDIT detects modified interior hash via successor',()=>{const c=chain();c[1].hash='changed';expect(verifyAuditChainEntries(c).valid).toBe(false);});
it('REGRESSION AUDIT rejects modified payload',()=>{const c=chain();c[1].eventType='TAMPERED';expect(verifyAuditChainEntries(c).valid).toBe(false);});
it('REGRESSION AUDIT rejects modified final hash',()=>{const c=chain();c[2].hash='changed';expect(verifyAuditChainEntries(c).valid).toBe(false);});
it('AUDIT current verifier accepts truncated history; external trusted tip detects mismatch',()=>{const c=chain();const independentTip=c[2].hash;const truncated=c.slice(0,2);expect(verifyAuditChainEntries(truncated).valid).toBe(true);expect(truncated[truncated.length-1].hash).not.toBe(independentTip);});
