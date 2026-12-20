'use strict';
// Offline synthetic probe. The two large-case fixtures differ only at item.arguments.
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');
const root=path.resolve(process.env.AUDIT_READER||'tmp/a177');
const api=f=>require(path.join(root,'src',f));
const {initializeIndexRevisionState,materializeSessionWithLease}=api('index-revision-lease');
const codex=api('codex'),{materializeSessionForIndex}=api('source-adapters');
const {disposeProjectQueryStore}=api('project-query-store');
const {startHistoryServer}=api('history-server'),{runHistoryCli}=api('history-cli');
const thread='aaaaaaaa-0177-4177-8177-aaaaaaaaaaaa',turn='bbbbbbbb-0177-4177-8177-bbbbbbbbbbbb';
const env='synthetic-registration-scope',ns='mcp__106cd32d0170__notes';
const event=(type,fields)=>({type:'event_msg',payload:{type,...fields}});
const response=(type,fields,metadata)=>({type:'response_item',payload:{type,...fields},...(metadata?{metadata}:{})});
const call=(name,args,namespace=ns,id='one')=>response('function_call',{call_id:id,namespace,name,arguments:JSON.stringify(args)});
const output=(body,id='one')=>response('function_call_output',{call_id:id,output:body});
const typed=(item,stamp={})=>event('item_completed',{thread_id:thread,turn_id:turn,completed_at_ms:1795478412000,item,...stamp});
const checkpoint={input_tokens:50,cached_input_tokens:5,output_tokens:9,reasoning_output_tokens:1,total_tokens:59};
const usage={thread_id:thread,session_id:thread,turn_id:turn,root_turn_id:turn,response_id:'parent-marker',model:'main-fixture',usage:checkpoint,
  thread_token_usage:checkpoint,turn_token_usage:checkpoint};
const count=event('token_count',{info:{total_token_usage:checkpoint,last_token_usage:checkpoint,last_usage_includes_reasoning:false,model_context_window:64000},rate_limits:null});
const guard=(id,incomplete=false)=>event('raw_response_completed',{response_id:id,guardian:{model:'review-fixture',parent_turn_id:turn,incomplete_error:incomplete},token_usage:{...checkpoint,input_tokens:17,total_tokens:26},usage_metadata:null});
const marker='terminal-evidence-177';
function mcp(which){
  const large={data:'界\n"\\'};
  large.data+='x'.repeat(262145-Buffer.byteLength(JSON.stringify(large)));
  assert.equal(Buffer.byteLength(JSON.stringify(large)),262145);
  const request=which==='null'?null:['full','over','overNoOutput','overExact','wrongEnv','overForeign','overDuplicate','overCross','overOtherTool','overConflict','overLate'].includes(which)?large:{data:'abc'};
  if(which==='overExact')request.data=request.data.slice(0,-1);
  const dropped=['over','overNoOutput','overExact','wrongEnv','overForeign','overDuplicate','overCross','overOtherTool','overConflict','overLate','smallNull','null','orphan'].includes(which);
  const args=which==='conflict'?{data:'def'}:dropped?null:request;
  const registration=['local','legacy','legacyErr'].includes(which)?'mcp__notes':ns;
  const invocation={server:'notes',tool:'echo',arguments:args};
  const terminal={type:'McpToolCall',id:'one',server:'notes',tool:which==='overOtherTool'?'write':'echo',
    ...(['flat','local'].includes(which)?{}:{environmentId:which==='wrongEnv'?'foreign':env}),arguments:args,status:'failed',
    duration:{secs:1,nanos:250000000},result:{content:[{type:'text',text:marker}],isError:true}};
  const req=which==='flat'?call('mcp__notes__echo',request,'functions'):call('echo',request,registration);
  const receipt=output('receipt-evidence-177');
  const end=typed(terminal,which==='overForeign'?{thread_id:'foreign'}:{});
  const legacy=event('mcp_tool_call_end',{call_id:'one',invocation,duration:{secs:1,nanos:250000000},
    result:which==='legacyErr'?{Err:marker}:{Ok:terminal.result}});
  if(which.startsWith('legacy'))return [req,legacy,receipt];
  if(which==='orphan')return [end];
  if(which==='flatWrong')return [call('mcp__notes__echo',request,'functions'),end,receipt];
  if(which==='wrongServer')return [req,typed({...terminal,server:'other'}),receipt];
  if(which==='before')return [end,req,receipt];
  if(which==='missingArgs'){delete terminal.arguments;return [req,end,receipt];}
  if(which==='overCross')return [req,event('task_complete',{turn_id:turn}),event('task_started',{turn_id:'next'}),typed(terminal,{turn_id:'next'}),receipt];
  if(which==='overLate')return [req,end,event('task_complete',{turn_id:turn}),event('task_started',{turn_id:'next'}),receipt];
  if(which==='overDuplicate')return [req,req,end,receipt];
  if(which==='overConflict')return [req,end,typed({...terminal,arguments:large,status:'completed',result:{content:[]}}),receipt];
  return [req,end,...(which==='overNoOutput'?[]:[receipt])];
}
function cases(name){
  const collab='collaboration',target='helper';
  const stop=call('stop_agent',{target},collab);
  const activity=typed({type:'SubAgentActivity',kind:'interrupted',id:'one',agent_thread_id:'cccccccc-0177-4177-8177-cccccccccccc',agent_path:'/root/helper'});
  const tool={type:'function',name:'lookup',description:'fixture',inputSchema:{type:'object'},outputSchema:{type:'object',description:'schema-marker'}};
  const script=response('custom_tool_call',{call_id:'one',name:'exec',input:'text(await tools.lookup({data:"x"}))'});
  const run=(body,extra={})=>response('custom_tool_call_output',{call_id:'one',output:[{type:'input_text',text:body}],...extra});
  const metadata={tool_calls_complete:true,executed_tool_calls:[{name:'lookup',arguments:{_codex_executed_tool_call_truncated:{original_bytes:70000,max_bytes:65536}}}]};
  const context={type:'turn_context',payload:{turn_id:turn,root_turn_id:turn,model:'main-fixture',multi_agent_version:'v3'}};
  const additional=response('function_call_output',{id:'fco_1',name:'automation_run',namespace:'agent',output:'scheduled-marker',
    internal_chat_message_metadata_passthrough:{turn_id:turn}},{additional_context_tool_output:true,client_authored:false});
  const saved=(id,prompt='scheduled-marker',turn_id=turn)=>typed({type:'FunctionCallOutput',id,name:'automation_run',namespace:'agent',output:prompt},{turn_id});
  const world={type:'world_state',payload:{}};
  const next=[event('task_complete',{turn_id:turn}),event('task_started',{turn_id:'second'})];
  switch(name){
    case 'goalNamespace':case 'goalOriginal':case 'goalForeign':
      return [call('get_goal',{},name==='goalNamespace'?'goals':name==='goalForeign'?ns:'functions'),
        output(JSON.stringify({goal:{objective:'objective-marker',status:'active'}}))];
    case 'permissionNamespace':case 'permissionOriginal':
      return [call('request_permissions',{reason:'permissions-marker',permissions:{}},name==='permissionNamespace'?'permissions':'functions'),
        output(JSON.stringify({permissions:{},scope:'turn'}))];
    case 'autoBase':return [additional];
    case 'autoDouble':return [additional,world,saved('fresh')];
    case 'autoDifferent':return [additional,world,saved('fresh','another-marker')];
    case 'autoCross':return [additional,...next,saved('fresh','scheduled-marker','second')];
    case 'autoId':return [additional,world,saved('fco_1')];
    case 'autoMultiple':return [additional,structuredClone(additional),world,saved('fresh')];
    case 'autoRepeat':return [additional,world,saved('fresh'),...next,saved('new','scheduled-marker','second')];
    case 'stop':return [context,stop,activity,output('')];
    case 'v2':return [call('interrupt_agent',{target},collab),activity,output('{"previous_status":"running"}')];
    case 'close':return [call('close_agent',{target},collab),output('worker-result')];
    case 'badStop':return [stop,output('target not found')];
    case 'fakeStop':return [call('stop_agent',{target},ns),output('unrelated')];
    case 'send':return [call('send_message',{target,message:'report-marker'},collab),output('queued')];
    case 'mail':return [{type:'inter_agent_communication_metadata',payload:{trigger_turn:true}},response('agent_message',{author:'/root/helper',recipient:'/root',content:[{type:'input_text',text:'report-marker'}]})];
    case 'encryptedMail':return [{type:'inter_agent_communication_metadata',payload:{trigger_turn:true}},response('agent_message',{author:'/root/helper',recipient:'/root',content:[{type:'input_text',text:'ordinary-header'},{type:'encrypted_content',encrypted_content:'opaque-marker'}]})];
    case 'scheduled':return [typed({type:'FunctionCallOutput',id:'automation',name:'automation_run',namespace:'agent',output:'scheduled-marker'})];
    case 'client':return [event('task_started',{turn_id:'native',client_turn_id:'caller',root_turn_id:'root',turn_attribution:{turn_id:'native',client_turn_id:'caller',parent_turn_id:'parent',root_turn_id:'root'}}),
      event('turn_aborted',{turn_id:'native',client_turn_id:'caller',root_turn_id:'root',reason:'interrupted'})];
    case 'usage':return [context,count,{type:'token_usage_record',payload:usage},guard('review-marker'),guard('incomplete-marker',true),
      {type:'compacted',payload:{message:'compressed',latest_token_usage_record:usage}},event('task_complete',{turn_id:turn,root_turn_id:turn,client_turn_id:'fixture-client'})];
    case 'usagePlain':return [context,count,{type:'token_usage_record',payload:usage}];
    case 'lateGuard':return [event('task_complete',{turn_id:turn}),event('task_started',{turn_id:'next'}),script,guard('review-marker'),run('Script completed\nOutput:\nfixture')];
    case 'settings':return [context,event('thread_settings_applied',{thread_id:thread,thread_settings:{model:'fixture',spawn_environment_ids:[],spawn_service_tier_override:{inherited_service_tier:'inherited-marker'},service_tier:'flex'}})];
    case 'catalog':return [{type:'dynamic_tools_updated',payload:{thread_id:thread,tools:[tool]}},{type:'dynamic_tools_updated',payload:{thread_id:thread,tools:[]}}];
    case 'recovery':case 'otherCell':return [script,run('Script running with cell ID g2:13\nOutput:\n',{internal_chat_message_metadata_passthrough:metadata}),
      call('wait',{cell_id:name==='recovery'?'g2:13':'g3:13'},'functions','two'),output('Script completed\nOutput:\nreturned-marker','two')];
    case 'attachments':return [response('message',{role:'user',content:[{type:'input_text',text:'caption-marker'},{type:'input_audio',file_id:'file-fixture'}]},
      {file_audio_transcripts:{'file-fixture':'transcript-marker'},retain_in_children:false,retain_across_windows:true}),
      typed({type:'Extension',kind:'image_gen.generation',id:'generation',status:'completed',fileId:'file-image',imageMetadata:{a:'image-marker'}})];
    case 'unknown':return [event('future_fixture',{text:'fixture-unknown'}),{type:'future_fixture',payload:{value:'fixture-unknown'}}];
    default:return mcp(name);
  }
}
const names='goalNamespace goalOriginal goalForeign permissionNamespace permissionOriginal client autoBase autoDouble autoDifferent autoCross autoId autoMultiple autoRepeat full over flat flatWrong wrongServer before missingArgs scheduled encryptedMail settings overNoOutput overExact wrongEnv overForeign overDuplicate overCross overOtherTool overConflict overLate null smallNull conflict orphan local legacy legacyErr stop v2 close badStop fakeStop send mail usage usagePlain lateGuard catalog recovery otherCell attachments unknown'.split(' ');
function fixture(home,name){
  return [{type:'session_meta',payload:{id:thread,cwd:home,history_mode:name.startsWith('legacy')?'legacy':'paginated'}},
    event('task_started',{turn_id:turn,root_turn_id:turn,...(name==='usage'?{client_turn_id:'fixture-client'}:{})}),...cases(name)]
    .map((r,i)=>({timestamp:new Date(Date.UTC(2026,11,12,12,0,i)).toISOString(),...(!name.startsWith('legacy')?{ordinal:i}:{}),...r}));
}
const queries=name=>name.startsWith('goal')?['objective-marker']:name.startsWith('permission')?['permissions-marker']:name.startsWith('auto')?['scheduled-marker','another-marker']:({
  stop:['stop_agent','helper'],v2:['interrupt_agent','helper'],badStop:['target not found'],close:['close_agent'],send:['report-marker'],mail:['report-marker'],
  client:['caller'],scheduled:['scheduled-marker'],encryptedMail:['opaque-marker','ordinary-header'],settings:['inherited-marker','flex'],usage:['parent-marker','review-marker','incomplete-marker','fixture-client'],usagePlain:['parent-marker'],lateGuard:['review-marker'],
  recovery:['returned-marker','lookup'],otherCell:['returned-marker'],catalog:['schema-marker'],attachments:['caption-marker','transcript-marker','image-marker'],unknown:['fixture-unknown']
}[name]||[marker,'receipt-evidence-177']);
async function inspect(index,s,rows,name){
  const raw=s.rawEvents;
  if(name==='client'){
    const fact=api('codex-turn-lineage').extractTurnLineageFact(rows[2]);
    assert.equal(fact.turnId,'native');assert.equal(fact.parent,'parent');assert.deepEqual(fact.roots,['root']);
  }
  assert.equal(raw.length,rows.length);
  const checked=[];
  for(let i=0;i<rows.length;i++){
    const row=await codex.readIndexedCodexRawRecord(index,s,raw[i]);
    assert.deepEqual(row.parsed,rows[i]);
    checked.push(s.logicalEvents.filter(e=>e.rawRefs.some(ref=>ref.line===i+1)).length);
  }
  const events=[];const fold=api('folding');
  for(const e of s.logicalEvents){
    if(e.rawRefs.every(r=>r.line<3))continue;
    const detail=await codex.buildHydratedEventDetail(index,s,e.id,e.layer);
    assert.ok(detail);
    const d=JSON.stringify(detail);
    const nav=api('shared/collaboration-navigation').collaborationNavigation(index,s,detail,1);
    const links=(nav.timelineSections||[]).flatMap(sec=>(sec.targetLinks||[]).map(x=>x.status));
    events.push({...(e.layer==='main'?{fold:Object.fromEntries(fold.foldingProfiles.map(p=>[p.id,fold.displayStateFromRules(e,p.rules)]))}:{}),layer:e.layer,kind:e.kind,status:e.status,turn:e.turnId===turn?'first':e.turnId==='next'?'next':e.turnId==='native'?'native':e.turnId?'other':'unset',
      lines:e.rawRefs.map(x=>x.line),...(links.length?{links}:{}),detail:queries(name).filter(q=>d.includes(q)),...(e.codeModeOperation?{phases:e.codeModeOperation.phases.length}:{} )});
  }
  const hits={};
  for(const q of queries(name))hits[q]=['main','protocol','raw'].map(layer=>codex.getTimeline(index,s,{layer,q,limit:100}).searchEventCount);
  return {tools:s.counts.toolCalls,checked,events,hits};
}
async function cli(options,name){
  const server=await startHistoryServer({source:'codex',repo:options.repoRoot,codexHome:options.codexHome,port:0});
  try{
    async function run(op,args=[]){
      let data='';
      const code=await runHistoryCli([op,'--endpoint',server.endpoint,...args],{stdout:{write(x){data+=x;}}});
      assert.equal(code,0,data.slice(0,100));return JSON.parse(data);
    }
    const status=await run('status'),context=['--context',status.contextRef],answers=[];
    for(const layer of ['main','protocol','raw']){
      const query=queries(name)[0];
      const r=await run('search',[...context,'--layer',layer,'--query',query,'--limit','10','--presentation','full']);
      let readable=0;
      for(const it of r.items){
        let offset=0,value='';
        for(let page=0;page<128;page++){
          const read=await run('read',[...context,'--ref',it.ref,'--parts',layer==='raw'?'raw':'projection','--offset',String(offset),'--length','10000']);
          const part=read.items[0].parts[0];value+=part.text;
          if(part.nextOffset==null||value.includes(query))break;
          assert.ok(part.nextOffset>offset);offset=part.nextOffset;
        }
        if(value.includes(query))readable++;
      }
      const filter=layer==='main'&&['stop','v2'].includes(name)?(await run('search',[...context,'--layer',layer,'--tool',query,'--limit','10','--presentation','full'])).items.length:undefined;
      const included=await run('search',[...context,'--layer',layer,'--retrieval-artifacts','include','--query',query,'--limit','10','--presentation','full']);
      answers.push({layer,filter,included:included.items.length,hits:r.items.map(x=>[x.kind,x.status]),readable});
    }
    return answers;
  }finally{await server.close();}
}
async function probe(name){
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'fixture177-')),indexes=[];
  try{
    const opts={codexHome:home,repoRoot:home};
    const rows=fixture(home,name);
    await fs.mkdir(path.join(home,'sessions'));
    await fs.writeFile(path.join(home,'sessions','rollout-'+thread+'.jsonl'),rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
    let summary;const cache=[];
    for(const [mode,build] of [['resident',codex.__testOnly.buildUncompactedIndexForDetailTests],['compact',codex.buildIndex],
        ['cold',codex.buildSourceBackedIndex],['warm',codex.buildSourceBackedIndex]]){
      const index=await build({...opts,cacheObservationForTests:true,previousIndex:mode==='warm'?indexes.at(-1):null});
      indexes.push(index);
      const item=index.sessionsById.get(thread);assert.ok(item);
      let s=item;
      if(mode==='cold')s=await materializeSessionForIndex(index,item);
      if(mode==='warm'){
        let calls=0;
        const {revisionLease:lease}=initializeIndexRevisionState({index});
        const get=()=>materializeSessionWithLease(lease,item,null,({index,indexRevision,signal})=>{
          calls++;return materializeSessionForIndex(index,item,{indexRevision,signal});
        });
        const first=await get();s=await get();
        assert.equal(s,first);assert.equal(calls,1);assert.equal(lease.materializedSessionOwner.metrics.hits,1);
      }
      const data=await inspect(index,s,rows,name);
      if(summary)assert.deepEqual(data,summary,name+' '+mode);
      summary=data;
      if(mode==='warm')assert.equal(index.totals.reusedFileCount,1);
      cache.push(s.logicalEvents.filter(e=>e.cacheObservation).map(e=>e.rawRefs.map(r=>r.line)));
    }
    if(name==='full')assert.deepEqual(summary.hits[marker],[1,0,1]);
    if(['over','local','overNoOutput','wrongEnv','before','overOtherTool','smallNull','conflict'].includes(name))assert.deepEqual(summary.hits[marker],[0,1,1]);
    if(['legacy','legacyErr'].includes(name))assert.equal(summary.events[0].status,'success');
    if(name==='autoDouble')assert.deepEqual(summary.hits['scheduled-marker'],[2,0,2]);
    if(name==='usage')for(const path of cache)assert.deepEqual(path,[[4]]);
    if(name==='recovery')assert.deepEqual(summary.events.map(e=>e.lines),[[3,4,5,6]]);
    if(name==='otherCell')assert.deepEqual(summary.events.map(e=>e.lines),[[3,4],[5,6]]);
    const history=['goalNamespace','permissionNamespace','autoBase','autoDouble','autoRepeat','full','over','legacy','local','stop','v2','scheduled','usage','mail','recovery','overNoOutput'].includes(name)?await cli(opts,name):undefined;
    return {...summary,cache,history,reused:1,leaseHit:1};
  }finally{
    for(const index of indexes)if(index.projectQueryStore)disposeProjectQueryStore(index.projectQueryStore);
    assert.equal(path.dirname(home),path.resolve(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('fixture177-'));
    await fs.rm(home,{recursive:true,force:true});
  }
}
module.exports={fixture,thread,marker,probe};
if(require.main===module)(async()=>{
  const out={};
  for(const name of process.argv.length>2?process.argv.slice(2):names){
    out[name]=await probe(name);
  }
  console.log(JSON.stringify(out,null,2));
})().catch(e=>{console.error(e.stack.slice(0,550));process.exitCode=1;});
