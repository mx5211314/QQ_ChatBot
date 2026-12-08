import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

SOURCE = Path(__file__).resolve().parents[1]
ARCHIVE = 'qqbot-surf-prebuilt-update.tar.gz'
MOCK = r'''#!/usr/bin/python3
import json, os, pathlib, sys
a=sys.argv[1:]; root=pathlib.Path(os.environ['TEST_ROOT']); state_dir=pathlib.Path(os.environ['MOCK_STATE_DIR'])
state_file=state_dir/'state.json'; state=json.loads(state_file.read_text()) if state_file.exists() else {'paused':False,'loaded':False,'upgraded':False}
with (state_dir/'calls.jsonl').open('a') as f: f.write(json.dumps(a)+'\n')
fail=os.environ.get('FAIL_STEP','')
def save(): state_file.write_text(json.dumps(state))
def result(v=''): print(v); save(); sys.exit(0)
def failure(): save(); print('Injected failure',file=sys.stderr); sys.exit(17)
if a[0]=='version': result('linux/amd64')
if a[0]=='ps': result('old-container')
if a[0]=='info': result(str(root))
if a[0]=='volume' and a[1]=='inspect':
 assert a[-1]=='qq-ai-chatbot_qqbot-data'
 assert a[a.index('--format')+1]=='{{.Mountpoint}}'
 if fail=='volume-inspect': failure()
 result(str(state_dir/'volume'))
if a[0]=='inspect':
 fmt=a[a.index('--format')+1]
 if 'working_dir' in fmt: result(str(root))
 if '.Mounts' in fmt: result('volume qq-ai-chatbot_qqbot-data')
 if 'config_files' in fmt:
  result(str(root/'compose.qqbot.yml')+(','+str(root/'compose.qqbot.mobile.yml') if os.environ.get('TEST_MOBILE')=='1' else ''))
 if fmt=='{{.Image}}': result('sha256:old-image')
if a[0]=='image':
 if a[1]=='tag': result()
 if a[1]=='load':
  if fail=='load': failure()
  state['loaded']=True; result('Loaded test image')
 if a[1]=='inspect': result('sha256:new-image' if a[a.index('--format')+1]=='{{.Id}}' else 'linux/amd64')
if a[0]=='pause': state['paused']=True; result()
if a[0]=='unpause': state['paused']=False; result()
if a[0]=='cp':
 assert state['paused'], 'backup was not paused'
 if fail=='backup': failure()
 target=pathlib.Path(a[-1]); target.mkdir(); (target/'sample-data').write_text('private live data'); result()
if a[0]=='exec':
 if 'du' in a: raise SystemExit('Regression: cannot measure private Codex dirs as container root with cap_drop ALL')
 assert state['upgraded']; result()
if a[0]=='compose':
 if 'version' in a or 'config' in a: result()
 if 'up' in a:
  releases=list((root/'.releases').glob('offline-*')); assert len(releases)==1
  release=releases[0]; assert (release/'BACKUP_COMPLETE').exists()
  assert '--no-build' in a and '--no-deps' in a and a[-1]=='qqbot'
  assert ('compose.qqbot.mobile.yml' in ' '.join(a)) == (os.environ.get('TEST_MOBILE')=='1')
  if str(release/'rollback.yml') in a:
   assert (root/'start.mjs').read_text()=='old source'; state['upgraded']=False; result()
  assert state['loaded'] and not state['paused']
  assert (root/'start.mjs').read_text()!='old source'
  if fail=='restart': failure()
  state['upgraded']=True; result()
 if 'ps' in a: result('new-container' if '-q' in a else 'QQ bot running')
raise SystemExit('Unhandled Docker call: '+repr(a))
'''

def scenario(name, *, mobile=False, failure='', missing=False, checksum=False):
    with tempfile.TemporaryDirectory(prefix='qqbot-upgrade-test-') as directory:
        base = Path(directory)
        root = base / 'project with spaces'
        root.mkdir()
        mockbin = base / 'bin'
        mockbin.mkdir()
        state = base / 'state'
        state.mkdir()
        private = state / 'volume/codex/home/tmp/arg0-linux'
        private.mkdir(parents=True)
        (private/'test-marker').write_text('test-only private directory')
        private.chmod(0o700)
        os.chown(private,1000,1000)
        shutil.copyfile(SOURCE/'qqbot-upgrade-offline.sh',root/'qqbot-upgrade-offline.sh')
        archive = SOURCE/ARCHIVE
        if not archive.is_file():
            archive = SOURCE.parent/ARCHIVE
        shutil.copyfile(archive,root/ARCHIVE)
        if not missing:
            (root/'qqbot-surf-image-linux-amd64-20261208.tar').write_bytes(b'mocked image')
        (root/'.env').write_text('test credential unchanged')
        (root/'compose.qqbot.yml').write_text('old compose')
        (root/'start.mjs').write_text('old source')
        if mobile:
            (root/'compose.qqbot.mobile.yml').write_text('old mobile compose')
        (mockbin/'docker').write_text(MOCK)
        (mockbin/'docker').chmod(0o700)
        (mockbin/'sha256sum').write_text('#!/bin/bash\ncat >/dev/null\nexit '+('1' if checksum else '0')+'\n')
        (mockbin/'sha256sum').chmod(0o700)
        env = dict(os.environ, PATH=str(mockbin)+':'+os.environ['PATH'], TEST_ROOT=str(root),
                   MOCK_STATE_DIR=str(state), TEST_MOBILE='1' if mobile else '0', FAIL_STEP=failure)
        run = subprocess.run(['bash',str(root/'qqbot-upgrade-offline.sh')], env=env, capture_output=True,text=True)
        expected_failure = bool(failure or missing or checksum)
        if bool(run.returncode) != expected_failure:
            raise AssertionError(f'{name}: unexpected exit {run.returncode}\n{run.stdout}\n{run.stderr}')
        calls = [json.loads(l) for l in (state/'calls.jsonl').read_text().splitlines()] if (state/'calls.jsonl').exists() else []
        current = json.loads((state/'state.json').read_text()) if (state/'state.json').exists() else {'paused':False}
        assert not current['paused'], (name,'container left paused')
        assert (root/'.env').read_text()=='test credential unchanged'
        if missing or checksum:
            assert not calls, (name,'Docker called before validation')
        if expected_failure and failure!='restart':
            assert (root/'start.mjs').read_text()=='old source'
            assert not any(c[0]=='compose' and 'up' in c for c in calls)
        if not missing and not checksum:
            assert any(c[0]=='volume' and c[1]=='inspect' for c in calls)
            assert not any(c[0]=='exec' and 'du' in c for c in calls)
        if not expected_failure or failure=='restart':
            release = next((root/'.releases').glob('offline-*'))
            assert (release/'data/sample-data').read_text()=='private live data'
            syntax = subprocess.run(['bash','-n',str(release/'rollback.sh')],capture_output=True,text=True)
            assert syntax.returncode==0, syntax.stderr
            rollback = subprocess.run(['bash',str(release/'rollback.sh')],env=env,capture_output=True,text=True)
            assert rollback.returncode==0, rollback.stdout+'\n'+rollback.stderr
            assert (root/'start.mjs').read_text()=='old source'
        print('PASS',name)

scenario('upgrade and rollback')
scenario('mobile HTTPS preserved and rollback',mobile=True)
scenario('missing image stops before Docker',missing=True)
scenario('failed checksum stops before Docker',checksum=True)
scenario('image load failure keeps bot untouched',failure='load')
scenario('backup failure unpauses bot',failure='backup')
scenario('restart failure supports rollback',failure='restart')
scenario('volume inspection failure stops before backup and restart',failure='volume-inspect')
