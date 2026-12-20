'use strict';
// Only fixed public labels and numeric leaves cross the worker boundary.
// Never feed the reader raw directories outside the independently screened set.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { isUtf8 } = require('node:buffer');
const { createHash } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { openDecodedStream } = require('../src/codex-rollout-storage');
const { nonblank, validRegistration, compatibleThread, responseOwnership } = require('./audit-codex-0177-identity');
const { fork } = require('node:child_process');
const MiB = 1024 ** 2;
const add = (o,k,n=1) => o[k]=(o[k]||0)+n;
const bag = () => Object.create(null);
const group = (o,k) => o[k] ||= bag();
const str = x => typeof x==='string' && x.length>0 && x.length<=512 ? x : null;
const shape = x => x===undefined?'absent':x===null?'null':Array.isArray(x)?'array':typeof x;
const pick = (x,set) => set.has(x)?x:'other';
const words = s=>new Set(s.split(/\s+/).filter(Boolean));
// Reuse the predecessor's static public vocabulary, never execute its scanner.
const vocabulary = fs.readFileSync(path.join(__dirname,'audit-codex-0172-corpus.js'),'utf8');
function extend(name,extra=''){
  const head='const '+name+' = wordSet(';
  const start=vocabulary.indexOf(head);
  if(start<0) throw Error();
  return words(vocabulary.slice(start+head.length+1,vocabulary.indexOf(');',start)-1)+' '+extra);
}
const top=extend('recordTypes'), sub=extend('payloadTypes','raw_response_completed permission_reply_error'),
  canonical=extend('itemTypes'), fields=extend('fields', 'client_turn_id guardian token_usage usage_metadata incomplete_error spawn_environment_grant spawn_environment_ids spawn_service_tier_override inherited_service_tier guardian_retention retain_in_children delivered_assistant_message_incomplete file_audio_transcripts inline_audio_transcripts omitted_tool_audio_transcripts guardian_mcp_handoff output_schema outputSchema structuredContent errorMessage image_metadata imageMetadata rejected_audio_file_ids error duration_ms environmentId linkId tool_calls_complete success promptWellbeingResults input_kind'),
  tools=words('spawn_agent close_agent stop_agent resume_agent send_message send_input wait_agent wait exec exec_command apply_patch functions.exec functions.wait list_agents followup_task interrupt_agent'),
  modes=words('paginated legacy'), sources=words('cli vscode exec app_server tui desktop'),
  watched=words('client_turn_id guardian token_usage usage_metadata incomplete_error spawn_environment_grant spawn_environment_ids spawn_service_tier_override inherited_service_tier guardian_retention retain_in_children delivered_assistant_message_incomplete delivered_assistant_message file_audio_transcripts inline_audio_transcripts omitted_tool_audio_transcripts guardian_mcp_handoff output_schema outputSchema structuredContent errorMessage image_metadata imageMetadata rejected_audio_file_ids environmentId environment_id executed_tool_calls tool_calls_complete arguments_truncated service_tier history_base attached_thread latest_token_usage_record promptWellbeingResults input_kind'),
  recurse=words('item info thread_settings settings metadata internal_chat_message_metadata_passthrough content executed_tool_calls resume_metadata latest_token_usage_record dynamic_tools tools guardian spawn_service_tier_override error turn_attribution input_source replacement_history_metadata');
const versions=new Set('172.0 173.0 174.0 175.0 176.0 176.1 177.0 177.1 177.2 177.3 177.4'.split(' ').map(v=>'0.'+v));
const band = v=>versions.has(v)?(v==='0.172.0'?'base':'target'):
  typeof v==='string'&&/^0\.\d{1,3}\.\d{1,3}$/.test(v)?(+v.split('.')[1]<172?'older':+v.split('.')[1]>177||/^0\.177\./.test(v)?'newer':'unknown'):'unknown';
const bucket = n=>n>32*MiB?'gt32M':n>8*MiB?'gt8M':n>MiB?'gt1M':n>256*1024?'gt256K':n>64*1024?'gt64K':'le64K';
const current = process.env.CODEX_THREAD_ID;
function source(p){
  const s=p?.source;
  return s?.subagent ? (s.subagent.thread_spawn?'spawn':s.subagent==='review'?'review':'otherSub') : pick(s,sources);
}
function unchanged(d){
  try {
    const s=fs.lstatSync(d.file,{bigint:true});
    return s.isFile() && ['dev','ino','mtimeNs','size'].every(k=>s[k]===d.stat[k])
      && fs.realpathSync.native(d.file)===d.file;
  }catch{return false;}
}
function inventory(home,stats){
  const list=[];
  function walk(dir,area,depth){
    try{
      if(depth>32 || !fs.lstatSync(dir).isDirectory() || fs.realpathSync.native(dir)!==dir){
        add(stats,'skippedDir');return;
      }
      for(const ent of fs.readdirSync(dir,{withFileTypes:true})){
        const file=path.join(dir,ent.name);
        if(ent.isSymbolicLink()){add(stats,'skippedLink');continue;}
        if(ent.isDirectory()){walk(file,area,depth+1);continue;}
        if(!ent.isFile() || !/\.jsonl(?:\.zst)?$/.test(ent.name))continue;
        try{
          const stat=fs.lstatSync(file,{bigint:true});
          if(!stat.isFile() || stat.nlink!==1n || fs.realpathSync.native(file)!==file){
            add(stats,'unsafe');continue;
          }
          list.push({file,stat,area,zst:file.endsWith('.zst'),bytes:Number(stat.size)});
        }catch{add(stats,'statError');}
      }
    }catch(e){add(stats,e.code==='ENOENT'?'missing':'directoryError');}
  }
  for(const area of ['sessions','archived_sessions'])walk(path.join(home,area),area,0);
  return list;
}
async function read(d,header,visit,limit=32*MiB){
  const t={bytes:0,lines:0,valid:0},stop=Error();
  if(!d.bytes){t.empty=1;return t;}
  let pieces=[],size=0;
  function consume(){
    if(++t.lines>250000){add(t,'cap');throw stop;}
    if(size>(header?MiB:limit))add(t,'long');
    else {
      const line=Buffer.concat(pieces);
      let obj;
      if(!isUtf8(line))add(t,'invalidUtf8');
      else {
        const text=line.toString('utf8');
        try{ obj=JSON.parse(text); }catch{add(t,'invalidJson');}
        if(shape(obj)==='object' && shape(obj.payload)==='object'){
          visit(obj,t.lines,size,text.length);t.valid++;
        }else if(obj!==undefined)add(t,'invalidShape');
      }
    }
    if(header)throw stop;
    pieces=[];size=0;
  }
  try{
    const handle=await fs.promises.open(d.file,'r');
    try{
      const s=await handle.stat({bigint:true});
      if(s.ino!==d.stat.ino || s.dev!==d.stat.dev || s.size<d.stat.size || fs.realpathSync.native(d.file)!==d.file)throw Error();
      // Read the checked handle and bounded prefix, without a decoded snapshot.
      // The rollout decoder validates every frame, including the final block at EOF.
      let compressedBytes=0;
      const input=openDecodedStream(d.file,{
        streamOptions:{fd:handle,autoClose:false,start:0,end:d.bytes-1},
        onCompressedChunk:chunk=>{compressedBytes+=chunk.length;},
      });
      await pipeline(input,async stream=>{
        for await(const buf of stream){
          t.bytes+=buf.length;
          if(t.bytes>4096*MiB){add(t,'cap');throw stop;}
          for(let i=0;i<buf.length;){
            const j=buf.indexOf(10,i),end=j<0?buf.length:j;
            size+=end-i;
            if(size<=(header?MiB:limit))pieces.push(buf.subarray(i,end));
            if(j>=0)consume();
            i=end+1;
          }
        }
        if(size)consume();
      });
      if((d.zst?compressedBytes:t.bytes)!==d.bytes)throw Error();
      t.eof=1;
    }finally{await handle.close();}
  }catch(e){if(e!==stop)add(t,'failed');}
  if(!unchanged(d))t.changed=1;
  return t;
}
function rollup(dest,t){for(const [k,n] of Object.entries(t))add(dest,k,n);}
function collect(stats,tag,d,n=1){
  const x=group(stats,tag);add(x,'records',n);
  if(!x.ids){x.ids=new Set();x.files=0;}
  if(d.id)x.ids.add(d.id);
  if(!d.tags.has(tag)){x.files++;d.tags.add(tag);}
}
function seal(stats){
  for(const v of Object.values(stats)){v.threads=v.ids.size;delete v.ids;}
}
function select(d,m,line,extra={}){
  if(d.cases.length<8192)d.cases.push({m,line,...extra});else d.overflow=true;
}

// The reader accepts either call ID spelling. A conflicting row competes
// for both IDs but cannot attest either one.
function callIdentity(p){
  if(p.call_id!=null&&p.callId!=null&&p.call_id!==p.callId)return null;
  return str(p.call_id??p.callId);
}

// Normalize once, before selecting a witness. Empty means unscoped, null
// means disputed. Only the registration prefix is needed after this row.
function mcpScopePrefix(item){
  const {environmentId,environment_id}=item;
  if(environmentId!==undefined&&environment_id!==undefined&&environmentId!==environment_id)return null;
  const value=environmentId??environment_id;
  if(value==null)return '';
  if(typeof value!=='string'||value.length>4096||!value.trim())return null;
  return createHash('sha1').update(value).digest('hex').slice(0,12)+'__';
}

// Compare physical values before the reader externalizes inline images.
// Only a boolean survives the per-file scan. Never use a rounded integer
// or an over-limit record to corroborate a split.
function argumentDigest(value,chars){
  if(value===undefined||chars>64*1024)return null;
  try{
    const json=JSON.stringify(value,(_,v)=>{
      if(typeof v==='number'&&(!Number.isFinite(v)||Object.is(v,-0)
          ||(Number.isInteger(v)&&!Number.isSafeInteger(v))))throw Error();
      if(!v||typeof v!=='object'||Array.isArray(v))return v;
      return Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]]));
    });
    return createHash('sha256').update(json).digest('hex');
  }catch{return null;}
}

// Independent wire check for both sides. Binding 1 has no prefix and the
// native counter must still be incrementable when its value is returned.
const maxU64=(1n<<64n)-1n;
function validCell(cell){
  if(/^[0-9]+$/.test(cell))return true;
  const match=/^g([1-9][0-9]{0,19}):([1-9][0-9]{0,19})$/.exec(cell);
  if(!match)return false;
  const generation=BigInt(match[1]);
  return generation>=2n&&generation<=maxU64&&BigInt(match[2])<maxU64;
}
function nativeCellPeer(recordType,payload,stamp,position){
  const ns=payload.namespace;
  return recordType==='response_item'&&(ns==null||ns===''||ns==='functions')
    &&typeof stamp==='string'&&stamp.trim().length>0&&(!position||position===stamp);
}
// Replay only pending receipts and wait requests, once the file-wide call ID
// multiplicities are known. A pending wait resumes its exec, never a new owner.
function matchWaits(d,events,calls,outputs,hit){
  const cells=new Map(),orphanTurns=new Map();
  let activeEpoch;
  for(const {cell,id,line,wait,epoch,stamp,position} of events){
    if(epoch!==activeEpoch){
      cells.clear();
      orphanTurns.clear();
      activeEpoch=epoch;
    }
    const requests=calls.get(id),receipts=outputs.get(id);
    const req=requests?.length===1?requests[0]:null;
    const out=receipts?.length===1?receipts[0]:null;
    const owner=cells.get(cell);
    const paired=req?.native && req.epoch===epoch && out?.epoch===epoch
      && out.cellTurn===req.cellTurn && req.line<out.line
      && out.native===req.name;
    if(!wait){
      // A late pending receipt from a closed turn cannot claim, poison or
      // resume a cell in the new turn.
      const currentTurn=owner?.turn||position;
      if(req&&req.epoch!==epoch)continue;
      if(currentTurn&&nonblank(stamp)&&stamp!==currentTurn)continue;
      // A fragment can start before any positional turn marker. Defer
      // competition until the first valid exec pair supplies its own turn.
      if(!currentTurn&&!cells.has(cell)&&id&&!requests&&nonblank(stamp)){
        if(!orphanTurns.has(cell))orphanTurns.set(cell,new Set());
        orphanTurns.get(cell).add(stamp);
        continue;
      }
      if(owner?.resumeAt===line){
        owner.resumeAt=null;
        owner.repeated=true;
      }else if(!cells.has(cell)&&paired&&req.name==='exec'&&!orphanTurns.get(cell)?.has(req.cellTurn)){
        cells.set(cell,{turn:req.cellTurn,exec:req.line,receipt:line});
      }else{
        // An unrelated receipt for the same cell makes ownership ambiguous.
        cells.set(cell,null);
      }
      continue;
    }
    if(!owner||owner.resumeAt||!req?.native||owner.turn!==req.cellTurn){
      hit('wait.unmatched');
      continue;
    }
    hit('wait.sameTurn');
    // Block further waits until this exact output yields this exact cell.
    // Terminal, missing or contradictory outputs cannot reopen it.
    owner.resumeAt=paired?out.line:Infinity;
    if(!cell.startsWith('g'))continue;
    const chain=paired?[owner.exec,owner.receipt,line,out.line]:null;
    select(d,'generation',line,{chain,repeated:!!owner.repeated});
    if(chain){
      hit('wait.chain');
      if(owner.repeated)hit('wait.repeatChain');
    }
  }
}
function scanner(d,stats){
  const calls=new Map(),outputs=new Map(),items=new Map(),ids=new Set(),turns=new Set(),usage=[],guards=[],checkpoints=[],cellEvents=[];
  const hit=(k,n)=>collect(stats.hits,k,d,n);
  const remember=(map,key,x)=>{if(str(key)){if(!map.has(key))map.set(key,[]);map.get(key).push(x);}};
  function rememberCall(map,p,id,entry){
    if(id)return remember(map,id,entry);
    if(p.call_id!==p.callId){
      remember(map,p.call_id,{line:entry.line});
      remember(map,p.callId,{line:entry.line});
    }
  }
  const byBand=group(stats.structure,d.band);
  const ownership=responseOwnership(d.id);
  const relation=({id,line,compatible,model,usage},kind)=>{
    if(!str(id))return;
    const owner=compatible?ownership.ownerAt(line,kind):null;
    if(!owner)hit(kind==='sampling'?'usage.unverifiedOwner':'guardian.unverifiedOwner');
    if(!stats.registry.has(id))stats.registry.set(id,new Map());
    const group=stats.registry.get(id);
    if(!group.has(kind))group.set(kind,[]);
    group.get(kind).push({owner,model,usage});
  };
  let previous='',turn=null,prevOrdinal=null,activeId=d.id;
  let epoch=0,position=null;
  function observe(obj,line,bytes,chars){
    ownership.observe(obj,line);
    const p=obj.payload,meta=obj.metadata,inner=p.internal_chat_message_metadata_passthrough;
    const main=pick(obj.type,top);
    const type=['response_item','event_msg','realtime_item'].includes(main)?pick(p.type,sub):'';
    const item=type==='item_completed'?p.item:null;
    const label=[main,type,item?pick(item.type,canonical):''].filter(Boolean).join('.');
    const seen=new Set([label]);
    const mark=k=>seen.add(k);
    add(group(byBand,'families'),label);
    add(group(byBand,'sizes'),bucket(bytes));
    if(bytes>MiB){mark('large.'+label);select(d,'large',line);}
    if(label.includes('other'))select(d,'unknown',line);
    if(previous)add(group(byBand,'adjacent'),previous+'>'+label);
    if(previous==='inter_agent_communication_metadata' && type!=='agent_message')mark('sidecar.notFollowed');
    previous=label;
    if(Number.isSafeInteger(obj.ordinal)){
      if(prevOrdinal!==null && obj.ordinal!==prevOrdinal+1)mark('ordinalGap');
      prevOrdinal=obj.ordinal;
    }
    if(main==='turn_context' && ['v1','v2','v3','disabled'].includes(p.multi_agent_version))mark('agents.'+p.multi_agent_version);
    if(type==='agent_message'&&main==='response_item'&&Array.isArray(p.content)&&p.content.slice(0,128).some(part=>part?.type==='encrypted_content'))mark('mail.opaque');
    if(main==='inter_agent_communication_metadata')select(d,'sidecar',line);
    if(main==='session_meta'){
      activeId=str(p.id);
      if(line>1)mark('extraHeader.'+(p.id===d.id?'same':'foreign')+'.'+band(p.cli_version));
      if(p.thread_source==='tui_side_chat')mark('sideChat');
      if(p.source?.subagent?.thread_spawn)mark('spawnHeader');
      if(p.thread_source==='guardian_review')mark('guardianThread');
      if(p.forked_from_id)mark('fork');
    }
    if(activeId!==d.id)mark('foreignSegment');
    function walk(o,depth){
      if(!o||typeof o!=='object')return;
      if(depth>6){mark('depthLimit');return;}
      if(Array.isArray(o)){
        if(o.length>128)mark('arrayLimit');
        for(const a of o.slice(0,128))walk(a,depth+1);
        return;
      }
      for(const k of Object.keys(o)){
        const v=o[k];
        if(depth===0)add(group(byBand,'shapes'),label+'.'+pick(k,fields)+'.'+shape(v));
        if(watched.has(k)){
          mark('field.'+k+'.'+shape(v));
          if(['delivered_assistant_message_incomplete','retain_in_children','client_turn_id','output_schema','outputSchema','inline_audio_transcripts','file_audio_transcripts','image_metadata','spawn_environment_ids'].includes(k))
            select(d,k,line);
        }
        if(recurse.has(k))walk(v,depth+1);
      }
    }
    walk(p,0);walk(meta,1);
    const start=main==='event_msg'&&['task_started','turn_started'].includes(type);
    const end=main==='event_msg'&&['task_complete','turn_complete','turn_aborted'].includes(type);
    // A transport or delivered message may refer to an older invocation.
    // Only positional evidence can move the active execution boundary.
    const transport=main==='event_msg'&&['dynamic_tool_call_request','dynamic_tool_call_response'].includes(p.type);
    const delivered=main==='response_item'&&p.type==='message'&&p.role==='assistant'&&meta?.delivered_assistant_message;
    const positional=!transport && main!=='realtime_item' && !delivered
      && !(type==='item_completed'&&p.thread_id!=null&&p.thread_id!==d.id)
      && !(main==='response_item'&&p.type==='configuration_update') && str(p.turn_id);
    if(start||end||main==='session_meta'||(positional&&position&&positional!==position)){
      epoch++;
      position=null;
    }
    if(positional)position=positional;
    if(main==='turn_context'||start){
      turn=str(p.turn_id);
      if(turn)turns.add(turn);
      if(p.turn_attribution?.turn_id && p.turn_attribution.turn_id!==turn)mark('turnConflict');
    }
    if(p.client_turn_id)mark('client.'+(p.client_turn_id===p.turn_id?'equal':'different'));
    if(main==='token_usage_record'){
      mark('usage.model.'+shape(p.model));
      const compatible=p.thread_id===d.id&&compatibleThread(obj,d.id);
      if(p.thread_id!==d.id)mark('usage.foreign');
      if(str(p.response_id)){
        if(ids.has(p.response_id))mark('usage.duplicate');
        ids.add(p.response_id);
      }
      usage.push({turn:p.turn_id,line,compatible,model:p.model,id:p.response_id,usage:p.usage});
      select(d,p.model?'usageModel':'usageLegacy',line);
    }
    if(type==='raw_response_completed'){
      if(p.guardian){
        mark(p.guardian.incomplete_error?'guardian.incomplete':'guardian.complete');
        mark('guardian.usage.'+shape(p.token_usage));
        const compatible=main==='event_msg'&&compatibleThread(obj,d.id,p.guardian);
        guards.push({turn:p.guardian.parent_turn_id,line,compatible,id:p.response_id,model:p.guardian.model,usage:p.token_usage});
        select(d,'guardian',line);
      }else mark('ordinaryRaw');
    }
    if(main==='compacted'){
      const last=p.latest_token_usage_record;
      mark('checkpoint.'+shape(last));
      if(last)checkpoints.push(last.response_id);
      select(d,'compacted',line);
    }
    if(type==='token_count' && p.info?.last_token_usage)mark('count.last');
    if(type==='token_count' && p.info?.last_usage_includes_reasoning===true)mark('count.reasoning');
    if(main==='response_item' && type==='agent_message' && obj.metadata?.delivered_assistant_message)mark('mail.delivered');
    if(Array.isArray(inner?.executed_tool_calls)&&inner.executed_tool_calls.slice(0,128).some(t=>t?.arguments?._codex_executed_tool_call_truncated))mark('manifest.truncated');
    if(type==='function_call'||type==='custom_tool_call'){
      const id=callIdentity(p),name=pick(p.name,tools),stamp=inner?.turn_id||turn;
      const scoped=typeof p.namespace==='string' && /^(mcp__)?[0-9a-f]{12}__/.test(p.namespace);
      mark('call.'+name);
      if(scoped)mark('request.scoped');
      if(stamp && turn && stamp!==turn)mark('request.foreignStamp');
      if(['stop_agent','close_agent','send_message','spawn_agent','resume_agent','interrupt_agent','followup_task'].includes(name))select(d,name,line);
      const req={turn:stamp,cellTurn:inner?.turn_id??position,epoch,line,name,scoped,tool:p.name};
      req.native=nativeCellPeer(main,p,req.cellTurn,position)
        &&((type==='custom_tool_call'&&name==='exec')||(type==='function_call'&&name==='wait'));
      if(typeof p.name==='string' && /^mcp__[0-9a-f]{12}__/.test(p.name))mark('request.flatScoped');
      if(typeof p.arguments==='string'&&p.arguments.length>=8*MiB)mark('args.limit');
      if(typeof p.arguments==='string'&&p.arguments.length<8*MiB){
        try{
          const a=JSON.parse(p.arguments);
          if(type==='function_call'&&(p.namespace||(typeof p.name==='string'&&p.name.startsWith('mcp__')))){
            req.digest=argumentDigest(a,p.arguments.length);
          }
          req.bytes=Buffer.byteLength(JSON.stringify(a));
          if(req.bytes>262144)mark('call.large');
          if(name==='spawn_agent' && Object.hasOwn(a,'service_tier'))mark('spawn.serviceTier');
          if(name==='wait'&&typeof a.cell_id==='string'){
            if(validCell(a.cell_id)){
              mark(a.cell_id.startsWith('g')?'wait.generation':'wait.decimal');
              cellEvents.push({cell:a.cell_id,id,line,epoch,wait:true});
            }else if(a.cell_id.startsWith('g'))mark('wait.invalidId');
          }
        }catch{mark('args.unchecked');}
      }
      rememberCall(calls,p,id,req);
    }
    if(type==='function_call_output'&&p.name==='automation_run'&&p.namespace==='agent'&&meta?.additional_context_tool_output===true){
      mark('automation.envelope');select(d,'automationInput',line);
    }
    if(item?.type==='FunctionCallOutput'&&item.name==='automation_run'&&item.namespace==='agent'){
      mark('automation.typed');select(d,'automationTyped',line);
    }
    if(type==='function_call_output'||type==='custom_tool_call_output'){
      const id=callIdentity(p),name=type==='custom_tool_call_output'?'exec':'wait';
      const cellTurn=inner?.turn_id??position;
      const native=nativeCellPeer(main,p,cellTurn,position)&&(p.name==null||p.name===name);
      rememberCall(outputs,p,id,{turn:inner?.turn_id||turn,cellTurn,epoch,line,active:turn,native:native?name:null});
      const first=typeof p.output==='string'?p.output:p.output?.[0]?.text;
      const cell=typeof first==='string' && /^Script running with cell ID ([^\r\n]+)(?:\r?\n|$)/.exec(first)?.[1];
      if(cell&&validCell(cell))cellEvents.push({cell,id,line,epoch,stamp:inner?.turn_id,position});
      else if(cell&&cell.startsWith('g'))mark('pending.invalidId');
      if(inner?.executed_tool_calls?.length)select(d,'manifest',line);
    }
    if(item){
      const kind=pick(item.type,canonical);
      if(item.thread_id && item.thread_id!==d.id || p.thread_id && p.thread_id!==d.id)mark('typed.foreignThread');
      if(p.turn_id && turn && p.turn_id!==turn)mark('typed.foreignTurn.'+kind);
      if(kind==='CommandExecution'&&['failed','declined'].includes(item.status)){
        mark('command.'+item.status);select(d,'command'+item.status,line);
      }
      const scope=kind==='McpToolCall'?mcpScopePrefix(item):null;
      if(kind==='McpToolCall'&&scope===null)mark('mcp.invalidScope');
      if(scope!==null){
        mark('mcp.'+(scope?'scoped':'plain')+'.'+shape(item.arguments));
        if(item.error?.message?.includes?.('MCP error truncated for persistence'))mark('mcp.errorMarker');
        const requests=calls.get(item.id);
        const digest=requests?.length===1&&requests[0].digest;
        const argumentsMatch=!!digest&&digest===argumentDigest(item.arguments,chars);
        select(d,scope?'scopedMcp':'mcp',line,{id:item.id,argumentsMatch,scope});
      }
      remember(items,item.id,{kind,line,turn:p.turn_id,server:item.server,tool:item.tool,nullArg:item.arguments===null,scope});
    }
    if(end||main==='session_meta')turn=position=null;
    for(const k of seen)hit(k);
  }
  function finish(){
    // Selecting generation waits can itself exhaust the candidate budget.
    // Publish no file-wide conclusions until that last selection succeeds.
    const waitHits=bag();
    matchWaits(d,cellEvents,calls,outputs,k=>add(waitHits,k));
    if(d.overflow)return false;
    for(const [key,count] of Object.entries(waitHits))hit(key,count);
    for(const c of d.cases){
      if(c.m==='scopedMcp'||c.m==='mcp'){
        const a=calls.get(c.id);
        if(a?.length===1)c.request=a[0].line;
        if(c.m==='scopedMcp')hit(!a?'scoped.noRequest':a.length>1?'scoped.ambiguous':a[0].scoped?'scoped.direct':'scoped.different');
      }
    }
    for(const [id,arr] of calls){
      if(arr.length>1)hit('request.multiple',arr.length);
      const out=outputs.get(id)||[];
      if(out.length>1)hit('receipt.multiple',out.length);
      if(!out.length)hit('request.noReceipt',arr.length);
      if(arr.length===1)for(const o of out){
        if(o.line<arr[0].line)hit('receipt.earlier');
        if(arr[0].turn && o.turn && arr[0].turn!==o.turn)hit('receipt.otherTurn');
        if(arr[0].turn&&o.active&&arr[0].turn!==o.active)hit('receipt.otherActiveTurn');
      }
    }
    for(const [id,a] of outputs)if(!calls.has(id))hit('receipt.noCall',a.length);
    for(const [id,a] of items){
      const c=calls.get(id)||[];
      if(a.length>1)for(const i of a)hit('typed.reusedId.'+i.kind);
      for(const i of a)if(i.kind==='McpToolCall'&&i.scope!==null){
        const one=c.length===1&&c[0];
        hit(!one?'mcp.noUniqueRequest':!validRegistration(i,one.tool)?'mcp.invalidRegistration':
          one.tool!==i.tool?'mcp.otherName':one.turn!==i.turn?'mcp.otherTurn':'mcp.matchedShape');
        if(i.nullArg&&one?.bytes>262144)hit(i.scope?'mcp.nullOverScoped':'mcp.nullOver');
      }
    }
    for(const u of usage){
      relation(u,'sampling');
      if(!turns.has(u.turn))hit('usage.noTurn');
    }
    for(const g of guards){
      relation(g,'review');
      if(!turns.has(g.turn))hit('guardian.noTurn');
      if(ids.has(g.id))hit('guardian.sameResponse');
    }
    for(const id of checkpoints)hit(ids.has(id)?'checkpoint.repeated':'checkpoint.notHere');
    return true;
  }
  return {observe,finish};
}
async function run(home,mode){
  const result={inventory:bag(),headers:bag(),hits:bag(),structure:bag(),scans:bag()};
  const files=inventory(home,result.inventory), all=new Set();
  for(const d of files){
    d.band='unknown';d.cases=[];d.tags=new Set();
    let h={};
    const check=await read(d,true,(row,line)=>{if(line===1&&row.type==='session_meta')h=row.payload;});
    d.headerComplete=check.valid===1&&!check.changed;
    d.id=str(h.id);d.cwd=str(h.cwd);d.band=band(h.cli_version);
    d.self=!!current && !!(h.id===current || h.parent_thread_id===current || h.source?.subagent?.thread_spawn?.parent_thread_id===current);
    d.stratum=[d.self?'self':d.band,d.area,d.zst?'zstd':'plain',source(h),pick(h.history_mode,modes),bucket(d.bytes)].join('.');
    const s=group(result.headers,d.stratum);
    add(s,'files');add(s,'physicalBytes',d.bytes);
    if(versions.has(h.cli_version))add(s,'v'+h.cli_version);
    if(!d.id)add(s,'missingIdentity');else if(!d.self)all.add(d.id);
    for(const k of ['failed','long','changed','invalidJson','invalidUtf8','empty'])if(check[k])add(s,k);
  }
  result.inventory.files=files.length;result.inventory.nonSelfThreads=all.size;
  if(mode==='inventory')return result;
  result.registry=new Map();
  for(const d of files){
    if(d.self)continue;
    const x=scanner(d,result),t=await read(d,false,x.observe);
    d.t=t;
    // EOF alone allows skipped oversized, malformed or invalid UTF-8 rows.
    // Keep physical observations, but only whole files can establish uniqueness.
    d.complete=d.headerComplete&&t.eof===1&&!t.changed&&!t.failed&&!t.cap
      &&t.valid===t.lines&&!d.overflow&&x.finish();
    for(const tag of d.tags)add(group(group(result.structure,d.band),'fileHits'),tag);
    const s=group(result.scans,d.stratum);
    add(s,'files');rollup(s,t);
    if(d.overflow)add(s,'caseCap');
    if(!d.complete){
      add(s,'incomplete');
      d.cases=[];
      continue;
    }
    if(d.tags.has('usage.model.string')&&d.tags.has('usage.model.absent')&&![...d.tags].some(k=>k.startsWith('extraHeader.')))add(s,'mixedUsageSingleHeader');
  }
  const overlaps=result.overlap=bag();
  for(const map of result.registry.values()){
    const a=map.get('sampling')||[],b=map.get('review')||[];
    if(a.length)add(overlaps,'samplingIds');
    if(a.length>1)add(overlaps,'repeatedSamplingIds');
    if(b.length)add(overlaps,'reviewIds');
    if(b.length>1)add(overlaps,'repeatedReviewIds');
    if(a.length&&b.length){
      add(overlaps,'both');
      // Retain ambiguous records in coverage only. A shared response ID
      // alone establishes neither distinct ownership nor model equality.
      const sameModel=(x,y)=>x.owner&&y.owner&&x.owner!==y.owner&&nonblank(x.model)&&x.model===y.model;
      if(a.some(x=>b.some(y=>sameModel(x,y))))add(overlaps,'sameModelDifferentOwner');
      if(a.some(x=>b.some(y=>sameModel(x,y)&&shape(x.usage)==='object'
          &&require('node:util').isDeepStrictEqual(x.usage,y.usage))))add(overlaps,'sameModelAndUsage');
    }
  }
  delete result.registry;
  seal(result.hits);
  if(mode==='reader')result.reader=await require('./audit-codex-0177-witness')(home,files.filter(d=>!d.self),unchanged);
  return result;
}
async function selftest(){
  const assert=require('node:assert/strict');
  const scratch=fs.realpathSync.native(os.tmpdir());
  const h=fs.mkdtempSync(path.join(scratch,'safe177-'));
  try{
    const fake='SENTINEL_177', dir=path.join(h,'sessions');
    fs.mkdirSync(dir);
    const rows=[{type:'session_meta',payload:{id:fake,cli_version:fake,cwd:fake,source:fake}},
      {type:'response_item',payload:{type:'function_call',namespace:fake,name:fake,call_id:fake,arguments:fake}},
      {type:fake,payload:{[fake]:fake,type:fake,content:[{text:fake}]}}].map(v=>JSON.stringify(v));
    const bytes=Buffer.from([...rows,'{'+fake].join('\n'));
    fs.writeFileSync(path.join(dir,fake+'.jsonl'),bytes);
    fs.writeFileSync(path.join(dir,'b.jsonl.zst'),zlib.zstdCompressSync(bytes));
    fs.writeFileSync(path.join(dir,'c.jsonl.zst'),fake);
    const d=inventory(h,bag()).find(f=>!f.zst);
    fs.appendFileSync(d.file,'\n');
    const t=await read(d,false,()=>{},20);
    assert.equal(t.changed,1);assert.equal(t.long,3);
    const r=await run(h,'scan');
    assert.equal(r.hits.other.records,2);
    assert.equal(JSON.stringify(r).includes(fake),false);
    assert.equal(Object.values(r.scans).reduce((s,x)=>s+(x.invalidJson||0),0),2);
    assert.ok(Object.values(r.scans).some(x=>x.failed));
    if(process.argv[3]==='witness'){
      const id='aaaaaaaa-0177-4177-8177-aaaaaaaaaaaa';
      const mock=[{type:'session_meta',payload:{id,cwd:h}},
        {type:'event_msg',payload:{type:'raw_response_completed',response_id:fake,guardian:{model:fake}}},
        {type:fake,payload:{[fake]:fake}}, {type:'response_item',payload:{type:'function_call',call_id:fake,name:fake,arguments:fake}}];
      fs.writeFileSync(path.join(dir,'rollout-'+id+'.jsonl.zst'),zlib.zstdCompressSync(Buffer.from(mock.map(r=>JSON.stringify(r)).join('\n')+'\n')));
      const test=await run(h,'reader');
      assert.equal(test.reader.counts.indexed,1);
      assert.equal(test.reader.results.guardian.protocol,1);
      assert.equal(JSON.stringify(test).includes(fake),false);
    }
    return {synthetic:1};
  }finally{
    if(path.dirname(h)===scratch&&path.basename(h).startsWith('safe177-'))fs.rmSync(h,{recursive:true,force:true});
  }
}
function valid(o){
  return Number.isSafeInteger(o)&&o>=0 || shape(o)==='object' &&
    Object.entries(o).every(([k,x])=>/^[A-Za-z0-9_.>]+$/.test(k)&&!k.includes('SENTINEL')&&valid(x));
}
async function worker(mode){
  if(mode==='failure')require('node:assert/strict').fail('SENTINEL_177');
  if(mode==='check')return selftest();
  if(!['inventory','scan','reader'].includes(mode))throw Error();
  const home=path.resolve(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'));
  return run(fs.realpathSync.native(home),mode);
}
function child(mode){
  return new Promise((resolve,reject)=>{
    const p=fork(__filename,[mode,['reader','witness'].includes(process.argv[2])?'witness':'scanner'],{stdio:['ignore','pipe','pipe','ipc'],execArgv:['--no-warnings','--max-old-space-size=4096'],
      env:{...process.env,NODE_DEBUG:'',NODE_DEBUG_NATIVE:'',NODE_OPTIONS:'',DEBUG:''}});
    let report,noise=false;
    for(const pipe of [p.stdout,p.stderr])pipe.on('data',()=>{noise=true;});
    p.on('message',m=>{report=m;});
    p.on('error',reject);
    p.on('close',code=>!noise && (mode==='failure'?code===1&&!report:code===0&&valid(report))?resolve(report):reject(Error()));
  });
}
if(process.send)worker(process.argv[2]).then(x=>process.send(x)).catch(()=>{process.exitCode=1;});
else (async()=>{
  const mode=process.argv[2]||'check';
  await child('failure');
  const result=await child('check');
  console.log(JSON.stringify(['check','witness'].includes(mode)?{...result,quietAssertion:1}:await child(mode)));
})().catch(()=>{console.error('Audit failed safely');process.exitCode=1;});
