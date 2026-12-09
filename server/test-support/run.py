"""Allowlisted CP1A checks with a clean synthetic environment and result capture."""
import os, sys, json, time, subprocess, pathlib, shutil, fcntl, argparse, re
ROOT = pathlib.Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser()
parser.add_argument('mode', nargs='?', default='unit')
parser.add_argument('--evidence', help='Separate CP1B run name; CP1A evidence is never overwritten when set')
args = parser.parse_args()
if args.evidence and not re.fullmatch(r'[a-z0-9-]+', args.evidence):
 parser.error('Evidence run name must contain lowercase letters, numbers or hyphens')
OUT = ROOT / 'docs/audit/cp1b-evidence' / args.evidence if args.evidence else ROOT / 'docs/audit/cp1a-evidence'
OUT.mkdir(parents=True, exist_ok=True)
mode = args.mode
node = shutil.which('node')
env = {'PATH':os.environ['PATH'],'HOME':'/private/tmp/sentinel-cp1a/home','TMPDIR':'/private/tmp/',
 'NODE_ENV':'test','CP1A_ISOLATED':'yes','DOTENV_CONFIG_PATH':'/dev/null',
 'DATABASE_URL':'postgresql://cp1a:cp1a_disposable_only@127.0.0.1:55439/vault_test_isolated',
 'JWT_ACCESS_SECRET':'cp1a_synthetic_access_key_0000000000000000',
 'JWT_REFRESH_SECRET':'cp1a_synthetic_refresh_key_000000000000000',
 'MFA_ENCRYPTION_SECRET':'cp1a_synthetic_mfa_key_0000000000000000000',
 'LOCAL_DEV_KMS_KEY':'cp1a_synthetic_kms_key_0000000000000000000',
 'CLIENT_ORIGIN':'http://localhost:3000','API_URL':'http://127.0.0.1:4000',
 'NEXT_TELEMETRY_DISABLED':'1','NEXT_PUBLIC_API_URL':'http://127.0.0.1:4000/api','CI':'1','AWS_EC2_METADATA_DISABLED':'true'}
env['TEST_DATABASE_URL']=env['DATABASE_URL']
cwd=ROOT/'server'
commands={
 'server-types':[node,'node_modules/typescript/bin/tsc','--noEmit'],
 'client-types':[node,'node_modules/typescript/bin/tsc','--noEmit','--incremental','false'],
 'server-build':[node,'node_modules/typescript/bin/tsc','--outDir','/private/tmp/sentinel-cp1a/server-dist'],
 'client-build':[node,'node_modules/next/dist/bin/next','build'],
 'client-lint':[node,'node_modules/next/dist/bin/next','lint'],
 'schema':[node,'node_modules/prisma/build/index.js','validate']}
if mode in ('unit','database','baseline','auth-regression','cp1c'):
 # One profile at a time prevents fixture/evidence collisions. OS releases the lock on exit.
 lock_path=pathlib.Path('/private/tmp/sentinel-cp1a/test-run.lock')
 lock_path.parent.mkdir(parents=True,exist_ok=True)
 lock=lock_path.open('w')
 try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
 except BlockingIOError: sys.exit('BLOCKED: another CP1A test profile is running')
 if mode!='unit':
  check=subprocess.run([(shutil.which('psql') or '/opt/homebrew/bin/psql'),'-h','/private/tmp/sentinel-cp1a','-p','55439','-U','cp1a','-d','vault_test_isolated','-Atc','show data_directory'],env=env,capture_output=True,text=True)
  if check.returncode or check.stdout.strip()!='/private/tmp/sentinel-cp1a/pgdata':sys.exit('BLOCKED: disposable cluster ownership could not be verified')
 env['CP1A_PROFILE']=mode
 cmd=[node,'node_modules/jest/bin/jest.js','--runInBand','--json','--outputFile',str(OUT/(mode+'-jest.json'))]
elif mode in commands:
 cmd=commands[mode]
 if mode in ('client-build','server-build'): env['NODE_ENV']='production'
 if mode.startswith('client-'):cwd=ROOT/'client'
 if mode=='schema':
  cwd=pathlib.Path('/private/tmp/sentinel-cp1a/schema')
  cwd.mkdir(parents=True,exist_ok=True)
  shutil.copyfile(ROOT/'server/prisma/schema.prisma',cwd/'schema.prisma')
  cmd=[node,str(ROOT/'server/node_modules/prisma/build/index.js'),'validate','--schema',str(cwd/'schema.prisma')]
else:sys.exit('Unknown allowlisted command')
start=time.time()
try:
 result=subprocess.run(cmd,cwd=cwd,env=env,capture_output=True,text=True,timeout=240)
 code,output=result.returncode,result.stdout+result.stderr
except subprocess.TimeoutExpired as e:
 code,output=124,'Timed out after 240 seconds\n'+str(e.stdout or '')+str(e.stderr or '')
(OUT/(mode+'.log')).write_text(output)
(OUT/(mode+'-command.json')).write_text(json.dumps({'command':cmd,'cwd':str(cwd),'exit_code':code,'seconds':round(time.time()-start,3)},indent=2)+'\n')
print(mode,'exit',code,'seconds',round(time.time()-start,3));print(output[-2500:]);sys.exit(code)
