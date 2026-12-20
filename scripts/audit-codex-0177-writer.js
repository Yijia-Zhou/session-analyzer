'use strict';
// Native app-server, stdio fixture MCP, and loopback-only synthetic Responses.
// No external model. Each case gets a fresh home, cwd and model catalog.
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {spawn,execFileSync}=require('node:child_process');
const http=require('node:http'), {createInterface}=require('node:readline');
const assert=require('node:assert/strict'), crypto=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const bytes=s=>Buffer.byteLength(s);
const size=o=>bytes(JSON.stringify(o));
const schema={type:'object',properties:{data:{type:'string'}},required:['data'],additionalProperties:false};
function stdio(){
  createInterface({input:process.stdin}).on('line',line=>{
    const r=JSON.parse(line);
    if(r.id==null)return;
    let result={},error;
    if(r.method==='initialize')result={protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1.0'}};
    if(r.method==='tools/list')result={tools:[{name:'echo',description:'synthetic',inputSchema:schema,annotations:{readOnlyHint:true}}]};
    if(r.method==='tools/call'){
      const s=r.params.arguments.data;
      result={content:[{type:'text',text:'fixture-mcp-return'}],isError:true};
      if(/^err/.test(s))error={code:-32000,message:'始'+'e'.repeat(+s.slice(3)-6)+'末'};
      if(/^result/.test(s)){
        const text='始末';
        result={content:[{type:'text',text}]};
        result.content[0].text='始'+'r'.repeat(+s.slice(6)-size(result))+'末';
      }
    }
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,...(error?{error}:{result})})+'\n');
  });
}
const arg=(n,seed)=>{
  const a={data:seed};
  a.data+='x'.repeat(n-size(a));
  assert.equal(size(a),n);return a;
};
const boundary=()=>['a','界🙂','\n"\\\t'].flatMap(seed=>[-1,0,1].map(i=>arg(262144+i,seed)));
const tool=(id,name,args,namespace)=>({type:'function_call',id:'fc_'+id,call_id:id,name,arguments:JSON.stringify(args),namespace});
const text=body=>({type:'message',role:'assistant',content:[{type:'output_text',text:body}]});
async function investigate(bin,v,mode,test,root){
  const home=path.join(root,'home'),repo=path.join(root,'project');
  fs.mkdirSync(home);fs.mkdirSync(repo);
  const temp=path.join(root,'temp');fs.mkdirSync(temp);
  const env={};
  for(const k of ['PATH','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','LANG'])if(process.env[k])env[k]=process.env[k];
  Object.assign(env,{HOME:root,USERPROFILE:root,CODEX_HOME:home,APPDATA:root,LOCALAPPDATA:root,TEMP:temp,TMP:temp,
    NO_PROXY:'localhost,127.0.0.1',ALL_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1'});
  assert.equal(execFileSync(bin,['--version'],{env,cwd:repo,encoding:'utf8'}).trim(),'codex-cli '+v);
  const result={v,mode,test,requests:0,features:[],dynamic:0};
  const reviewer=test.startsWith('guardian'),mcp=test.startsWith('mcp'),plugin=test==='mcpPlugin', code=test.startsWith('code'), agent=/^v[23]/.test(test);
  const version=test.startsWith('v3')?'v3':'v2';
  const args=boundary();
  let generated=0,rootId,workerSteps=0,parentSteps=0,turnInfo;
  let ns='mcp__'+crypto.createHash('sha1').update('local').digest('hex').slice(0,12)+'__audit';
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST'||!req.url.startsWith('/v1/responses')){res.writeHead(404);res.end();return;}
    const parts=[];for await(const b of req)parts.push(b);
    const body=Buffer.concat(parts).toString();
    const n=++result.requests;
    if(test==='steer'){
      (result.steerInRequest||=[]).push(body.includes('steer-sample'));
      if(n===2){
        await delay(100);
        try{
          await rpc('turn/steer',{threadId:turnInfo.threadId,expectedTurnId:turnInfo.id,input:[{type:'text',text:'steer-sample',text_elements:[]}]});
          result.steered=true;
        }catch{result.steered=false;}
      }
    }
    const names=[];
    try{
      for(const t of JSON.parse(body).tools||[]){
        const name=t.name||t.type;
        names.push(name);
        if(t.tools)names.push(...t.tools.map(s=>name+'.'+s.name));
        if(name.includes('audit'))ns=name;
      }
    }catch{result.encoded=true;}
    if(n===1)result.features=names.filter(x=>/echo|audit|spawn|stop_agent|close_agent|send_message|exec$|lookup|search/.test(x));
    let items=[];
    if(!rootId)rootId=req.headers.session_id;
    const isChild=agent&&((rootId&&req.headers.session_id!==rootId)||(!rootId&&!body.includes('fixture-start')&&body.includes('worker-fixture')));
    if(agent&&process.env.AUDIT_SYNTHETIC_DEBUG)console.error(n,!!rootId,isChild,body.includes('worker-fixture'),body.includes('fixture-start'));
    if(isChild)workerSteps++;else parentSteps++;
    if(mcp&&n===1){
      items=args.map((a,i)=>tool('arg'+i,'echo',a,ns));
      items.push(...[65535,65536,65537].map(b=>tool('result'+b,'echo',{data:'result'+b},ns)));
      items.push(...[100,65449,65450,65451,65537].map(b=>tool('err'+b,'echo',{data:'err'+b},ns)));
    }else if(test==='v3fail'&&n===1){
      items=[tool('stop','stop_agent',{target:'missing'},'collaboration')];
    }else if(test==='v3close'&&n===1){
      items=[tool('close','close_agent',{target:'missing'},'collaboration')];
    }else if(test.startsWith('v3settings')&&n===1){
      items=[tool('spawn','spawn_agent',{task_name:'helper',message:'worker-fixture',fork_turns:'none',environment_ids:[],...(test==='v3settingsEnv'?{}:{service_tier:test==='v3settingsOk'?'flex':'fast'})},'collaboration')];
    }else if((reviewer||test.startsWith('decline'))&&n===1){
      items=[tool('declined-command','exec_command',{cmd:'echo fixture',sandbox_permissions:'require_escalated',justification:'Synthetic no-op'},'functions')];
    }else if(agent&&test!=='v3fail'&&test!=='v3close'&&n===1){
      items=[tool('spawn','spawn_agent',{task_name:'helper',message:'worker-fixture',fork_turns:'none'},'collaboration')];
    }else if(test==='v3mail'||test==='v2mail'){
      if(!isChild&&parentSteps===2){
        await delay(1450);
        items=[tool('wake','send_message',{target:'helper',message:'fixture-wake'},'collaboration')];
      }else if(isChild&&body.includes('fixture-wake')&&workerSteps===2){
        items=[tool('report','send_message',{target:'/root',message:'fixture-report'},'collaboration')];
      }else if(isChild&&workerSteps===3){
        items=[tool('self','stop_agent',{target:'/root/helper'},'collaboration')];
      }else if(!isChild)await delay(1200);
    }else if(['v2','v3'].includes(test)&&!isChild&&parentSteps===2){
      items=[tool('stop',test==='v3'?'stop_agent':'interrupt_agent',{target:'helper'},'collaboration')];
    }else if((test==='dynamic'||test==='steer')&&n===1){
      items=[tool('direct','lookup',{data:'value'})];
    }else if(code&&n===1){
      items=[{type:'custom_tool_call',id:'ct_code',call_id:'code',name:'exec',input:test==='codeWait'?'await yield_control(); text(await tools.lookup({data:"value"}))':test==='codeSilent'?'await tools.lookup({data:"value"})':'text(await tools.lookup({data:"value"}))'}];
    }
    if(test==='codeWait'&&n===2){
      const cell=/Script running with cell ID ((?:g[0-9]+:)?[0-9]+)/.exec(body)?.[1];
      if(cell)items=[tool('wait','wait',{cell_id:cell})];
    }
    if(reviewer&&n===2)items=[text(JSON.stringify({outcome:'deny',risk_level:'high',user_authorization:'low',rationale:'Synthetic denial'}))];
    if(!items.length)items=[text('fixture-finished')];
    const rid='resp_'+n;
    const events=[{type:'response.created',response:{id:rid}}];
    for(const item of items){
      if(!item.id)item.id='msg_'+(++generated);
      events.push({type:'response.output_item.added',output_index:events.length>>1,item},
        {type:'response.output_item.done',output_index:events.length>>1,item});
    }
    events.push({type:'response.completed',response:{id:rid,status:'completed',output:items,usage:{input_tokens:25,output_tokens:3,total_tokens:28}}});
    if(test==='steer'&&n===1)events.at(-1).response.usage={input_tokens:30000,output_tokens:3,total_tokens:30003};
    if(test==='guardianIncomplete'&&n===2){
      const last=events.at(-1);
      last.type='response.incomplete';last.response.status='incomplete';last.response.incomplete_details={reason:'max_output_tokens'};
    }
    const output=events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join('');
    res.writeHead(200,{'Content-Type':'text/event-stream','Content-Length':bytes(output)});res.end(output);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const catalog=path.join(root,'catalog.json');
  const model={slug:'fixture',display_name:'fixture',supported_reasoning_levels:[],shell_type:'unified_exec',visibility:'list',
    supported_in_api:true,priority:1,support_verbosity:false,truncation_policy:{mode:'tokens',limit:10000},
    ...(test==='v3settingsOk'?{service_tiers:[{id:'flex',name:'Flex',description:'fixture'}]}:{}),experimental_supported_tools:[],context_window:1000000,base_instructions:'fixture',multi_agent_version:version,
    tool_mode:code?'code_mode':'direct'};
  if(plugin){
    const base=path.join(home,'plugins/cache/test/audit/local');
    fs.mkdirSync(path.join(base,'.codex-plugin'),{recursive:true});
    fs.writeFileSync(path.join(base,'.codex-plugin/plugin.json'),JSON.stringify({name:'audit',description:'synthetic'}));
    fs.writeFileSync(path.join(base,'.mcp.json'),JSON.stringify({mcpServers:{audit:{command:process.execPath,args:[__filename,'--stdio-fixture'],required:true}}}));
  }
  fs.writeFileSync(catalog,JSON.stringify({models:[model]}));
  fs.writeFileSync(path.join(home,'config.toml'),[
    'model = "fixture"',...(test==='steer'?['model_auto_compact_token_limit = 20000']:[]),'model_provider = "lab"','model_catalog_json = '+JSON.stringify(catalog),'check_for_update_on_startup = false',
    '[analytics]','enabled = false','[feedback]','enabled = false','[features]',test.startsWith('v3settings')&&test!=='v3settings'?'multi_agent_v2 = {enabled=true, expose_spawn_agent_environment_ids=true, expose_spawn_agent_service_tier=true}':'multi_agent_v2 = true',
    'multi_environment_mcp = true',...(plugin?['plugins = true']:[]),...(reviewer?['guardian_approval = true']:[]),'[model_providers.lab]','name = "lab"','wire_api = "responses"',
    'base_url = "http://127.0.0.1:'+server.address().port+'/v1"','request_max_retries = 0','stream_max_retries = 0',
    ...(plugin?['[plugins."audit@test"]','enabled = true']:mcp?['[mcp_servers.audit]','command = '+JSON.stringify(process.execPath),'args = '+JSON.stringify([__filename,'--stdio-fixture']),'required = true']:[])
  ].join('\n'));
  let proc;
  function start(){
    proc=spawn(bin,['app-server','--stdio'],{env,cwd:repo,windowsHide:true,stdio:['pipe','pipe','pipe']});
  proc.stderr.on('data',b=>{if(errors.length<10)errors.push(b.toString().slice(0,800));});
  createInterface({input:proc.stdout}).on('line',line=>{
    const r=JSON.parse(line);
    if(r.method&&r.id!=null){
      if(r.method==='item/commandExecution/requestApproval'){
        result.declined=true;send({id:r.id,result:{decision:'decline'}});
      }else if(r.method==='item/tool/call'){
        result.dynamic++;
        send({id:r.id,result:test==='codeError'?{success:false,errorMessage:'fixture-error'}:code?{success:true,structuredContent:{data:'fixture-structured'}}:
          {success:false,contentItems:[{type:'inputText',text:'fixture-failure'}]}});
      }else send({id:r.id,error:{code:-32601,message:'not supported'}});
    }else if(r.id!=null||r.method==='turn/completed'||r.method==='thread/closed')inbox.push(r);
  });
  }
  const inbox=[],errors=[];
  const send=x=>proc.stdin.write(JSON.stringify(x)+'\n');
  start();
  let serial=0;
  async function wait(fn,op){
    for(let i=0;i<1200;i++){
      const index=inbox.findIndex(fn);
      if(index!==-1)return inbox.splice(index,1)[0];
      if(proc.exitCode!==null)break;
      await delay(25);
    }
    if(process.env.AUDIT_SYNTHETIC_DEBUG)console.error('synthetic stderr entries',errors.length);
    throw Error(op+' timeout');
  }
  async function rpc(method,params){
    const id=++serial;send({id,method,params});
    const r=await wait(x=>x.id===id,method);
    if(r.error){
      if(process.env.AUDIT_SYNTHETIC_DEBUG)console.error(r.error.message.slice(0,350));
      throw Error(method+' '+r.error.code);
    }
    return r.result;
  }
  async function initialize(){
    await rpc('initialize',{clientInfo:{name:'audit_fixture',version:'1'},capabilities:{experimentalApi:true}});
    send({method:'initialized'});
  }
  async function close(){
    proc.stdin.end();
    for(let i=0;i<80&&proc.exitCode===null;i++)await delay(50);
    if(proc.exitCode===null)proc.kill();
  }
  try{
    await initialize();
    const t=await rpc('thread/start',{historyMode:mode,ephemeral:false,cwd:repo,sandbox:'read-only',approvalPolicy:test==='declineReview'||reviewer?'on-request':'never',...(reviewer?{approvalsReviewer:'auto_review'}:{}),
      ...((code||test==='dynamic'||test==='steer')?{dynamicTools:[{type:'function',name:'lookup',description:'fixture',inputSchema:schema,...(code?{outputSchema:schema}:{})}]}:{})});
    const threadId=t.thread.id;
    if(test.startsWith('automation')){
      await rpc('turn/start',{threadId,input:[],turnTrigger:'automation_cron_scheduled',
        additionalContext:{automation_run:{name:'automation_run',kind:'untrusted',value:'scheduled-marker'}}});
     }else {
      const started=await rpc('turn/start',{threadId,clientTurnId:'fixture-client',input:[{type:'text',text:'fixture-start',text_elements:[]}]});
      turnInfo={threadId,id:started.turn.id};
    }
    const done=await wait(r=>r.method==='turn/completed'&&r.params.threadId===threadId,'turn');
    result.turn=done.params.turn.status;assert.equal(result.turn,'completed');
    if(test==='automationRepeat'){
      await rpc('turn/start',{threadId,input:[],turnTrigger:'automation_cron_scheduled',
        additionalContext:{automation_run:{name:'automation_run',kind:'untrusted',value:'scheduled-marker'}}});
      await wait(r=>r.method==='turn/completed'&&r.params.threadId===threadId,'second');
    }
    if(test==='compact'){
      await rpc('thread/compact/start',{threadId});
      await wait(r=>r.method==='turn/completed'&&r.params.threadId===threadId,'compact');
      await close();inbox.length=0;start();await initialize();
      const resumed=await rpc('thread/resume',{threadId,excludeTurns:true});
      assert.equal(threadId,resumed.thread.id);
      await rpc('turn/start',{threadId,input:[{type:'text',text:'fixture-resume',text_elements:[]}]});
      await wait(r=>r.method==='turn/completed'&&r.params.threadId===threadId,'resume');
    }
    await delay(300);
  }finally{
    await close();
    server.closeAllConnections();server.close();
  }
  const dir=path.join(home,'sessions');
  const files=fs.readdirSync(dir,{recursive:true}).filter(f=>f.endsWith('.jsonl'));
  result.files=files.length;
  const rows=files.flatMap(f=>fs.readFileSync(path.join(dir,f),'utf8').trim().split('\n').map(r=>JSON.parse(r)));
  const calls=rows.map(r=>r.payload).filter(p=>p.type==='function_call'||p.type==='custom_tool_call');
  const outputs=rows.map(r=>r.payload).filter(p=>p.type==='function_call_output'||p.type==='custom_tool_call_output');
  const items=rows.map(r=>r.payload.item).filter(Boolean);
  result.callCount=calls.length;
  result.items=items.map(i=>i.type);
  result.modeRecorded=rows[0]?.payload?.history_mode;
  result.client=rows.filter(r=>r.payload.client_turn_id==='fixture-client').length;
  result.models=rows.filter(r=>r.type==='token_usage_record'&&r.payload.model==='fixture').length;
  result.agentVersion=rows.find(r=>r.type==='turn_context')?.payload.multi_agent_version;
  result.outputCount=outputs.length;
  if(process.env.AUDIT_SYNTHETIC_DEBUG&&agent)console.error(rows.filter(r=>r.payload.type==='agent_message'&&r.type==='response_item').map(r=>JSON.stringify(r.payload).slice(0,320)));
  if(process.env.AUDIT_SYNTHETIC_DEBUG)console.error(outputs.slice(0,4).map(p=>[p.call_id,JSON.stringify(p.output).slice(0,170)]),result.features);
  result.control=outputs.map(p=>typeof p.output!=='string'?'parts':p.output===''?'empty':/is disabled/.test(p.output)?'disabled':/not found/.test(p.output)?'notFound':/unsupported call/.test(p.output)?'unsupported':/unavailable for model/.test(p.output)?'tierUnavailable':/reject command/.test(p.output)?'policyRejected':'text');
  if(test==='compact'){
    result.checkpoints=rows.filter(r=>r.type==='compacted').map(r=>r.payload.latest_token_usage_record?.thread_token_usage.total_tokens);
    result.totals=rows.filter(r=>r.type==='token_usage_record').map(r=>r.payload.thread_token_usage.total_tokens);
  }
  if(reviewer){
    const g=rows.filter(r=>r.payload.guardian);
    const u=rows.filter(r=>r.type==='token_usage_record');
    result.guardian={count:g.length,incomplete:g.filter(r=>r.payload.guardian.incomplete_error).length,
      parentMatch:g.filter(r=>rows.some(x=>x.payload.type==='task_started'&&x.payload.turn_id===r.payload.guardian.parent_turn_id)).length,
      mirrors:g.filter(r=>u.some(x=>x.payload.response_id===r.payload.response_id)).length,
      totals:u.map(r=>r.payload.thread_token_usage.total_tokens),counts:rows.filter(r=>r.payload.type==='token_count').map(r=>r.payload.info?.total_token_usage?.total_tokens)};
  }
  if(test.startsWith('decline')||reviewer)result.commandStatus=items.filter(i=>i.type==='CommandExecution').map(i=>i.status);
  if(test.startsWith('v3settings'))result.settings=rows.filter(r=>r.payload.thread_settings).map(r=>Object.keys(r.payload.thread_settings).filter(k=>k.includes('spawn')||k.includes('tier')));
  if(mcp){
    result.original=args.map((a,i)=>calls.some(p=>p.call_id==='arg'+i&&p.arguments===JSON.stringify(a)));
    const typed=items.filter(i=>i.type==='McpToolCall');
    result.errorOverhead=bytes(typed.find(i=>i.id==='err100')?.error?.message||'')-100;
    result.scoped=typed.filter(i=>i.environmentId).length;
    result.sizes=typed.map(i=>[i.id,i.arguments===null?null:size(i.arguments),i.status,i.result?size(i.result):0,
      bytes(i.error?.message||''),i.error?.message.includes('MCP error truncated for persistence')||false]);
    const ends=rows.filter(r=>r.payload.type==='mcp_tool_call_end').map(r=>r.payload);
    result.legacyEnds=ends.length;
    if(ends.length){
      delete result.errorOverhead;
      result.legacyFailures=ends.filter(p=>p.result?.Ok?.isError===true||typeof p.result?.Err==='string').length;
      result.legacyKept=ends.filter(p=>size(p.invocation.arguments)>262144).length;
      result.legacyMaxError=Math.max(...ends.map(p=>bytes(p.result?.Err||'')));
      assert.equal(result.legacyFailures,14);assert.equal(result.legacyKept,3);
    }
    result.sizes.sort((a,b)=>a[0].localeCompare(b[0]));
    if(mode==='paginated'){
      const later=v==='0.177.4';assert.ok(result.original.every(Boolean));
      assert.equal(result.errorOverhead,86);
      const sizes=Object.fromEntries(result.sizes.map(([id,...tuple])=>[id,tuple]));
      args.forEach((a,i)=>assert.equal(sizes['arg'+i][0],later&&i%3===2?null:size(a)));
      for(const delta of [-1,0,1]){
        assert.equal(sizes['err'+(65450+delta)][3],65536+(later?Math.min(delta,0):delta));
        assert.equal(sizes['err'+(65450+delta)][4],later&&delta>0);
        assert.equal(sizes['result'+(65536+delta)][2],65536+Math.min(0,delta));
      }
    }
  }
  if(plugin&&mode==='paginated')assert.equal(result.scoped,17);
  if(test==='declineReview')assert.equal(result.declined,true);
  if(reviewer&&v==='0.177.4'){
    assert.equal(result.guardian.count,1);assert.equal(result.guardian.incomplete,Number(test==='guardianIncomplete'));
  }
  if(test==='v3mail')assert.ok(calls.some(p=>p.name==='stop_agent'));
  if(test==='v3settingsOk')assert.ok(result.settings.some(keys=>keys.includes('spawn_service_tier_override')));
  if(code||test==='dynamic')assert.equal(result.dynamic,1);
  const codex=require(path.resolve(process.env.AUDIT_READER||'tmp/a177','src/codex'));
  const index=await codex.__testOnly.buildUncompactedIndexForDetailTests({codexHome:home,repoRoot:repo,cacheObservationForTests:true});
  result.analyzer=[];
  for(const s of index.sessionsById.values()){
    const main=s.logicalEvents.filter(e=>e.layer==='main');
    const owners=main.filter(e=>e.rawRefs.some(ref=>calls.some(c=>s.rawEvents.find(r=>r.source.line===ref.line)?.parsed?.payload?.call_id===c.call_id)));
    if(test==='steer'){
      result.steerRows=s.rawEvents.filter(r=>JSON.stringify(r.parsed).includes('steer-sample')).map(r=>[r.recordType,r.payloadType,r.source.line]);
      result.compactLines=s.rawEvents.filter(r=>r.recordType==='compacted').map(r=>r.source.line);
      result.steerHits=['main','protocol','raw'].map(layer=>codex.getTimeline(index,s,{layer,q:'steer-sample',limit:100}).searchEventCount);
    }
    if(test.startsWith('automation')){
      result.sequence=s.rawEvents.map(r=>r.recordType+'.'+r.payloadType);
      result.automation=s.rawEvents.filter(r=>JSON.stringify(r.parsed).includes('scheduled-marker')).map(r=>{
        const p=r.parsed.payload;
        return {line:r.source.line,type:r.recordType,subtype:r.payloadType,fields:Object.keys(p),item:p.item?.type,
          hasStamp:!!p.internal_chat_message_metadata_passthrough?.turn_id,
          sameIdentity:!!p.item?.id&&outputs.some(out=>out.id===p.item.id),name:(p.item||p).name,namespace:(p.item||p).namespace,
          owner:s.logicalEvents.find(e=>e.rawRefs.some(x=>x.line===r.source.line))?.kind};
      });
      result.automationHits=['main','protocol','raw'].map(layer=>codex.getTimeline(index,s,{layer,q:'scheduled-marker',limit:100}).searchEventCount);
      if(process.env.AUDIT_SYNTHETIC_DEBUG)console.error(s.rawEvents.filter(r=>JSON.stringify(r.parsed).includes('scheduled-marker')).map(r=>JSON.stringify(r.parsed).slice(0,600)));
    }
    const samples=s.rawEvents.filter(r=>r.payloadType==='token_count').map(r=>{const i=r.parsed.payload.info;
      return [i?.last_token_usage?.total_tokens,i?.total_token_usage?.total_tokens];});
    result.analyzer.push({samples,cache:s.logicalEvents.filter(e=>e.cacheObservation).length,guardianCache:s.logicalEvents.filter(e=>e.cacheObservation&&e.rawRefs.some(ref=>s.rawEvents.find(r=>r.source.line===ref.line)?.parsed?.payload?.guardian)).length,tools:s.counts.toolCalls,parent:!!s.parentSessionId,main:main.length,
      reportSource:s.rawEvents.filter(r=>JSON.stringify(r.parsed).includes('fixture-report')).map(r=>[r.recordType,r.payloadType,r.source.line]),
      mailShapes:s.rawEvents.filter(r=>r.payloadType==='agent_message').map(r=>[r.source.line,r.parsed.payload.content?.map?.(x=>x.type),r.parsed.payload.content?.some?.(x=>x.text?.includes?.('fixture-report'))]),
      reportRaw:codex.getTimeline(index,s,{layer:'raw',q:'fixture-report',limit:100}).searchEventCount,
      reportMain:codex.getTimeline(index,s,{layer:'main',q:'fixture-report',limit:100}).searchEventCount,
      reportProtocol:codex.getTimeline(index,s,{layer:'protocol',q:'fixture-report',limit:100}).searchEventCount,
      types:main.map(e=>e.kind+':'+e.status),owners:owners.map(e=>[e.kind,e.status,e.rawRefs.length]),
      failures:main.filter(e=>e.status==='failed').length});
  }
  if(agent){
    result.work=workerSteps;
    result.settled=rows.filter(r=>r.payload.type==='task_complete').length;
    result.aborted=rows.filter(r=>r.payload.type==='turn_aborted').length;
    result.agentCalls=calls.map(p=>p.name);
    result.responses=outputs.map(p=>[p.call_id,p.output===''?'empty':typeof p.output]);
    result.messageRows=rows.filter(r=>r.payload.type==='agent_message'&&r.type==='response_item').length;
    result.activity=items.filter(i=>i.type==='SubAgentActivity').map(i=>[i.id.startsWith('subagent-')?'auto':i.id,i.kind]);
    result.empty=outputs.filter(i=>i.output==='').length;
    result.mail=rows.filter(r=>r.type==='inter_agent_communication_metadata').map(r=>r.payload.trigger_turn);
  }
  if(code||test==='dynamic'){
    result.schemaValues=rows.flatMap(r=>(r.payload.dynamic_tools||[]).map(t=>t.outputSchema===null?'null':typeof t.outputSchema));
    result.typed=items.filter(i=>i.type==='DynamicToolCall').map(i=>[i.status,i.success,i.content_items?.length,Object.keys(i).sort()]);
    result.recordKeys=['outputSchema','output_schema','structuredContent','errorMessage','executed_tool_calls','tool_calls_complete','fixture-structured','fixture-failure','fixture-error'].map(k=>[k,rows.filter(r=>JSON.stringify(r).includes(k)).map(r=>r.type+'.'+(r.payload.type||''))]);
  }
  assert.equal(result.modeRecorded,mode);
  const parent=result.analyzer.find(s=>!s.parent);
  assert.ok(parent);
  if(mcp){
    assert.equal(parent.tools,17);
    assert.equal(parent.failures,plugin?(mode==='paginated'&&v==='0.177.4'?11:14):0);
  }
  if(test==='steer'){
    assert.equal(result.steered,true);assert.equal(result.compactLines.length,1);
    assert.deepEqual(result.steerHits,[1,0,2]);
    assert.equal(result.steerInRequest.indexOf(true),v==='0.177.4'?2:3);
  }
  if(test.startsWith('automation')){
    const n=test==='automationRepeat'?3:v==='0.177.4'?2:1;
    assert.deepEqual(result.automationHits,[n,0,n]);
  }
  if(test==='v3')assert.ok(parent.types.includes('other_tool_call:completed'));
  if(test==='compact')assert.deepEqual(result.totals,[28,56,84]);
  if(reviewer){
    assert.equal(parent.guardianCache,0);
    assert.equal(result.guardian.count,v==='0.177.4'?1:0);
  }
  return result;
}
async function cleanup(dir,root){
  assert.ok(dir===root||dir.startsWith(root+path.sep));
  assert.equal(fs.realpathSync.native(dir),dir);
  for(const x of fs.readdirSync(dir,{withFileTypes:true})){
    const p=path.join(dir,x.name);
    if(x.isDirectory()&&!x.isSymbolicLink())await cleanup(p,root);
    else fs.unlinkSync(p);
  }
  for(let i=0;;i++){
    try{fs.rmdirSync(dir);break;}catch(e){if(i===8)throw e;await delay(200);}
  }
}
async function main(){
  const [bin,v,mode='paginated',test='mcp']=process.argv.slice(2);
  if(bin==='--matrix'){
    const reports=[];
    for(const [binary,version] of [[v,'0.172.0'],[mode,'0.177.4']]){
      for(const history of ['paginated','legacy']){
        const tasks=['mcp','mcpPlugin','dynamic','declineReview','guardian','automation'];
        if(history==='paginated')tasks.push('compact','steer');
        if(version==='0.177.4'){
          tasks.push('codeError','v3');
          if(history==='paginated')tasks.push('automationRepeat','v2','v3fail','v3close','v2mail','v3mail','v3settings','v3settingsOn','v3settingsOk','code','codeSilent','codeWait','decline','guardianIncomplete');
        }
        for(const t of tasks){
          try{
            const output=execFileSync(process.execPath,[__filename,binary,version,history,t],{encoding:'utf8',timeout:90000,windowsHide:true});
            reports.push(JSON.parse(output));
          }catch{throw Error('writer case failed '+[version,history,t].join(' '));}
        }
      }
    }
    return console.log(JSON.stringify(reports,null,2));
  }
  assert.ok(['0.172.0','0.177.4'].includes(v));
  const scratch=fs.realpathSync.native(os.tmpdir());
  const root=fs.mkdtempSync(path.join(scratch,'audit177-writer-'));
  try{console.log(JSON.stringify(await investigate(path.resolve(bin),v,mode,test,root)));}
  finally{
    assert.ok(path.dirname(root)===scratch&&path.basename(root).startsWith('audit177-writer-'));
    await cleanup(root,root);
  }
}
if(process.argv[2]==='--stdio-fixture')stdio();
else main().catch(e=>{console.error(e.message.slice(0,140));process.exitCode=1;});
