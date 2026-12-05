"""Isolated, paired real-browser benchmark. Never point STEEL_BENCH_URL at production."""
import json
import os
from pathlib import Path
import statistics
import signal
import time
from urllib.request import Request, urlopen
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4
from browser_use_cloud import BrowserUseCloud, CloudBrowser
from trial_browser_use_cloud import connect_browser, safe_usage
from browser_actions import execute_page_action
from browser_observation import BrowserObservation, ObservationError
from pursuit_runtime import run_pursuit


def fixture(zh):
    labels = ('关键词', '分类', '图书', '应用筛选') if zh else ('Search query', 'Category', 'Books', 'Apply filters')
    return '''<!doctype html><meta charset="utf-8"><title>Book finder</title><h1>Book finder</h1>
<form onsubmit="event.preventDefault();document.querySelector('#result').textContent='Applied: '+document.querySelector('input').value+' / '+document.querySelector('select').value;this.remove()">
<label>%s<input name="query"></label><label>%s<select><option value="all">All</option><option value="books">%s</option><option value="music">Music</option></select></label><button>%s</button></form><p id="result"></p>''' % labels


def verify(page, task):
    if task.startswith('form'):
        expected = 'Applied: '+('天文学' if task.endswith('zh') else 'astronomy')+' / books'
        return page.locator('#result').inner_text() == expected and page.locator('form').count() == 0
    return (urlsplit(page.url).path == '/catalogue/its-only-the-himalayas_981/index.html'
            and page.locator('h1').inner_text() == "It's Only the Himalayas"
            and page.get_by_text('Product Information', exact=True).is_visible())


def request(url, payload=None):
    req = Request(url, data=json.dumps(payload).encode() if payload is not None else None,
                  headers={'Content-Type':'application/json'})
    with urlopen(req, timeout=45) as res:
        return json.load(res)


class Steel:
    def __init__(self):
        self.base = os.environ['STEEL_BENCH_URL']
        if urlsplit(self.base).hostname != 'saad-browser-bench-steel':
            raise ValueError('Only the isolated benchmark Steel hostname is allowed')
        self.session = None
    def create(self, **kwargs):
        sid = str(uuid4())
        self.session = sid  # Keep identity even when response is lost.
        request(self.base+'/v1/sessions', {'sessionId':sid,'userDataDir':'/tmp/bench/'+sid,
                 'persist':False,'headless':True,'dimensions':{'width':1440,'height':900}})
        v = request('http://saad-browser-bench-steel:9223/json/version')
        parts = urlsplit(v['webSocketDebuggerUrl'])
        return CloudBrowser(sid, urlunsplit(('ws','saad-browser-bench-steel:9223',parts.path,parts.query,'')))
    def stop(self, sid):
        request(self.base+'/v1/sessions/'+sid+'/release', {})
        return {}


TASKS = {
'form-en':'Set Search query to astronomy, select Books in Category, and click Apply filters. Finish when Applied: astronomy / books is visible.',
'form-zh':'在关键词输入天文学，分类选择图书，点击应用筛选。看到 Applied: 天文学 / books 后完成。',
'public-en':"Open the Travel category, then open the book It's Only the Himalayas. Stop when its book detail page with Product Information is visible. Do not add anything to basket.",
'public-zh':"进入 Travel 分类，打开 It's Only the Himalayas 这本书的详情页。看到 Product Information 后完成。不要加入购物篮。"}


def run(provider, task, repeat, out):
    client = Steel() if provider == 'steel' else BrowserUseCloud()
    row = dict(provider=provider,task=task,repeat=repeat,trial_id=str(uuid4()),verified=False,browser_stopped=False)
    started = time.monotonic()
    session = None
    stage = 'create'
    try:
        print(json.dumps({'event':'creating',**row}),flush=True)
        session = client.create(timeout_minutes=3, trial_id=row['trial_id'])
        row['browser_id'] = session.id
        print(json.dumps({'event':'started',**row}),flush=True)
        row['create_ms'] = round((time.monotonic()-started)*1000)
        stage='connect'; stamp=time.monotonic()
        with connect_browser(session) as page:
            row['connect_ms']=round((time.monotonic()-stamp)*1000)
            page.set_viewport_size({'width':1440,'height':900})
            if task.startswith('form'):
                page.route('https://browser-test.example/**', lambda route: route.fulfill(body=fixture(task.endswith('zh')),content_type='text/html; charset=utf-8'))
            observation=BrowserObservation(page)
            deadline=time.monotonic()+120
            def guard():
                if time.monotonic()>deadline: raise ObservationError('benchmark_deadline','Time budget reached')
            def dispatch(action):
                guard()
                return execute_page_action(page,observation,action['action'],action.get('args') or {})
            stage='navigate'; stamp=time.monotonic()
            dispatch({'action':'navigate','args':{'url':'https://browser-test.example/'+task if task.startswith('form') else 'https://books.toscrape.com/'}})
            row['navigate_ms']=round((time.monotonic()-stamp)*1000)
            stage='agent'; stamp=time.monotonic()
            result=run_pursuit({'goal':TASKS[task],'max_steps':10},dispatch=dispatch,guard=guard)
            row.update(agent_ms=round((time.monotonic()-stamp)*1000),agent_outcome=result['outcome'],steps=result.get('steps'),decision_usage=result.get('usage',{}))
            row['trace']=[{k:v for k,v in item.items() if k in ('operation','status','decision_ms','execute_ms','text_ms')} for item in result.get('trace',[])]
            stage='verify'
            row['verified']=verify(page,task)
            page.screenshot(path=str(out/f'{provider}-{task}-{repeat}.png'))
    except KeyboardInterrupt:
        row.update(interrupted=True,error_stage=stage)
    except Exception as error:
        row.update(error_type=type(error).__name__,error_stage=stage)
    finally:
        sid=session.id if session else getattr(client,'session',None)
        if sid:
            try:
                try:
                    stopped=client.stop(sid)
                except KeyboardInterrupt:
                    stopped=client.stop(sid)
                row['provider_usage']=safe_usage(stopped)
                row['browser_stopped']=True
            except (Exception, KeyboardInterrupt) as error:
                row['cleanup_error_type']=type(error).__name__
        row['total_ms']=round((time.monotonic()-started)*1000)
    return row


def main():
    out=Path(os.environ.get('BENCH_OUTPUT','/out'));out.mkdir(parents=True,exist_ok=True)
    rows=[]
    for repeat in (1,2):
        for index,task in enumerate(TASKS):
            providers=('steel','browser_use_cloud') if (repeat+index)%2 else ('browser_use_cloud','steel')
            for provider in providers:
                row=run(provider,task,repeat,out);rows.append(row)
                (out/'results.json').write_text(json.dumps(rows,ensure_ascii=False,indent=2))
                print(json.dumps(row),flush=True)
                if row.get('interrupted') or not row['browser_stopped']:
                    raise SystemExit('Cleanup unconfirmed; stopping benchmark')
    summary={p:{'attempts':len([r for r in rows if r['provider']==p]),
                'verified':sum(r['verified'] for r in rows if r['provider']==p),
                'median_total_ms':statistics.median(r['total_ms'] for r in rows if r['provider']==p)} for p in ('steel','browser_use_cloud')}
    (out/'summary.json').write_text(json.dumps(summary,indent=2));print(json.dumps(summary),flush=True)

if __name__=='__main__':
    def terminate(signum, frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, terminate)
    main()
