"""Paired Steel pilot: existing Jev path vs chat-model action selection."""
import io
import json
import os
from pathlib import Path
import signal
import time
from urllib.request import Request, urlopen
import benchmark_cloud_browsers as bench
from browser_pursue import pursue
from decision_client import DecisionClient, RETRY_STATUS
from text_client import TextClient
from jev_decision import build_request, offered_operations, NEXT_ACTION, DecisionError


def decode_action(answer, targets):
    operation=answer.get('operation')
    if operation not in offered_operations(targets):raise DecisionError('Unsupported operation')
    decision={'operation':operation}
    if operation in targets:
        target=answer.get('target')
        if target not in targets[operation]:raise DecisionError('Unobserved target')
        item=targets[operation][target]
        decision.update(item,label=item.get('label') or item['control'].get('name',''))
    if operation=='TYPE_TEXT':
        text=answer.get('text')
        if not isinstance(text,str) or not text.strip() or len(text)>20000:raise DecisionError('Missing or invalid field value')
        decision['text']=text
    return decision


class Meter:
    def __init__(self):self.calls=[]
    def open(self,req,timeout=25):
        stamp=time.monotonic();record={'path':req.full_url.rsplit('/',1)[-1]}
        try:
            with urlopen(req,timeout=timeout) as res:data=res.read()
            body=json.loads(data);usage=body.get('usage') or {}
            record.update(model=body.get('model'),usage={k:v for k,v in usage.items() if isinstance(v,(int,float))})
            return io.BytesIO(data)
        except Exception as error:
            record['error_type']=type(error).__name__;record['http_status']=getattr(error,'code',None);raise
        finally:
            record['elapsed_ms']=round((time.monotonic()-stamp)*1000);self.calls.append(record)


class ChatDecider:
    def __init__(self,meter,model):self.meter=meter;self.model=model;self.text=None
    def decide(self,observation,goal,history):
        request,targets=build_request(observation,goal,history)
        instructions=NEXT_ACTION.replace('A separate small model supplies the value.','')
        prompt={'goal':goal,'state':request['state'],'operations':{k:v.replace(' A separate small model supplies the value.','') for k,v in offered_operations(targets).items()},
                'targets':{op:{key:{'ref':v['ref'],'label':v.get('label') or v['control'].get('name',''),'value':v.get('value')} for key,v in values.items()} for op,values in targets.items()}}
        body={'model':self.model,'stream':False,'temperature':0,'max_tokens':512,'response_format':{'type':'json_object'},
              'messages':[{'role':'system','content':instructions+' Return one JSON object with operation, target (one of the offered target IDs, or null for page-level operations), and text (exact field value for TYPE_TEXT, otherwise null). For TYPE_TEXT generate the exact value from the goal yourself. No explanation. Never invent credentials or personal data.'},
                          {'role':'user','content':json.dumps(prompt,ensure_ascii=False)}]}
        req=Request(os.environ['MODEL_GATEWAY_BASE_URL'].rstrip('/')+'/v1/browser/text',data=json.dumps(body).encode(),headers={'Authorization':'Bearer '+os.environ['MODEL_GATEWAY_TOKEN'],'Content-Type':'application/json'})
        for attempt in range(3):
            try:
                with self.meter.open(req,timeout=25) as res:result=json.load(res)
                break
            except OSError as error:
                status=getattr(error,'code',None)
                if (status is None or status in RETRY_STATUS) and attempt < 2:
                    time.sleep(0.5 * 2 ** attempt)
                    continue
                raise
        decision=decode_action(json.loads(result['choices'][0]['message']['content']),targets)
        self.text=decision.get('text')
        usage=result.get('usage') or {}
        decision['usage']={'input_tokens':usage.get('prompt_tokens',0),'output_tokens':usage.get('completion_tokens',0)}
        return decision


def runner(agent,meter,model):
    def run(args,*,dispatch,guard):
        guard()
        if agent=='jev':
            client=DecisionClient(browser_service=True,opener=meter.open)
            helper=TextClient(opener=meter.open)
            decide=client.decide;write=helper.write_text
        else:
            client=ChatDecider(meter,model);decide=client.decide;write=lambda context:client.text
        def observe():guard();return dispatch({'action':'observe','args':{'compact':True}})
        return pursue(args['goal'],observe=observe,decide=decide,execute=dispatch,write_text=write,max_steps=10,max_decisions=10,return_errors=True)
    return run


def main():
    out=Path(os.environ.get('BENCH_OUTPUT','/out'));out.mkdir(parents=True,exist_ok=True)
    model=os.environ.get('BENCH_CHAT_MODEL','openai/gpt-4.1');rows=[]
    for repeat in (1,2):
        for index,task in enumerate(bench.TASKS):
            agents=('jev','llm') if (repeat+index)%2 else ('llm','jev')
            for agent in agents:
                meter=Meter();bench.run_pursuit=runner(agent,meter,model)
                directory=out/agent;directory.mkdir(exist_ok=True)
                row=bench.run('steel',task,repeat,directory)
                row.update(agent=agent,configured_model=os.environ.get('DECISION_MODEL') if agent=='jev' else model,model_calls=meter.calls)
                rows.append(row);(out/'results.json').write_text(json.dumps(rows,ensure_ascii=False,indent=2))
                print(json.dumps(row),flush=True)
                if row.get('interrupted') or not row['browser_stopped']:raise SystemExit('Interrupted or cleanup unconfirmed')
                if any(call.get('http_status')==402 for call in meter.calls):raise SystemExit('Model funding error HTTP 402; benchmark stopped')
if __name__=='__main__':
    def terminate(signum,frame):raise KeyboardInterrupt
    signal.signal(signal.SIGTERM,terminate);main()
