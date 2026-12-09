"""Create a NEW local disposable cluster. Refuses to touch an existing directory.
Requires PostgreSQL 16 tools on PATH (PG_BIN may select their directory).
Never deletes a cluster. Stop with pg_ctl -D /private/tmp/sentinel-cp1a/pgdata stop.
"""
from pathlib import Path
import os,subprocess,shutil,json,time
ROOT=Path(__file__).resolve().parents[2];BASE=Path('/private/tmp/sentinel-cp1a');DATA=BASE/'pgdata';OUT=ROOT/'docs/audit/cp1a-evidence'
if DATA.exists():raise SystemExit('Refusing existing cluster directory; verify and stop it manually. No data changed.')
BASE.mkdir(parents=True,exist_ok=True);OUT.mkdir(exist_ok=True)
def pg(tool):
 p=Path(os.environ.get('PG_BIN','/opt/homebrew/bin'))/tool
 return str(p) if p.exists() else shutil.which(tool)
env={'PATH':os.environ['PATH'],'HOME':str(BASE/'home'),'DATABASE_URL':'postgresql://cp1a:cp1a_disposable_only@127.0.0.1:55439/vault_test_isolated','CHECKPOINT_DISABLE':'1'}
password=BASE/'synthetic-password';password.write_text('cp1a_disposable_only');password.chmod(0o600)
commands=[
 [pg('initdb'),'-D',str(DATA),'-U','cp1a','--auth-local=trust','--auth-host=scram-sha-256','--pwfile='+str(password),'--no-locale','--encoding=UTF8'],
 [pg('pg_ctl'),'-D',str(DATA),'-l',str(BASE/'postgres.log'),'-o','-h 127.0.0.1 -p 55439 -k '+str(BASE),'-w','start']]
for cmd in commands:subprocess.run(cmd,env=env,check=True)
password.unlink()
check=subprocess.check_output([pg('psql'),'-h',str(BASE),'-p','55439','-U','cp1a','-d','postgres','-Atc','show data_directory'],env=env,text=True)
if check.strip()!=str(DATA):raise SystemExit('Wrong cluster: refusing database creation')
subprocess.run([pg('createdb'),'-h',str(BASE),'-p','55439','-U','cp1a','vault_test_isolated'],env=env,check=True)
dest=BASE/'schema';shutil.copytree(ROOT/'server/prisma',dest,dirs_exist_ok=True)
cmd=[shutil.which('node'),str(ROOT/'server/node_modules/prisma/build/index.js'),'migrate','deploy','--schema',str(dest/'schema.prisma')]
start=time.time();r=subprocess.run(cmd,cwd=dest,env=env,capture_output=True,text=True)
(OUT/'migrations.log').write_text(r.stdout+r.stderr);(OUT/'migrations-command.json').write_text(json.dumps({'command':cmd,'exit_code':r.returncode,'seconds':round(time.time()-start,3)},indent=2)+'\n')
print(r.stdout+r.stderr);raise SystemExit(r.returncode)
