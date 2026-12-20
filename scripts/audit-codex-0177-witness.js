'use strict';
// Called only inside the quiet corpus worker. Substitute file discovery and
// stream Zstd directly. No session_index, SQLite, copied rollouts or disk cache.
const path=require('node:path');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const {execFileSync}=require('node:child_process');
const {Readable}=require('node:stream');
const {nonblank,validRegistration,compatibleThread}=require('./audit-codex-0177-identity');
const key='c45e0317da1e9bd37e26f941028cb629eef801ec';
const label=x=>['agent_coordination','other_tool_call','mcp_call','command','message','agent','code_mode_operation','protocol','subagent','collaboration','token_count','assistant','agent_message','user','system'].includes(x)?x:'other';
function bump(o,k){o[k]=(o[k]||0)+1;}
function referencesCall(row,id){
  const p=row.parsed.payload;
  return row.callId===id||p.call_id===id||p.callId===id;
}
function compatibleTurn(value,turnId){
  // An empty optional stamp means absent in both the writer and reader.
  return value==null||value===''||value===turnId;
}
// The reader selects one spelling and drops non-string turn IDs. Compare
// recorded values too. Optional aliases can veto, never supply, an identity.
// Response item IDs are independent of the call ID on a typed MCP item.
function compatibleMcpStamps(row,id,turnId,item){
  const p=row.parsed.payload;
  return [p,item].every(part=>(part?.call_id==null||part.call_id===id)
      &&(part?.callId==null||part.callId===id))
    &&[p,item,p.internal_chat_message_metadata_passthrough].every(part=>
      compatibleTurn(part?.turn_id,turnId)&&compatibleTurn(part?.turnId,turnId));
}
module.exports=async function witness(home,files,unchanged){
  const cwd=path.resolve(process.env.AUDIT_READER||'tmp/a177');
  const git=(...a)=>execFileSync('git',['-c','safe.directory='+cwd.replaceAll('\\','/'),...a],{cwd,encoding:'utf8'}).trim();
  if(git('rev-parse','HEAD')!==key||git('status','--porcelain','--','src'))throw Error();
  const snapshots=require(path.join(cwd,'src/codex-rollout-snapshots'));
  const counts={};
  snapshots.createSnapshotReadStream=(_d,options)=>{
    bump(counts,'uncachedDecodes');
    return Readable.from(options.decode(()=>{}));
  };
  const codex=require(path.join(cwd,'src/codex'));
  const {turnBoundaryEpochs,followsToolRequest,matchesToolOutput}=require(path.join(cwd,'src/codex-turn-items'));
  const {isDynamicTransport}=require(path.join(cwd,'src/codex-tool-lifecycle-contract'));
  function competes(row,id,turnId){
    const p=row.parsed.payload;
    if(p.item?.id===id)return true;
    if(!referencesCall(row,id))return false;
    // Transport can arrive in a different turn. Only an explicit, consistent
    // foreign turn lets us rule it out as a competitor.
    if(!isDynamicTransport(row))return true;
    const turn=p.turnId??p.turn_id;
    return typeof turn!=='string'||!turn.trim()||turn===turnId
      ||(p.turnId!=null&&p.turn_id!=null&&p.turnId!==p.turn_id);
  }
  const quota=new Map(),seen=new Set(),results={},picked=[];
  const totalIds=new Map();
  for(const d of files)totalIds.set(d.id,(totalIds.get(d.id)||0)+1);
  files.sort((a,b)=>Number(a.band!=='target')-Number(b.band!=='target')||a.t.bytes-b.t.bytes);
  for(const d of files){
    if(!d.complete||!d.id||!d.cwd||d.t.bytes>64*1024*1024||totalIds.get(d.id)>1||d.tags.has('field.history_base.object')){
      bump(counts,'excluded');continue;
    }
    const features=new Set(d.cases.map(x=>x.m));
    const interesting=[...features].filter(k=>(quota.get(k)||0)<(['guardian','scopedMcp','commanddeclined','stop_agent'].includes(k)?256:8));
    if(!interesting.length&&!d.cases.some(c=>c.m==='mcp'&&c.request))continue;
    picked.push(d);
    for(const k of features)quota.set(k,(quota.get(k)||0)+1);
  }
  counts.selected=picked.length;
  const active=path.join(home,'sessions');
  const list=fsp.readdir,stat=fsp.stat,open=fsp.open,read=fs.createReadStream;
  const missing=()=>Object.assign(Error(),{code:'ENOENT'});
  let file=null,dirs;
  function check(p){
    if(!file||path.resolve(p)!==file.file||!unchanged(file))throw missing();
  }
  fsp.readFile=async()=>{throw missing();};
  fsp.readdir=async(dir,opts)=>{
    if(!dirs.has(dir)||!fs.lstatSync(dir).isDirectory()||fs.realpathSync.native(dir)!==dir)throw missing();
    return (await list(dir,opts)).filter(e=>{const p=path.join(dir,e.name);return dirs.has(p)||p===file.file;});
  };
  fsp.stat=async(p,opts)=>{if(!dirs.has(p))check(p);return stat(p,opts);};
  fsp.open=async(p,flags,...a)=>{check(p);if(flags!=='r')throw missing();return open(p,flags,...a);};
  fs.createReadStream=(p,...a)=>{check(p);return read(p,...a);};
  for(const d of picked){
    if(!unchanged(d)){bump(counts,'unstable');continue;}
    file=d;dirs=new Set([active]);
    for(let dir=path.dirname(d.file);dir.startsWith(home+path.sep);dir=path.dirname(dir))dirs.add(dir);
    try{
      const index=await codex.__testOnly.buildCacheObservationResidentOracleForTests({
        codexHome:home,repoRoot:d.cwd,currentRolloutPathsForTests:new Map(),retainFullSourceRecordsForTests:true,
        onDiagnostic:()=>bump(counts,'diagnostics')});
      const s=index.sessionsById.get(d.id);
      if(!s){bump(counts,d.area==='sessions'?'notIndexed':'archiveNotIndexed');continue;}
      if(!unchanged(d)){bump(counts,'unstable');continue;}
      bump(counts,'indexed');bump(counts,d.band);bump(counts,d.zst?'zstd':'plain');
      const rows=new Map(s.rawEvents.map(r=>[r.source.line,r])), owners=new Map();
      let epochs;
      for(const e of s.logicalEvents)for(const r of e.rawRefs){
        if(!owners.has(r.line))owners.set(r.line,[]);
        owners.get(r.line).push(e);
      }
      for(const c of d.cases){
        const o=results[c.m]||={},raw=rows.get(c.line);
        if(!seen.has(c.m+d.id)){seen.add(c.m+d.id);bump(o,'threads');}
        bump(o,'physical');
        if(!raw){bump(o,'noRaw');continue;}
        if(raw.subagentInherited){bump(o,'inherited');continue;}
        const matches=owners.get(c.line)||[];
        if(matches.length!==1){bump(o,matches.length?'multiple':'noOwner');continue;}
        const [e]=matches;
        bump(o,e.layer==='main'?'main':'protocol');
        bump(o,'kind.'+label(e.kind));
        if(e.cacheObservation)bump(o,'cache');
        if(c.chain){
          bump(o,'orderedCandidates');
          if(c.repeated)bump(o,'repeatedCandidates');
          if(c.chain.every(line=>owners.get(line)?.includes(e))){
            bump(o,'sameOwner');
            if(c.repeated)bump(o,'repeatedSameOwner');
          }
        }
        if(c.m==='scopedMcp'||c.m==='mcp'){
          const it=raw.parsed.payload.item;
          const request=rows.get(c.request),p=request?.parsed?.payload;
          const key=c.scope?'scope':'simple';
          if(p&&!validRegistration(it,p.name))bump(o,'invalidRegistration');
          else if(p){
            if(c.m==='scopedMcp'){
              if(p.namespace==='mcp__'+it.server||p.namespace===it.server)bump(o,'sameServerNoDigest');
              else bump(o,'otherSpelling');
            }
            const match=c.scope+it.server;
            const reg=p.name===it.tool && (p.namespace===match||p.namespace==='mcp__'+match);
            const flat=p.name==='mcp__'+match+'__'+it.tool;
            const suffix=p.name===it.tool && (p.namespace===match+'__'||p.namespace==='mcp__'+match+'__');
            bump(o,reg?'exact':flat?'flat':suffix?'suffix':p.name===it.tool?'differentNamespace':'differentName');
            if(it.status==='failed')bump(o,'typedFailed');
            if((reg||flat||suffix)&&c.argumentsMatch&&request.callId===it.id&&request.recordType==='response_item'
                &&request.payloadType==='function_call'&&raw.recordType==='event_msg'){
              const out=s.rawEvents.filter(r=>r.payloadType==='function_call_output'&&referencesCall(r,it.id));
              const turnId=raw.parsed.payload.turn_id;
              epochs??=turnBoundaryEpochs(s.rawEvents);
              const sameCallAndTurn=nonblank(turnId)
                &&turnId===p.internal_chat_message_metadata_passthrough?.turn_id
                &&out.length===1&&out[0].callId===it.id
                &&compatibleMcpStamps(request,it.id,turnId)
                &&compatibleMcpStamps(raw,it.id,turnId,it)
                &&compatibleMcpStamps(out[0],it.id,turnId)
                &&followsToolRequest(request,raw,epochs)&&followsToolRequest(request,out[0],epochs);
              if(sameCallAndTurn&&matchesToolOutput(request,out[0])&&raw.parsed.payload.thread_id===d.id
                  &&compatibleThread(raw.parsed,d.id,it)&&compatibleThread(request.parsed,d.id)
                  &&compatibleThread(out[0].parsed,d.id)){
                bump(o,'corroborated');
                const peers=s.rawEvents.filter(r=>competes(r,it.id,turnId));
                const reqEv=owners.get(c.request);
                if(reg&&peers.length===3&&peers.every(r=>!r.subagentInherited)&&reqEv?.length===1&&reqEv[0].layer==='main'
                  &&reqEv[0].rawRefs.some(ref=>ref.line===out[0].source.line)
                  &&out[0].source.line>c.line&&e.layer==='protocol'
                  &&(p.namespace==='mcp__'+match)&&reqEv[0].status==='completed'){
                  bump(o,'uniqueSplit');
                  bump(o,'uniqueSplit.'+d.band);
                  if(!seen.has('uniqueSplit'+d.id)){seen.add('uniqueSplit'+d.id);bump(o,'uniqueSplitThreads');}
                  if(it.status==='failed'&&(it.result?.isError===true||typeof it.error?.message==='string')){
                    bump(o,'failedSplit');
                    if(!seen.has('failedSplit'+d.id)){seen.add('failedSplit'+d.id);bump(o,'failedSplitThreads');}
                  }
                }
                if(e.layer==='protocol'){
                  bump(o,'isolated');
                  if(it.status==='failed')bump(o,'isolatedFailed');
                }
              }
            }
          }else bump(o,key+'WithoutDirect');
        }
        if(c.m==='commanddeclined'||c.m==='commandfailed'){
          const it=raw.parsed.payload.item;
          if(e.layer==='protocol'&&nonblank(it.id)){
            const hasPeer=s.rawEvents.some(r=>r!==raw&&referencesCall(r,it.id));
            bump(o,hasPeer?'protocolWithPeers':'protocolAlone');
          }
        }
        if(c.request&&e.rawRefs.some(r=>r.line===c.request))bump(o,'withRequest');
        if(c.m==='guardian'){
          const p=raw.parsed.payload;
          if(s.rawEvents.some(r=>r.parsed.payload.turn_id===p.guardian?.parent_turn_id&&r.parsed.payload.type==='task_started'))bump(o,'parentFound');
          if(s.rawEvents.some(r=>r.source.line<c.line&&r.parsed.payload.type==='task_complete'&&r.parsed.payload.turn_id===p.guardian?.parent_turn_id))bump(o,'late');
        }
        if(c.m==='guardian'||c.m==='usageModel'||c.m==='compacted'){
          if(raw.parsed?.payload?.guardian || raw.parsed?.payload?.model || raw.parsed?.type==='compacted')bump(o,'factReadable');
        }
        if(c.m==='commanddeclined'||c.m==='commandfailed'){
          const item=raw.parsed?.payload?.item;
          if(item?.status===e.status)bump(o,'sameStatus');
          else if(e.status==='failed')bump(o,'failed');
          else bump(o,'otherStatus');
        }
      }
    }catch{bump(counts,'failed');}
  }
  return {counts,results};
};
