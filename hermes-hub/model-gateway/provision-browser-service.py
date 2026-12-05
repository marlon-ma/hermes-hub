#!/usr/bin/env python3
"""Provision a company-sponsored browser service token without printing it."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import secrets
from uuid import UUID

spec = importlib.util.spec_from_file_location('runtime_routes', Path(__file__).with_name('write-runtime-routes.py'))
routes_writer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(routes_writer)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--worker-env', type=Path, required=True)
    parser.add_argument('--routes', type=Path, required=True)
    parser.add_argument('--runtime-id', type=UUID, required=True, help='Existing company sponsor runtime UUID, used for billing; never a personal runtime.')
    parser.add_argument('--text-model', required=True, help='Chat model available on the company gateway upstream.')
    args = parser.parse_args()
    if '\n' in args.text_model or '\r' in args.text_model:
        parser.error('text-model must be a single line')
    lines = args.worker_env.read_text().splitlines() if args.worker_env.exists() else []
    values = dict(line.split('=',1) for line in lines if '=' in line and not line.lstrip().startswith('#'))
    token = values.get('MODEL_GATEWAY_TOKEN') or secrets.token_urlsafe(48)
    updates = {'MODEL_GATEWAY_TOKEN':token,'DECISION_MODEL':'typesafe/jev-1.13','BROWSER_TEXT_MODEL':args.text_model}
    output = [line for line in lines if line.split('=',1)[0] not in updates]
    output.extend(f'{key}={value}' for key,value in updates.items())
    route = {'browser_service':True,'model_source':'company','workspace_mode':'company','runtime_id':str(args.runtime_id)}
    routes_writer.write_atomic(args.routes,json.dumps({'token_hashes':{hashlib.sha256(token.encode()).hexdigest():route}})+'\n')
    routes_writer.write_atomic(args.worker_env,'\n'.join(output)+'\n')
    print('Browser service route and worker configuration written; credential hidden.')

if __name__=='__main__': main()
