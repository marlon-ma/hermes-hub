#!/usr/bin/env python3
"""Paid fixture replay then live Chromium smoke. Never a real-site benchmark.

Usage: .venv/bin/python hermes-hub/browser-worker/benchmarks/openrouter_smoke.py
  --env-file ~/.config/hermes/browser-v2-test.env --output /tmp/jev-results
Provider keys are read from a mode-0600 file and passed only to the gateway
subprocess. The worker receives a random test gateway token.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from browser_actions import execute_page_action
from browser_observation import BrowserObservation
from compare_browser_agents import pairs_from_actions, replay
from decision_client import DecisionClient
from test_browser_worker import RecordingWorker, make_session


def fixture(language):
    zh = language == 'zh'
    title, query, category, books, apply = ('图书查找', '关键词', '分类', '图书', '应用筛选') if zh else ('Book finder', 'Search query', 'Category', 'Books', 'Apply filters')
    return f'''<!doctype html><meta charset="utf-8"><title>{title}</title>
    <h1>{title}</h1><form onsubmit="event.preventDefault();document.querySelector('#result').textContent='Applied: '+document.querySelector('input').value+' / '+document.querySelector('select').value;this.remove()">
    <label>{query}<input name="query"></label><label>{category}<select><option value="all">All</option><option value="books">{books}</option><option value="music">Music</option></select></label>
    <button>{apply}</button></form><p id="result"></p>'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--env-file', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.env_file.stat().st_mode & 0o077:
        raise SystemExit('Credential file must have mode 0600')
    values = dict(line.split('=', 1) for line in args.env_file.read_text().splitlines() if '=' in line and not line.startswith('#'))
    key = values['OPENROUTER_API_KEY'].strip()
    args.output.mkdir(parents=True, exist_ok=True)
    report = {'kind':'controlled-fixture-not-production', 'replay':None, 'live':[]}
    with tempfile.TemporaryDirectory() as tmp:
        token = secrets.token_urlsafe(36)
        routes = Path(tmp)/'routes.json'
        routes.write_text(json.dumps({'token_hashes':{hashlib.sha256(token.encode()).hexdigest():{'model_source':'company','browser_service':True,'runtime_id':'browser-smoke','workspace_mode':'company'}}}))
        routes.chmod(0o600)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0)); port=sock.getsockname()[1]
        gateway_env = {**os.environ, 'COMPANY_OPENAI_API_KEY':key,
            'COMPANY_OPENAI_BASE_URL':'https://openrouter.ai/api/v1',
            'MODEL_GATEWAY_ROUTES_FILE':str(routes), 'MODEL_GATEWAY_HOST':'127.0.0.1',
            'MODEL_GATEWAY_PORT':str(port), 'MODEL_GATEWAY_ALLOWED_UPSTREAM_HOSTS':'openrouter.ai',
            'MODEL_GATEWAY_PROVIDER_LABEL':'openrouter', 'COMPANY_DEFAULT_MODEL':'openai/gpt-4.1-mini',
            'DECISION_MODEL_URL':'https://openrouter.ai/api/alpha/decisions',
            'DECISION_MODEL_API_KEY':key, 'DECISION_MODEL_PROVIDER_LABEL':'openrouter',
            'MODEL_USAGE_LEDGER_PATH':str(args.output/'usage.db')}
        os.environ.update(MODEL_GATEWAY_BASE_URL=f'http://127.0.0.1:{port}', MODEL_GATEWAY_TOKEN=token,
                          DECISION_MODEL='typesafe/jev-1.13', BROWSER_TEXT_MODEL='openai/gpt-4.1-mini')
        with (args.output/'gateway.log').open('w') as log:
            proc = subprocess.Popen([sys.executable,str(ROOT.parent/'model-gateway/gateway.py')],env=gateway_env,stdout=log,stderr=log)
            try:
                for _ in range(100):
                    try:
                        with socket.create_connection(('127.0.0.1',port), timeout=.2): break
                    except OSError: time.sleep(.1)
                from playwright.sync_api import sync_playwright
                with sync_playwright() as pw:
                    browser = pw.chromium.launch()
                    page = browser.new_page()
                    page.route('https://browser-test.example/**', lambda route: route.fulfill(body=fixture('zh' if '/zh' in route.request.url else 'en'),content_type='text/html'))
                    goals = {'en':'Set Search query to astronomy, select Books in Category, and click Apply filters. Finish when Applied: astronomy / books is visible.',
                             'zh':'在关键词输入天文学，分类选择图书，点击应用筛选。看到 Applied: 天文学 / books 后完成。'}
                    rows=[]
                    for language in goals:
                        page.goto('https://browser-test.example/'+language)
                        observation = BrowserObservation(page)
                        for name,value in [('type','天文学' if language=='zh' else 'astronomy'),('select_option','books'),('click',None)]:
                            snap=observation.snapshot(compact=True)
                            tag={'type':'input','select_option':'select','click':'button'}[name]
                            control=next(c for c in snap['controls'] if c.get('tag')==tag)
                            action_args={'ref':control['ref'],'snapshot_id':snap['snapshot_id']}
                            if name=='type': action_args['text']=value
                            if name=='select_option': action_args['value']=value
                            rows.append({'browser_session_id':language,'action':'observe','status':'succeeded','result':snap})
                            result=execute_page_action(page,observation,name,action_args)
                            rows.append({'id':str(len(rows)),'browser_session_id':language,'action':name,'args':action_args,'status':'succeeded','result':result})
                    (args.output/'actions.jsonl').write_text(''.join(json.dumps(row,ensure_ascii=False)+'\n' for row in rows))
                    pairs=pairs_from_actions(rows)
                    print('Dry replay: reconstructed',len(pairs),'fixture steps',flush=True)
                    report['replay']=replay(pairs,DecisionClient(browser_service=True).decide,'',goals)
                    print('Paid replay:',json.dumps(report['replay']['summary']),flush=True)
                    (args.output/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
                    if report['replay']['summary'].get('scored',0)==0:
                        print('No scored model decisions; live run skipped',flush=True)
                        return
                    for language,goal in goals.items():
                        page.goto('https://browser-test.example/'+language)
                        worker=RecordingWorker()
                        session=make_session(status='running',action_level=2)
                        worker.session_rows=[session]
                        worker.policy_rows=[{'enabled':True,'maximum_action_level':2,'allowed_domains':['browser-test.example']}]
                        worker._page_for=lambda _: page
                        worker._connections[worker._connection_key(session)]={'observation':BrowserObservation(page)}
                        started=time.monotonic()
                        try:
                            result=worker._dispatch(session,{'action':'pursue','args':{'goal':goal,'max_steps':10}})
                            expected='Applied: '+('天文学' if language=='zh' else 'astronomy')+' / books'
                            actual=page.locator('#result').inner_text()
                            verified=actual==expected
                            report['live'].append({'language':language,'verified_by_dom':verified,'actual':actual,'wall_ms':round((time.monotonic()-started)*1000),'result':result})
                            print('Live',language,'verified=',verified,'outcome=',result['outcome'],'steps=',result['steps'],flush=True)
                        except Exception as error:
                            report['live'].append({'language':language,'verified_by_dom':False,'error_type':type(error).__name__,'error':str(error)[:300]})
                            print('Live',language,'failed:',type(error).__name__,flush=True)
                        page.screenshot(path=str(args.output/(language+'.png')))
                        (args.output/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
                    # Public demo site, read-only navigation: no cart or checkout.
                    page.unroute('https://browser-test.example/**')
                    for language, goal in [
                        ('public-en', "Open the Travel category, then open the book It's Only the Himalayas. Stop when its book detail page with Product Information is visible. Do not add anything to basket."),
                        ('public-zh', "进入 Travel 分类，打开 It's Only the Himalayas 这本书的详情页。看到 Product Information 后完成。不要加入购物篮。")]:
                        page.goto('https://books.toscrape.com/', wait_until='domcontentloaded')
                        worker=RecordingWorker()
                        session=make_session(status='running',action_level=2)
                        worker.session_rows=[session]
                        worker.policy_rows=[{'enabled':True,'maximum_action_level':2,'allowed_domains':['books.toscrape.com']}]
                        worker._page_for=lambda _: page
                        worker._connections[worker._connection_key(session)]={'observation':BrowserObservation(page)}
                        started=time.monotonic()
                        try:
                            result=worker._dispatch(session,{'action':'pursue','args':{'goal':goal,'max_steps':10}})
                            actual=page.locator('h1').inner_text()
                            verified=actual=="It's Only the Himalayas" and page.get_by_text('Product Information',exact=True).count()==1
                            report['live'].append({'language':language,'verified_by_dom':verified,'actual':actual,'url':page.url,'wall_ms':round((time.monotonic()-started)*1000),'result':result})
                            print('Live',language,'verified=',verified,'outcome=',result['outcome'],'steps=',result['steps'],flush=True)
                        except Exception as error:
                            report['live'].append({'language':language,'verified_by_dom':False,'error_type':type(error).__name__,'error':str(error)[:300]})
                            print('Live',language,'failed:',type(error).__name__,flush=True)
                        page.screenshot(path=str(args.output/(language+'.png')))
                        (args.output/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
                    browser.close()
            finally:
                proc.terminate(); proc.wait(timeout=10)
    print('Report:',args.output/'report.json',flush=True)

if __name__=='__main__': main()
