'use strict';
// Verify saved outputs only. No transcript or Codex home access.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const dir=path.resolve(__dirname,'../docs/research/codex-0177');
const read=name=>fs.readFileSync(path.join(dir,name),'utf8').replace(/^\uFEFF/,'');
const json=n=>JSON.parse(read(n+'.json'));
const releases=json('releases'),checks=json('checks'),natural=json('corpus'),reader=json('reader'),writer=json('writer');
const pin='c45e0317da1e9bd37e26f941028cb629eef801ec';
assert.equal(checks.baseline,pin);
assert.deepEqual([releases.paths,releases.fourModules,releases.touchingCommits,releases.steps.length],[4065,110,102,11]);
assert.deepEqual([checks.focused.files.length,checks.focused.pass,checks.chromium.pass,checks.chromium.obs.length],[41,1187,8,8]);
for(const run of [checks.focused,checks.chromium])assert.equal(run.exit+run.fail+run.cancelled+run.skipped,0);
const summary=name=>checks.chromium.obs.find(x=>x.name===name);
for(const [name,kind,status,refs] of [['full','mcp_call','failed',3],['over','other_tool_call','completed',2],
    ['legacy','mcp_call','success',3],['local','other_tool_call','completed',2],['stop','other_tool_call','completed',2],['v2','agent_coordination','success',3]]){
  const views=summary(name).views;
  assert.deepEqual(views.map(v=>v.view),['timeline','trajectory']);
  for(const v of views)assert.deepEqual([v.kind,v.status,v.refs,v.hit],[kind,status,refs,1]);
}
assert.equal(summary('autoDouble').trajectory,2);
assert.ok(summary('stopNavigation').relationAndBack);
for(const n of ['inventory','corpus','automation','rescan-2026-12-19','rescan-2026-12-20-integrity','rescan']){
  const walk=x=>{
    if(Number.isSafeInteger(x)&&x>=0)return;
    assert.ok(x&&typeof x==='object'&&!Array.isArray(x));
    for(const [k,v] of Object.entries(x)){
      assert.ok(/^[A-Za-z0-9_.>]+$/.test(k)&&!k.includes('SENTINEL'));
      walk(v);
    }
  };
  walk(json(n));
}
const sum=(x,key)=>Object.values(x).reduce((a,b)=>a+(b[key]||0),0);
assert.deepEqual([natural.inventory.files,natural.inventory.nonSelfThreads],[2186,2177]);
for(const x of [natural,json('automation')]){
  assert.deepEqual(['files','eof','lines','valid','bytes','failed','cap','changed','long','caseCap'].map(k=>sum(x.scans,k)),
    [2184,2184,1181017,1181017,6178306222,0,0,0,0,0]);
}
const {counts,results}=natural.reader;
assert.deepEqual([counts.selected,counts.indexed,counts.archiveNotIndexed],[213,211,2]);
assert.deepEqual([results.mcp.uniqueSplit,results.mcp.uniqueSplitThreads,results.mcp.failedSplit,results.mcp.failedSplitThreads],[31,11,12,9]);
assert.deepEqual([natural.overlap.reviewIds,natural.overlap.sameModelAndUsage,results.guardian.parentFound],[171,157,159]);
assert.equal(results.generation.sameOwner,472);
// Keep each control paired with its own inventory. Compare only the non-self
// strata, since the audit's own thread and direct children can change.
const rescan=json('rescan');
const integrity=json('rescan-2026-12-20-integrity');
const previous=json('rescan-2026-12-19');
const nonSelf=pass=>Object.fromEntries(Object.entries(pass.headers).filter(([k])=>!k.startsWith('self.')));
const current=rescan.reader;
const headers=nonSelf(current);
for(const [run,filesAfter,filesBefore] of [[previous,2243,2243],[integrity,2244,2244],[rescan,2247,2245]]){
  for(const pass of [run.inventory,run.reader,run.scan,run.control]){
    const files=pass===run.control?filesBefore:filesAfter;
    assert.deepEqual(pass.inventory,{files,nonSelfThreads:2230});
    assert.equal(sum(pass.headers,'files'),files);
    assert.equal(sum(nonSelf(pass),'files'),2238);
    assert.deepEqual(nonSelf(pass),headers);
  }
  for(const k of ['scans','hits','overlap'])assert.deepEqual(run.scan[k],run.reader[k]);
  for(const k of ['scans','overlap','reader'])assert.deepEqual(run.control[k],run.reader[k]);
}
// Both December 20 revisions preserved all non-self aggregate results.
for(const run of [integrity,rescan]){
  assert.deepEqual(run.control.hits,run.reader.hits);
  for(const k of ['scans','hits','overlap','reader'])assert.deepEqual(previous.reader[k],run.reader[k]);
}
const {['wait.sameTurn']:oldSame,['wait.unmatched']:oldMiss,...oldHits}=previous.control.hits;
const {['wait.sameTurn']:newSame,['wait.unmatched']:newMiss,...newHits}=previous.reader.hits;
assert.deepEqual(oldHits,newHits);
assert.deepEqual([oldSame.records,newSame.records,oldMiss.records,newMiss.records],[7539,7583,800,756]);
for(const {hits} of [previous.control,current]){
  assert.equal(hits['wait.sameTurn'].records+hits['wait.unmatched'].records,
    hits['wait.decimal'].records+hits['wait.generation'].records);
}
for(const [stratum,stats] of Object.entries(current.scans)){
  assert.equal(stats.files,headers[stratum].files);
  assert.equal(stats.eof,stats.files);
  assert.equal(stats.valid,stats.lines);
  for(const flag of ['failed','invalidUtf8','invalidShape','invalidJson','empty','cap','changed','long','caseCap','incomplete']){
    assert.equal(stats[flag]||0,0,stratum+' '+flag);
  }
}
const compressed=Object.fromEntries(Object.entries(current.scans).filter(([k])=>k.includes('.zstd.')));
assert.deepEqual(['files','lines','bytes'].map(k=>sum(current.scans,k)),[2238,1215215,6308376496]);
assert.deepEqual(['files','lines','bytes'].map(k=>sum(compressed,k)),[2129,1156980,6090839804]);
const {generation,mcp,scopedMcp,commandfailed,commanddeclined}=current.reader.results;
assert.deepEqual(current.overlap,{samplingIds:73906,reviewIds:599,both:574,
  sameModelDifferentOwner:574,sameModelAndUsage:574});
for(const [command,n] of [[commandfailed,43],[commanddeclined,1]]){
  assert.deepEqual([command.protocol,command.protocolAlone,command.protocolWithPeers||0],[n,n,0]);
}
assert.equal(scopedMcp.sameServerNoDigest,14);
for(const group of [mcp,scopedMcp])assert.equal(group.invalidRegistration||0,0);
assert.deepEqual(current.hits.arrayLimit,{records:12,files:11,threads:11});
const selected=current.reader.counts;
assert.deepEqual([selected.selected,selected.indexed,selected.archiveNotIndexed],[218,216,2]);
assert.deepEqual(['wait.generation','wait.chain','wait.repeatChain'].map(k=>current.hits[k].records),[1824,1706,399]);
assert.deepEqual(['wait.generation','wait.chain','wait.repeatChain'].map(k=>current.hits[k].threads),[109,109,55]);
assert.deepEqual([generation.physical,generation.inherited,generation.orderedCandidates,generation.sameOwner,
  generation.repeatedCandidates,generation.repeatedSameOwner],[1115,332,783,783,153,153]);
assert.deepEqual([mcp.corroborated,mcp.uniqueSplit,mcp.uniqueSplitThreads,mcp.failedSplit,mcp.failedSplitThreads],
  [31,31,11,12,9]);
assert.deepEqual([mcp['uniqueSplit.older'],mcp['uniqueSplit.unknown']],[22,9]);
assert.equal(current.reader.results.scopedMcp.uniqueSplit||0,0);
assert.equal(current.reader.results.scopedMcp.failedSplit||0,0);
for(const tag of ['automation.envelope','automation.typed','mcp.scoped.null','mcp.invalidScope','mcp.invalidRegistration',
  'args.limit','wait.invalidId','pending.invalidId','receipt.noCall','usage.foreign',
  'usage.unverifiedOwner','guardian.unverifiedOwner']){
  assert.equal(current.hits[tag]?.records||0,0,tag);
}
const rows=Object.values(reader);
assert.deepEqual([rows.length,rows.filter(x=>x.history).length,rows.flatMap(x=>x.checked).length],[54,16,267]);
for(const x of rows){
  assert.ok(x.leaseHit===1&&x.reused===1&&x.checked.every(y=>y===1));
  assert.equal(x.cache.length,4);
  for(const h of x.history||[])assert.equal(h.hits.length,h.readable);
}
assert.equal(reader.full.events[0].fold.debug,'expanded');
assert.equal(reader.over.events[0].fold.debug,'hidden');
assert.deepEqual(reader.autoDouble.hits['scheduled-marker'],[2,0,2]);
assert.deepEqual(reader.autoId.hits['scheduled-marker'],[1,0,2]);
assert.deepEqual(reader.autoCross.hits['scheduled-marker'],[2,0,2]);
assert.deepEqual(reader.recovery.events.map(e=>e.lines),[[3,4,5,6]]);
assert.deepEqual(reader.otherCell.events.map(e=>e.lines),[[3,4],[5,6]]);
assert.equal(reader.stop.history[0].filter,1);
assert.equal(reader.stop.history[0].hits.length,0);
assert.equal(writer.length,46);
assert.equal(new Set(writer.map(x=>[x.v,x.mode,x.test].join(':'))).size,46);
for(const v of ['0.172.0','0.177.4']){
  const after=v==='0.177.4';
  const relation=JSON.parse(read('relations-'+v+'.txt').trim().split('\n').at(-1));
  assert.equal(relation.rows.length,9);assert.equal(relation.checkedPaths.length,4);
  assert.ok(relation.rows.every(x=>x.result.admitted));
  for(const mode of ['paginated','legacy']){
    const get=test=>writer.find(r=>r.test===test&&r.mode===mode&&r.v===v);
    assert.equal(get('guardian').guardian.count,Number(after));
    assert.equal(get('automation').automationHits[0],after?2:1);
    for(const name of ['mcp','mcpPlugin']){
      const r=get(name),clipped=after&&mode==='paginated';
      assert.equal(r.analyzer[0].failures,name==='mcp'?0:clipped?11:14);
      assert.ok(r.original.length===9&&r.original.every(Boolean));
      if(mode==='legacy'){
        assert.equal(r.legacyFailures,14);assert.equal(r.legacyKept,3);
      }else{
        assert.equal(r.sizes.filter(a=>a[1]===null).length,clipped?3:0);
        assert.deepEqual(r.sizes.find(a=>a[0]==='err65451').slice(-2),clipped?[65536,true]:[65537,false]);
        assert.equal(r.sizes.find(a=>a[0]==='result65537')[3],65536);
      }
    }
  }
}
const refs=new Map([[pin,path.resolve(process.env.AUDIT_READER||'tmp/a177')],
  [releases.steps[0].commit,path.resolve('.upstream/codex-'+releases.steps[0].commit)],
  [releases.steps.at(-1).commit,path.resolve(process.env.AUDIT_RS||'tmp/u177')]]);
let localLinks=0,pinnedLinks=0,checkedLines=0;
for(const file of fs.readdirSync(dir)){
  const s=read(file);
  assert.ok(!/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|SENTINEL_177|[ \t]+$/im.test(s),file);
  if(!file.endsWith('.md'))continue;
  assert.equal((s.match(/\x60\x60\x60/g)||[]).length%2,0);
  for(const [,href] of s.matchAll(/\]\(([^)]+)\)/g)){
    if(!href.startsWith('https://')){
      assert.ok(fs.existsSync(path.resolve(dir,href.split('#')[0])),href);localLinks++;continue;
    }
    const match=href.match(/\/blob\/([a-f0-9]{40})\/([^#]+)#L(\d+)(?:-L(\d+))?$/);
    if(!match)continue;
    const [,sha,source,lo,hi]=match;
    assert.ok(refs.has(sha));pinnedLinks++;
    if(!process.argv.includes('--sources'))continue;
    const lines=fs.readFileSync(path.join(refs.get(sha),source),'utf8').trimEnd().split('\n');
    assert.ok(+lo>0&&+lo<=+(hi||lo)&&+(hi||lo)<=lines.length,href);
    checkedLines++;
  }
}
console.log({localLinks,pinnedLinks,checkedLines,synthetic:rows.length,native:writer.length,
  rescanned:sum(current.scans,'files'),repeatedSameOwner:generation.repeatedSameOwner});
