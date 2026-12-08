from pathlib import Path
import subprocess
import tempfile
import time

image='qq-ai-chatbot:surf-verify-20261208'
name='qqbot-permission-check-'+str(int(time.time()))
volume=name+'-data'
container=''
paused=False

def docker(*args,check=True):
    return subprocess.run(['docker',*args],capture_output=True,text=True,check=check)

try:
    docker('volume','create',volume)
    docker('run','--rm','--user','0','--network','none','--memory','96m',
           '--mount','type=volume,source='+volume+',target=/volume','--entrypoint','/bin/bash',image,
           '-c','mkdir -p /volume/codex/home/tmp/arg0-linux && printf private-marker > /volume/codex/home/tmp/arg0-linux/marker && chown -R 1000:1000 /volume && chmod 700 /volume/codex/home/tmp/arg0-linux')
    container=docker('run','-d','--name',name,'--user','0','--network','none',
           '--cap-drop','ALL','--security-opt','no-new-privileges:true','--memory','96m',
           '--mount','type=volume,source='+volume+',target=/app/data','--entrypoint','sleep',image,'300').stdout.strip()
    denied=docker('exec','--user','0',container,'du','-sk','/app/data',check=False)
    assert denied.returncode!=0 and 'Permission denied' in denied.stderr,denied.stderr
    print('PASS reproduced private Codex directory error with cap_drop ALL',flush=True)
    measured=docker('run','--rm','--user','0','--network','none','--memory','96m',
             '--mount','type=volume,source='+volume+',target=/volume,readonly','--entrypoint','du',image,'-sk','/volume').stdout
    assert int(measured.split()[0])>0,measured
    print('PASS host-equivalent root can measure the volume without changing permissions',flush=True)
    docker('pause',container);paused=True
    with tempfile.TemporaryDirectory(prefix='qqbot-data-copy-check-') as folder:
        result=docker('cp','-a',container+':/app/data',str(Path(folder)/'data'))
        assert (Path(folder)/'data/codex/home/tmp/arg0-linux/marker').read_text()=='private-marker'
    docker('unpause',container);paused=False
    print('PASS daemon copies complete private data from paused container',flush=True)
    with tempfile.TemporaryDirectory(prefix='qqbot-sed-check-') as folder:
        script=Path(folder)/'upgrade.sh'
        old='data_kib=$(docker exec --user 0 "$cid" du -sk /app/data | awk \'NR == 1 {print $1}\')\n'
        script.write_text(old)
        expression='s#docker exec --user 0 "$cid" du -sk /app/data#du -sk -- "$(docker volume inspect --format "{{.Mountpoint}}" qq-ai-chatbot_qqbot-data)"#'
        # Run the exact proposed sed expression inside Linux; the file is sent over stdin.
        sed=subprocess.run(['docker','run','--rm','-i','--network','none','--memory','96m','--entrypoint','sed',image,expression],input=old,capture_output=True,text=True,check=True)
        expected='data_kib=$(du -sk -- "$(docker volume inspect --format "{{.Mountpoint}}" qq-ai-chatbot_qqbot-data)" | awk \'NR == 1 {print $1}\')\n'
        assert sed.stdout==expected,repr(sed.stdout)
        syntax=subprocess.run(['docker','run','--rm','-i','--network','none','--memory','96m','--entrypoint','bash',image,'-n'],input=sed.stdout,capture_output=True,text=True,check=True)
    print('PASS exact one-line server patch produces valid Bash',flush=True)
finally:
    if container:
        if paused: docker('unpause',container,check=False)
        docker('rm','-f',container,check=False)
    docker('volume','rm',volume,check=False)
