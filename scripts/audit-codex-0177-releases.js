'use strict';
// Offline on a reference clone that has the eleven tags and trees. No checkout.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const assert = require('node:assert/strict');
const cwd = path.resolve(process.argv[2] || '.upstream/codex');
const git = (...args) => execFileSync('git', ['-c', 'safe.directory=' + cwd.replaceAll('\\','/'), ...args],
  {cwd, encoding:'utf8', env: {...process.env, GIT_NO_LAZY_FETCH:'1'}, maxBuffer: 64*1024*1024}).trim();
const versions = '172.0 173.0 174.0 175.0 176.0 176.1 177.0 177.1 177.2 177.3 177.4'.split(' ');
const tags = versions.map(v => 'rust-v0.'+v);
const sha = tags.map(t => git('rev-parse', t+'^{commit}'));
assert.equal(sha[0],'3d86e43b075adeba2193ec5c22ac92f55afd82e6');
assert.equal(sha.at(-1),'50c90d2e9294930c2a5ee77eb106498f1e2a096e');
const modules = ['protocol','history','rollout','thread-store'].map(m=>'codex-rs/'+m+'/src');
const delta = (a,b) => git('diff','--no-renames','--name-only',a,b).split('\n').filter(Boolean);
const within = p => modules.some(m=>p.startsWith(m+'/'));
const range = sha[0]+'..'+sha.at(-1);
const commits = git('log','--format=%H %s',range).split('\n');
const topics = '66519 64750 65061 65076 65312 64804 65035 63766 66371 64341 65807 65369 66236 66531 66512 66370 62589 63219 62644 65817 66469 66215 66314 63368 62709 62827 63312 64704 62641 64160 63667'.split(' ');
const subjects = commits.filter(l => topics.some(n=>l.endsWith('(#'+n+')')) || /retain.in.children|subagent.*(environment|service tier)|image metadata|image.*detail|v3 worker|revert "/i.test(l));
const contains = Object.fromEntries(subjects.map(l=>[l.slice(0,40),git('tag','--contains',l.slice(0,40),'--list','rust-v0.17*').split('\n')]));
const endpoint = delta(sha[0],sha.at(-1));
const changed = new Set();
const steps = tags.map((tag,i)=>{
  const list = i ? delta(sha[i-1],sha[i]) : [];
  list.filter(within).forEach(p=>changed.add(p));
  return {tag, commit:sha[i],date:git('log','-1','--format=%cs',sha[i]),paths:list.length,
    fourModules:list.filter(within).length,
    changes:subjects.filter(l=>{
      const membership=contains[l.slice(0,40)];
      return membership.includes(tag)!==membership.includes(tags[i-1]);
    }).map(l=>(contains[l.slice(0,40)].includes(tag)?'+':'-')+l)};
});
const transient = [...changed].filter(p=>!endpoint.includes(p));
const count = git('rev-list','--left-right','--count',sha[0]+'...'+sha.at(-1)).split(/\s+/).map(Number);
const history = git('log','--format=%H',range,'--',...modules).split('\n');
console.log(JSON.stringify({count,paths:endpoint.length,fourModules:endpoint.filter(within).length,
  touchingCommits:history.length,transient,steps},null,2));
