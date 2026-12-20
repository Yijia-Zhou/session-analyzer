'use strict';
// Run explicitly. Use only the freshly built disposable copy.
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const test=require('node:test'),assert=require('node:assert/strict');
process.env.AUDIT_READER=process.env.AUDIT_VIEW||'tmp/a177/tmp/view';
const root=path.resolve(process.env.AUDIT_READER);
const {fixture,thread,marker}=require('./audit-codex-0177-reader');
const {openApp,writeJsonl,materializeIndexedSession,waitForDetailView,fillSearch}=require(path.join(root,'e2e/browser-helpers'));
const {buildSourceBackedIndex}=require(path.join(root,'src/codex'));
const {disposeProjectQueryStore}=require(path.join(root,'src/project-query-store'));
const checks={
  full:['mcp_call','failed',3],over:['other_tool_call','completed',2],
  legacy:['mcp_call','success',3],local:['other_tool_call','completed',2],
  stop:['other_tool_call','completed',2],v2:['agent_coordination','success',3]
};
for(const [name,[kind,status,refs]] of Object.entries(checks)){
  test('0177 '+name,async t=>{
    const home=await fs.mkdtemp(path.join(os.tmpdir(),'browser177-'));
    t.after(()=>fs.rm(home,{recursive:true,force:true}));
    const rows=fixture(home,name);
    await writeJsonl(path.join(home,'sessions','rollout-'+thread+'.jsonl'),rows);
    const index=await buildSourceBackedIndex({repoRoot:home,codexHome:home});
    t.after(()=>disposeProjectQueryStore(index.projectQueryStore));
    const s=await materializeIndexedSession(index,thread);
    const events=s.logicalEvents.filter(e=>e.layer==='main');
    assert.equal(events.length,1);
    const e=events[0];
    assert.equal(e.kind,kind);
    const {page}=await openApp(t,index,{locale:'en'});
    page.setDefaultTimeout(6000);
    const evidence={name,views:[]};
    for(const view of ['timeline','trajectory']){
      const timeline=view==='timeline';
      await page.locator('#mainPresentationControl [data-main-presentation="'+view+'"]').click();
      if(!timeline){
        await page.locator('.trajectoryPresentation').waitFor();
        for(const g of await page.locator('.trajectoryToolGroup').all())if(!await g.evaluate(n=>n.open))await g.locator('summary').click();
      }
      const attr=timeline?'data-event-id':'data-trajectory-event-id';
      const card=page.locator('#timeline ['+attr+'="'+e.id+'"]');
      await card.waitFor();
      assert.equal(await card.count(),1);
      if(timeline)assert.ok(await card.evaluate((n,k)=>n.classList.contains('kind-'+k.replaceAll('_','-')),kind));
      else assert.equal(await card.getAttribute('data-kind'),kind);
      const shown=await card.locator(timeline?'.statusChip':'.trajectoryEventStatus').textContent();
      assert.equal(shown,status);
      await (timeline?card.locator('.eventKind'):card).click();
      await waitForDetailView(page,'inspector');
      await page.locator('#detail [data-detail-action="raw"]').click();
      await waitForDetailView(page,'rawRefs');
      const pre=page.locator('#detail .rawRefsView pre');await pre.first().waitFor();
      await page.waitForFunction(n=>document.querySelectorAll('#detail .rawRefsView pre').length===n,refs);
      const lines=(await pre.allTextContents()).map(x=>JSON.parse(x));
      assert.deepEqual(lines,e.rawRefs.map(r=>rows[r.line-1]));
      const q=['over','local'].includes(name)?'receipt-evidence-177':['stop','v2'].includes(name)?'helper':marker;
      await fillSearch(page,q);
      const hit=page.locator('#timeline .searchHit['+attr+']');
      await hit.first().waitFor();
      assert.equal(await hit.count(),1);
      assert.equal(await hit.getAttribute(attr),e.id);
      evidence.views.push({view,kind,status:shown,refs:lines.length,search:q,hit:1});
      await fillSearch(page,'');await hit.waitFor({state:'detached'});
    }
    if(['over','local','stop'].includes(name)){
      const term=s.logicalEvents.find(x=>x.layer==='protocol'&&x.rawRefs.some(r=>r.line===(name==='stop'?5:4)));
      await page.locator('#layerSelect').selectOption('protocol');
      const q=name==='stop'?'helper':marker;
      await fillSearch(page,q);
      const el=page.locator('#timeline .searchHit[data-event-id="'+term.id+'"]');
      await el.waitFor();await el.locator('.eventKind').click();
      await waitForDetailView(page,'inspector');
      await page.locator('#detail [data-detail-action="raw"]').click();
      await waitForDetailView(page,'rawRefs');
      await page.waitForFunction(x=>document.querySelector('#detail .rawRefsView')?.innerText.includes(x),q);
      evidence.protocolLookup=true;
    }
    console.log('OBS '+JSON.stringify(evidence));
  });
}
test('0177 scheduled input duplication',async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'browser177-'));
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  await writeJsonl(path.join(home,'sessions','rollout-'+thread+'.jsonl'),fixture(home,'autoDouble'));
  const index=await buildSourceBackedIndex({repoRoot:home,codexHome:home});
  t.after(()=>disposeProjectQueryStore(index.projectQueryStore));
  const {page}=await openApp(t,index,{locale:'zh-CN'});
  for(const view of ['timeline','trajectory']){
    const attr=view==='timeline'?'data-event-id':'data-trajectory-event-id';
    await page.locator('#mainPresentationControl [data-main-presentation="'+view+'"]').click();
    await fillSearch(page,'scheduled-marker');
    await page.waitForFunction(key=>document.querySelectorAll('#timeline .searchHit['+key+']').length===2,attr,{timeout:7000});
    const cards=page.locator('#timeline .searchHit['+attr+']');
    assert.equal(new Set(await cards.evaluateAll((ns,k)=>ns.map(n=>n.getAttribute(k)),attr)).size,2);
    await fillSearch(page,'');
    await cards.first().waitFor({state:'detached'});
  }
  console.log('OBS '+JSON.stringify({name:'autoDouble',timeline:2,trajectory:2}));
});
test('0177 stop has no tool link but recorded child navigation survives',async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'browser177-'));
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const rows=fixture(home,'stop'),child=rows[4].payload.item.agent_thread_id;
  await writeJsonl(path.join(home,'sessions','rollout-'+thread+'.jsonl'),rows);
  await writeJsonl(path.join(home,'sessions','rollout-'+child+'.jsonl'),[
    {timestamp:rows[0].timestamp,type:'session_meta',payload:{id:child,cwd:home,source:{subagent:{thread_spawn:{parent_thread_id:thread}}}}},
    {timestamp:rows[1].timestamp,type:'event_msg',payload:{type:'user_message',message:'Child fixture work'}}
  ]);
  const index=await buildSourceBackedIndex({repoRoot:home,codexHome:home});
  t.after(()=>disposeProjectQueryStore(index.projectQueryStore));
  assert.equal(index.sessionsById.get(child).parentSessionId,thread);
  const {page}=await openApp(t,index,{locale:'en'});
  page.setDefaultTimeout(6000);
  await page.locator('[data-session-id="'+thread+'"]').first().click();
  await page.locator('#timeline .event .eventKind').first().click();
  await waitForDetailView(page,'inspector');
  assert.equal(await page.locator('#detail [data-open-collaboration-session], #timeline [data-open-collaboration-session]').count(),0);
  const toggle=page.locator('[data-session-children-toggle="'+thread+'"]');
  if(await toggle.getAttribute('aria-expanded')==='false')await toggle.click();
  await page.locator('.sessionItem[data-session-id="'+child+'"]').click();
  await page.waitForFunction(id=>document.querySelector('.sessionItem.active')?.dataset.sessionId===id,child);
  await page.locator('.sessionReadingRelations [data-reading-session="'+thread+'"]').click();
  await page.waitForFunction(id=>document.querySelector('.sessionItem.active')?.dataset.sessionId===id,thread);
  console.log('OBS '+JSON.stringify({name:'stopNavigation',direct:0,relationAndBack:true}));
});
