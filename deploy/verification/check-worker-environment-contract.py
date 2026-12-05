#!/usr/bin/env python3
"""Check the reviewed activation guard with synthetic environment values only."""
import argparse
import ast
import copy
import hashlib
import json
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--activation-script', type=Path, required=True)
args = parser.parse_args()
tree = ast.parse(args.activation_script.read_text())
functions = [node for node in tree.body if isinstance(node, ast.FunctionDef)
             and node.name == 'worker_contract']
assert len(functions) == 1, 'Expected one worker contract function'
namespace = {
    'sha': lambda value: hashlib.sha256(value).hexdigest(),
    'canonical': lambda value: json.dumps(value, sort_keys=True, separators=(',', ':')).encode(),
}
# Execute just the contract function; never run the deployment entry point.
exec(compile(ast.Module(body=functions, type_ignores=[]), str(args.activation_script), 'exec'), namespace)
contract = namespace['worker_contract']
fixture = {'Config': {'Env': ['PATH=/fixture', 'MODE=fixture', 'TOKEN=synthetic-only']},
           'Mounts': [], 'NetworkSettings': {'Networks': {'fixture': {}}}}
original = contract(fixture)
results = []
for name, items, same, reject in [
    ('equivalent_order', list(reversed(fixture['Config']['Env'])), True, False),
    ('changed_value', ['PATH=/fixture', 'MODE=changed', 'TOKEN=synthetic-only'], False, False),
    ('missing_key', ['PATH=/fixture', 'MODE=fixture'], False, False),
    ('duplicate_same_value', fixture['Config']['Env'] + ['MODE=fixture'], False, True),
    ('duplicate_changed_value', fixture['Config']['Env'] + ['MODE=changed'], False, True),
]:
    value = copy.deepcopy(fixture)
    value['Config']['Env'] = items
    try:
        observed = contract(value)
        passed = not reject and (observed == original) == same
    except (AssertionError, ValueError):
        passed = reject
    results.append({'case': name, 'passed': passed})
passed = all(result['passed'] for result in results)
print(json.dumps({'passed': passed, 'cases': results}, indent=2))
raise SystemExit(0 if passed else 1)
