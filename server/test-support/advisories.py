"""Read lockfile advisories only; no installs or lifecycle scripts."""
from pathlib import Path
import subprocess,os,time,json,shutil
root=Path(__file__).resolve().parents[2];out=root/'docs/audit/cp1a-evidence'
for side in ['client','server']:
 cmd=[shutil.which('npm'),'audit','--package-lock-only','--ignore-scripts','--json','--registry=https://registry.npmjs.org','--cache=/private/tmp/sentinel-cp1a/npm-cache','--userconfig=/dev/null','--globalconfig=/private/tmp/sentinel-cp1a/empty-npmrc']
 start=time.time();r=subprocess.run(cmd,cwd=root/side,env={'PATH':os.environ['PATH'],'HOME':'/private/tmp/sentinel-cp1a/home'},capture_output=True,text=True,timeout=90)
 (out/(side+'-audit.json')).write_text(r.stdout);(out/(side+'-audit-command.json')).write_text(json.dumps({'command':cmd,'exit_code':r.returncode,'seconds':round(time.time()-start,3),'stderr':r.stderr},indent=2)+'\n')
 print(side,r.returncode,json.loads(r.stdout).get('metadata',{}))
