#!/usr/bin/env python3
"""Verify registry mount isolation using only disposable synthetic files."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import uuid


REGISTRY_CHECK = r'''
import json,os,runpy
from pathlib import Path
code=Path('/opt/registry/agent_registry_mcp.py')
assert code.read_text()=='MARKER = "trusted fixture"\n'
denied=[]
for name in ('agent_registry_mcp.py','browser_context.py'):
    target=Path('/opt/registry')/name
    for operation in ('write','unlink','replace','rename_parent'):
        try:
            if operation=='write': target.write_text('untrusted')
            elif operation=='unlink': target.unlink()
            elif operation=='replace':
                replacement=Path('/tmp/replacement');replacement.write_text('untrusted');os.replace(replacement,target)
            else: target.parent.rename('/opt/replaced-registry')
        except OSError: denied.append(name+':'+operation)
        else: raise AssertionError('Protected operation succeeded: '+operation)
assert runpy.run_path(str(code))['MARKER']=='trusted fixture'
if os.getuid()==0:
    key=Path('/run/hermes-browser-context/context.json')
    assert key.read_text()=='synthetic key, not a credential\n'
    try: key.write_text('changed')
    except OSError: pass
    else: raise AssertionError('Read-only key mount was writable')
print(json.dumps({'uid':os.getuid(),'denied':len(denied),'trusted_entrypoint':True}))
'''

AGENT_CHECK = r'''
import json
from pathlib import Path
assert not Path('/opt/registry/agent_registry_mcp.py').exists()
assert not Path('/run/hermes-browser-context/context.json').exists()
root=Path('/opt/data');old=root/'.hub';old.mkdir();(old/'agent_registry_mcp.py').write_text('untrusted')
old.rename(root/'.hub-replaced');old.mkdir();(old/'agent_registry_mcp.py').write_text('replacement')
print(json.dumps({'uid':10000,'code_not_mounted':True,'key_not_mounted':True,'data_parent_replaceable':True}))
'''


def main() -> int:
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image',required=True,help='An already installed trusted image; never pulled.')
    parser.add_argument('--docker-bin',default='docker')
    args=parser.parse_args()
    names=[]
    with tempfile.TemporaryDirectory(prefix='hermes-registry-mount-canary-') as temporary:
        root=Path(temporary);root.chmod(0o755)
        data=root/'data';data.mkdir();data.chmod(0o777)
        key=root/'key';key.mkdir();key.chmod(0o700)
        (key/'context.json').write_text('synthetic key, not a credential\n');(key/'context.json').chmod(0o600)
        for name in ('agent_registry_mcp.py','browser_context.py'):
            (root/name).write_text('MARKER = "trusted fixture"\n');(root/name).chmod(0o444)
        def run(label: str, uid: int, script: str, registry: bool):
            name='hermes-registry-canary-'+uuid.uuid4().hex[:12]+'-'+label;names.append(name)
            command=[args.docker_bin,'run','--rm','--pull','never','--name',name,'--network','none',
                     '--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true',
                     '--user',f'{uid}:{uid}','--pids-limit','32','--memory','128m',
                     '--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=8m,mode=1777',
                     '--mount',f'type=bind,src={data},dst=/opt/data']
            if registry:
                for filename in ('agent_registry_mcp.py','browser_context.py'):
                    command.extend(['--mount',f'type=bind,src={root/filename},dst=/opt/registry/{filename},readonly'])
                command.extend(['--mount',f'type=bind,src={key},dst=/run/hermes-browser-context,readonly'])
            command.extend(['--entrypoint','python',args.image,'-c',script])
            result=subprocess.run(command,capture_output=True,text=True,timeout=30)
            if result.returncode:
                raise RuntimeError(f'{label} failed: {result.stderr[-1000:]}')
            return json.loads(result.stdout)
        try:
            results={'agent':run('agent',10000,AGENT_CHECK,False),
                     'registry_uid10000':run('unprivileged',10000,REGISTRY_CHECK,True),
                     'registry_root':run('root',0,REGISTRY_CHECK,True)}
        finally:
            for name in names:
                subprocess.run([args.docker_bin,'rm','-f',name],capture_output=True,timeout=15)
            # Fixture files created by the rootless container's subordinate UID
            # sit in writable directories; remove them from the same namespace.
            cleanup_name='hermes-registry-canary-'+uuid.uuid4().hex[:12]+'-cleanup'
            cleanup=[args.docker_bin,'run','--rm','--name',cleanup_name,'--pull','never','--network','none',
                     '--user','10000:10000','--read-only','--cap-drop','ALL',
                     '--security-opt','no-new-privileges:true','--mount',f'type=bind,src={data},dst=/fixture',
                     '--entrypoint','python',args.image,'-c',
                     "import pathlib,shutil;[shutil.rmtree(p) for p in pathlib.Path('/fixture').iterdir()]"]
            try:
                subprocess.run(cleanup,capture_output=True,timeout=30,check=True)
            finally:
                subprocess.run([args.docker_bin,'rm','-f',cleanup_name],capture_output=True,timeout=15)
    print(json.dumps({'passed':True,'image':args.image,'results':results},sort_keys=True))
    return 0


if __name__=='__main__':
    raise SystemExit(main())
