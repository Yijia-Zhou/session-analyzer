'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  isPackageStatePayload,
  normalizePackManifest,
  packageRegistry,
  verifyPackagedHistorySkill,
  waitForPackageState,
} = require('../scripts/package-smoke');

const repoRoot = path.join(__dirname, '..');
const npmCommand = process.platform === 'win32'
  ? { command: process.env.ComSpec || 'cmd.exe', prefixArgs: ['/d', '/s', '/c', 'npm'] }
  : { command: 'npm', prefixArgs: [] };

function run(command, args, options = {}) {
  const result = childProcess.spawnSync(command, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: options.shell || false,
    ...options,
    env: {
      ...process.env,
      ...options.env,
    },
  });
  if (result.status !== 0) {
    throw new Error([
      `${command} ${args.join(' ')} failed with exit code ${result.status}`,
      result.error ? result.error.stack || result.error.message : '',
      result.signal ? `signal: ${result.signal}` : '',
      result.stdout,
      result.stderr,
    ].filter(Boolean).join('\n'));
  }
  return result;
}

function npmPackDryRunFiles() {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-analyzer-npm-cache-'));
  try {
    const result = run(npmCommand.command, [...npmCommand.prefixArgs, 'pack', '--dry-run', '--json'], {
      env: { npm_config_cache: cacheDir },
    });
    const manifest = normalizePackManifest(JSON.parse(result.stdout));
    return manifest.files.map((file) => file.path).sort();
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
}

test('package metadata exposes the session-analyzer CLI', () => {
  const pkg = require('../package.json');
  const lock = require('../package-lock.json');
  const server = fs.readFileSync(path.join(repoRoot, 'server.js'), 'utf8');

  assert.equal(pkg.name, 'session-analyzer');
  assert.equal(pkg.version, '0.2.1');
  assert.equal(typeof pkg.description, 'string');
  assert.ok(pkg.description.trim().length > 0);
  assert.ok(Array.isArray(pkg.keywords));
  for (const keyword of pkg.keywords) {
    assert.equal(typeof keyword, 'string');
    assert.match(keyword, /^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
  }
  assert.equal(new Set(pkg.keywords).size, pkg.keywords.length);
  for (const source of ['codex', 'claude-code', 'deepseek-harness', 'pi', 'opencode', 'workbuddy', 'qoder', 'antigravity']) {
    assert.ok(pkg.keywords.includes(source), `keywords should include ${source}`);
  }
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].name, pkg.name);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.license, 'BSD-3-Clause');
  assert.deepEqual(pkg.engines, { node: '>=22' });
  assert.deepEqual(pkg.publishConfig, {
    access: 'public',
    registry: 'https://registry.npmjs.org/',
  });
  assert.equal(pkg.scripts['release:check'], 'npm run build:check && npm test && npm run test:package');
  assert.equal(pkg.scripts['release:preflight'], 'node scripts/release-automation.js preflight');
  assert.equal(pkg.scripts['release:review-stage'], 'node scripts/release-automation.js review-stage');
  assert.equal(pkg.scripts['release:verify-public'], 'node scripts/release-automation.js verify-public');
  assert.equal(pkg.scripts.prepublishOnly, 'npm run release:check');
  assert.deepEqual(pkg.dependencies, {
    acorn: '8.15.0',
    katex: '0.19.1',
    'markdown-it': '14.3.2',
  });
  assert.deepEqual(pkg.allowScripts, {
    'esbuild@0.28.1': true,
    fsevents: false,
  });
  assert.deepEqual(pkg.devEngines, {
    runtime: {
      name: 'node',
      version: '^22.22.2 || ^24.15.0',
      onFail: 'error',
    },
    packageManager: {
      name: 'npm',
      version: '12.0.2',
      onFail: 'error',
    },
  });
  assert.equal(pkg.devDependencies['highlight.js'], '11.11.1');
  assert.equal(pkg.main, 'server.js');
  assert.deepEqual(pkg.bin, { 'session-analyzer': 'server.js' });
  assert.ok(server.startsWith('#!/usr/bin/env node'));
});

test('install-script policy covers every locked install script', () => {
  const pkg = require('../package.json');
  const lock = require('../package-lock.json');
  const npmrcLines = fs.readFileSync(path.join(repoRoot, '.npmrc'), 'utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const decisions = Object.entries(lock.packages)
    .filter(([location, metadata]) => location && metadata.hasInstallScript)
    .map(([location, metadata]) => {
      const packageName = location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length);
      const exactKey = `${packageName}@${metadata.version}`;
      const decision = Object.hasOwn(pkg.allowScripts, exactKey)
        ? pkg.allowScripts[exactKey]
        : pkg.allowScripts[packageName];
      return { package: exactKey, decision };
    })
    .sort((left, right) => left.package.localeCompare(right.package));

  assert.deepEqual(npmrcLines, ['strict-allow-scripts=true']);
  assert.deepEqual(decisions, [
    { package: 'esbuild@0.28.1', decision: true },
    { package: 'fsevents@2.3.2', decision: false },
  ]);
});

test('CI pins npm before every strict dependency installation', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  const checkoutAction = 'actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803';
  const setupNodeAction = 'actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38';
  const bootstrap = 'npm install --global npm@12.0.2 --ignore-scripts --registry=https://registry.npmjs.org/';
  const strictInstall = 'npm ci --strict-allow-scripts';
  const isolatedBootstrapDirectory = 'working-directory: ${{ runner.temp }}';
  const disabledSetupNodeCache = 'package-manager-cache: false';

  assert.doesNotMatch(workflow, /uses:\s+actions\/(?:checkout|setup-node)@v\d+/u);
  const jobs = [...workflow.replace(/\r\n/gu, '\n').matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|$(?![\s\S]))/gmu)];
  const installJobs = jobs.filter(([, , body]) => /run: npm ci\b/u.test(body));
  assert.deepEqual(installJobs.map(([, name]) => name), ['node', 'package', 'browser']);
  for (const [, name, body] of installJobs) {
    for (const required of [checkoutAction, setupNodeAction, bootstrap, strictInstall, isolatedBootstrapDirectory, disabledSetupNodeCache]) {
      assert.equal(body.split(required).length - 1, 1, `${name}: ${required}`);
    }
    assert.ok(body.indexOf(setupNodeAction) < body.indexOf(bootstrap), name);
    assert.ok(body.indexOf(bootstrap) < body.indexOf(strictInstall), name);
  }
  const scope = jobs.find(([, name]) => name === 'scope')?.[2];
  assert.ok(scope, 'scope classification job exists');
  assert.doesNotMatch(scope, /npm ci|npm run|npx /u, 'scope requires no package installation or lifecycle');
  assert.doesNotMatch(workflow, /^\s+cache:\s*npm\s*$/mu);
});

test('trusted publishing stages only verified bytes behind a human approval boundary', () => {
  const workflow = fs
    .readFileSync(path.join(repoRoot, '.github', 'workflows', 'publish.yml'), 'utf8')
    .replace(/\r\n?/gu, '\n');
  const stageStart = workflow.indexOf('\n  stage:\n');
  const verify = workflow.slice(0, stageStart);
  const stage = workflow.slice(stageStart);

  assert.ok(stageStart > -1);
  assert.match(workflow, /workflow_dispatch:/u);
  assert.doesNotMatch(workflow, /^\s+(?:push|pull_request|pull_request_target|release|schedule):/mu);
  assert.match(workflow, /cancel-in-progress: false/u);
  assert.equal(workflow.split('actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803').length - 1, 2);
  assert.equal(workflow.split('actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38').length - 1, 2);
  assert.equal(workflow.split('persist-credentials: false').length - 1, 2);
  assert.equal(workflow.split('npm install --global npm@12.0.2 --ignore-scripts').length - 1, 2);
  assert.equal(workflow.split('package-manager-cache: false').length - 1, 2);
  assert.equal(workflow.split('id-token: write').length - 1, 1);
  assert.equal(workflow.split('npm stage publish').length - 1, 1);
  assert.doesNotMatch(workflow, /uses:\s+actions\/(?:checkout|setup-node)@v\d+/u);
  assert.doesNotMatch(workflow, /NPM_TOKEN|NODE_AUTH_TOKEN|secrets\./u);
  assert.doesNotMatch(verify, /id-token: write/u);

  assert.match(verify, /test "\$GITHUB_REF" = 'refs\/heads\/main'/u);
  assert.match(verify, /npm ci --strict-allow-scripts/u);
  const guard = 'npm publish --dry-run --foreground-scripts --tag=latest --access=public --registry=https://registry.npmjs.org/';
  assert.equal(verify.split(guard).length - 1, 1, 'one directory lifecycle guard');
  assert.doesNotMatch(verify, /run: npm run release:check/u, 'prepublishOnly owns the sole release:check invocation');
  assert.equal(require('../package.json').scripts.prepublishOnly, 'npm run release:check');
  const releaseSteps = ['npm ci --strict-allow-scripts', guard, 'npm run test:browser', 'npm audit --omit=dev', 'npm audit --registry=', 'name: Record the verified candidate hash'];
  for (let index = 1; index < releaseSteps.length; index += 1) {
    assert.ok(verify.indexOf(releaseSteps[index - 1]) >= 0 && verify.indexOf(releaseSteps[index]) > verify.indexOf(releaseSteps[index - 1]), `${releaseSteps[index - 1]} precedes ${releaseSteps[index]}`);
  }
  assert.doesNotMatch(verify, /continue-on-error:|if:\s*\$\{\{\s*always\(\)/u);
  assert.doesNotMatch(stage, /continue-on-error:|if:\s*\$\{\{\s*always\(\)/u);
  assert.match(verify, /npm run test:browser/u);
  assert.match(verify, /npm audit --omit=dev/u);
  assert.match(verify, /npm publish --dry-run --foreground-scripts/u);
  assert.match(verify, /npm pack --ignore-scripts/u);

  assert.match(stage, /environment: npm-release/u);
  assert.match(stage, /id-token: write/u);
  assert.match(stage, /needs: verify/u);
  assert.match(stage, /ref: \$\{\{ needs\.verify\.outputs\.source_sha \}\}/u);
  assert.match(stage, /npm pack --ignore-scripts/u);
  assert.match(stage, /test "\$actual_sha256" = "\$EXPECTED_SHA256"/u);
  assert.match(stage, /npm stage publish "\$CANDIDATE_PATH" --tag=latest --access=public/u);
  assert.doesNotMatch(stage, /npm ci|npm run|npx |npm publish(?:\s|$)/u);
});

test('packaged third-party notice preserves the Highlight.js and KaTeX licenses and assets', () => {
  const normalizeEol = (value) => value.replace(/\r\n/gu, '\n').trim();
  const notice = normalizeEol(fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8'));
  const highlightLicense = normalizeEol(fs.readFileSync(path.join(repoRoot, 'node_modules', 'highlight.js', 'LICENSE'), 'utf8'));
  const katexLicense = normalizeEol(fs.readFileSync(path.join(repoRoot, 'node_modules', 'katex', 'LICENSE'), 'utf8'));

  assert.match(notice, /Highlight\.js 11\.11\.1/u);
  assert.match(notice, /public\/vendor\/highlightjs\/highlight\.min\.js/u);
  assert.match(notice, /public\/vendor\/highlightjs\/github\.min\.css/u);
  assert.ok(notice.includes(highlightLicense));

  assert.match(notice, /KaTeX 0\.19\.1/u);
  assert.match(notice, /public\/vendor\/katex\/katex\.min\.css/u);
  assert.match(notice, /public\/vendor\/katex\/fonts\/\*\.woff2/u);
  assert.match(notice, /public\/assets\/app\.js/u);
  assert.ok(notice.includes(katexLicense));

  const vendorKatexCss = fs.readFileSync(path.join(repoRoot, 'public', 'vendor', 'katex', 'katex.min.css'), 'utf8');
  const distKatexCss = fs.readFileSync(path.join(repoRoot, 'node_modules', 'katex', 'dist', 'katex.min.css'), 'utf8')
    .replace(/,url\(fonts\/[^)]+\.woff\)\s*format\("woff"\),url\(fonts\/[^)]+\.ttf\)\s*format\("truetype"\)/gu, '')
    .replace(/\r\n?/gu, '\n')
    .trimEnd() + '\n';
  assert.equal(vendorKatexCss, distKatexCss);
  assert.doesNotMatch(vendorKatexCss, /\.(?:woff|ttf)\)/u);

  const vendorFonts = fs.readdirSync(path.join(repoRoot, 'public', 'vendor', 'katex', 'fonts')).sort();
  const distFonts = fs.readdirSync(path.join(repoRoot, 'node_modules', 'katex', 'dist', 'fonts')).filter((f) => f.endsWith('.woff2')).sort();
  assert.deepEqual(vendorFonts, distFonts);
  for (const font of vendorFonts) {
    assert.ok(fs.readFileSync(path.join(repoRoot, 'public', 'vendor', 'katex', 'fonts', font))
      .equals(fs.readFileSync(path.join(repoRoot, 'node_modules', 'katex', 'dist', 'fonts', font))), font);
  }
});

test('the checkout omits the retired Windows restart shortcut', () => {
  assert.ok(!fs.readdirSync(repoRoot).some(name => name.toLowerCase() === 'restart-default.cmd'));
});

test('PowerShell source examples provide a foreground entry point when npm.ps1 is blocked', () => {
  for (const guide of ['docs/development.md', 'docs/usage/agent-quickstart.md']) {
    const text = fs.readFileSync(path.join(repoRoot, guide), 'utf8');
    const commands = [...text.matchAll(/```powershell\r?\n([\s\S]*?)```/gu)].map(match => match[1]);
    assert.ok(commands.some(block => /^npm\.cmd run dev -- .*--repo '/mu.test(block)), guide);
    assert.ok(text.includes('npm.ps1'), guide);
  }
});

test('foreground dev reads a project and transcript root with spaces on an alternate port', async t => {
  // Isolate the build from other tests and the checkout's generated files.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foreground dev '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'target project');
  const home = path.join(root, 'transcript root');
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'));
  for (const file of ['package.json', '.npmrc', 'server.js', 'scripts/build-client.js', 'scripts/highlight-vendor-entry.js']) {
    fs.copyFileSync(path.join(repoRoot, file), path.join(root, file));
  }
  for (const dir of ['src', 'node_modules']) fs.symlinkSync(path.join(repoRoot, dir), path.join(root, dir), 'junction');
  const id = '22222222-2222-4222-8222-222222222222';
  const text = 'Synthetic foreground read';
  const record = { type: 'event_msg', timestamp: '2026-08-03T00:00:01.000Z', payload: { type: 'user_message', message: text } };
  const meta = { type: 'session_meta', timestamp: '2026-08-03T00:00:00.000Z', payload: { id, cwd: project } };
  fs.writeFileSync(path.join(home, 'sessions', 'rollout-foreground.jsonl'), [meta, record].map(row => JSON.stringify(row)).join('\n') + '\n');

  const reservation = http.createServer();
  await new Promise((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', resolve);
  });
  const port = String(reservation.address().port);
  await new Promise(resolve => reservation.close(resolve));
  const args = ['--repo', project, '--source', 'codex', '--codex-home', home, '--port', port];
  const probe = path.join(__dirname, 'helpers', 'foreground-read.cjs').replaceAll('\\', '/');
  const options = {
    cwd: root, timeout: 90000,
    env: {
      NODE_OPTIONS: `--require="${probe}"`,
      FOREGROUND_FIXTURE: JSON.stringify({ args, project, home, port, id, record, text }),
      FOREGROUND_PROJECT: project, FOREGROUND_HOME: home, FOREGROUND_PORT: port,
    },
  };
  const result = process.platform === 'win32'
    ? run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      "if ((npm.cmd --version) -ne '12.0.2') { exit 1 }",
      'npm.cmd run dev -- --repo $env:FOREGROUND_PROJECT --source codex --codex-home $env:FOREGROUND_HOME --port $env:FOREGROUND_PORT',
      'exit $LASTEXITCODE',
    ].join('\n')], options)
    : run('npm', ['run', 'dev', '--', ...args], options);
  assert.ok(result.stdout.includes('Session Analyzer: http://127.0.0.1:' + port));
  assert.ok(result.stdout.includes(id + ': Timeline -> Detail -> Raw passed.'));
});

test('CLI reports a bind failure and leaves a healthy listener for another project alone', async t => {
  const other = http.createServer((_req, res) => res.end(JSON.stringify({ repoRoot: 'another project' })));
  await new Promise((resolve, reject) => {
    other.once('error', reject);
    other.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => other.close(resolve)));
  const { port } = other.address();
  const result = childProcess.spawnSync(process.execPath, ['server.js', '--port', String(port)], {
    cwd: repoRoot, encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /EADDRINUSE/u);
  assert.doesNotMatch(result.stdout, /Session Analyzer: http/u);
  const response = await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { repoRoot: 'another project' });
});

test('source setup docs bootstrap exact npm before strict installation', () => {
  const bootstrap = 'npm install --global npm@12.0.2 --ignore-scripts --registry=https://registry.npmjs.org/';
  const strictInstall = 'npm ci --strict-allow-scripts --registry=https://registry.npmjs.org/';
  const developmentGuide = 'https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/development.md';
  for (const readme of ['README.md', 'README.zh-CN.md']) {
    const content = fs.readFileSync(path.join(repoRoot, readme), 'utf8');
    assert.ok(content.includes(`](${developmentGuide})`));
  }
  const content = fs.readFileSync(path.join(repoRoot, 'docs/development.md'), 'utf8');
  const commands = [...content.matchAll(/```sh\r?\n([\s\S]*?)```/gu)]
    .map((match) => match[1]).join('\n');
  assert.ok(content.includes('^22.22.2 || ^24.15.0'));
  assert.match(content, /outside this checkout/u);
  assert.match(content, /checkout 之外/u);
  assert.ok(commands.indexOf(bootstrap) > -1, 'development guide should document the exact npm bootstrap');
  assert.ok(commands.indexOf(strictInstall) > commands.indexOf(bootstrap), 'bootstrap npm before strict install');
  assert.ok(commands.indexOf('npm install-scripts ls --json') > commands.indexOf(strictInstall));
  assert.match(content, /no pending install scripts/u);
  assert.doesNotMatch(commands, /(?:^|\r?\n)npm install(?:\r?\n|$)/u);
});

test('final dist-tag evidence uses a separately proven anonymous userconfig', () => {
  const runbook = fs.readFileSync(path.join(repoRoot, 'docs', 'design-docs', 'npm-release-runbook.md'), 'utf8');
  const step = runbook.split(/^#{1,3} /mu)
    .find((section) => /^\d+\. Promote a verified direct `next` publication/u.test(section));
  const whoami = 'npm whoami --registry=$finalTagRegistry';
  const distTags = "npm dist-tag ls 'session-analyzer' --registry=$finalTagRegistry";

  assert.ok(step, 'runbook should document direct next promotion regardless of section order');
  const anonymousCheck = [...step.matchAll(/```powershell\r?\n([\s\S]*?)```/gu)]
    .map((match) => match[1])
    .find((commands) => commands.includes(whoami));
  assert.ok(anonymousCheck, 'promotion should include an anonymous final tag verification block');
  assert.match(anonymousCheck, /session-analyzer-npm-tags-/u);
  assert.match(anonymousCheck, /NPM_CONFIG_USERCONFIG/u);
  assert.ok(anonymousCheck.indexOf('ENEEDAUTH') > anonymousCheck.indexOf(whoami));
  assert.ok(anonymousCheck.indexOf(distTags) > anonymousCheck.indexOf('ENEEDAUTH'));
  assert.match(anonymousCheck, /finally\s*\{/u);
  assert.match(anonymousCheck, /Remove-Item 'Env:NPM_CONFIG_USERCONFIG'/u);
});

test('CLI help documents the npm command, diagnostics, and host privacy option', () => {
  const result = run(process.execPath, ['server.js', '--help'], { timeout: 10000 });

  assert.equal(result.stdout, `${require('../src/cli').formatHelp()}\n`);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /session-analyzer \[--repo <repo-path>\]/);
  assert.match(result.stdout, /--host <host>/);
  assert.match(result.stdout, /--log-dir <path>/);
  assert.match(result.stdout, /bounded JSONL logs/);
  assert.match(result.stdout, /Binding to another host can expose transcript content/);
  assert.doesNotMatch(result.stdout, /node server\.js \[--repo/);
});

test('CLI parse errors print ordered stderr and help without starting the server', () => {
  const result = childProcess.spawnSync(process.execPath, [
    'server.js', '--port', '0', '--source', 'invalid-value',
  ], { cwd: repoRoot, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, `${require('../src/cli').formatHelp()}\n`);
  assert.equal(result.stderr, [
    'Error: Invalid value for --port: "0". Expected an integer between 1 and 65535.',
    'Error: Invalid value for --source: "invalid-value". Expected one of: codex, claude-code, deepseek-harness, pi, opencode, workbuddy, qoder, antigravity.',
    '',
  ].join('\n'));
});

test('CLI help takes precedence over parse errors', () => {
  const result = run(process.execPath, ['server.js', '--port', '0', '--help'], { timeout: 10000 });
  assert.equal(result.stdout, `${require('../src/cli').formatHelp()}\n`);
  assert.equal(result.stderr, '');
});

test('npm pack manifest normalization supports npm 11 and npm 12 JSON shapes', () => {
  const artifact = {
    filename: 'session-analyzer-1.2.3.tgz',
    files: [{ path: 'server.js' }],
  };

  assert.equal(normalizePackManifest([artifact]), artifact);
  assert.equal(normalizePackManifest({ 'session-analyzer': artifact }), artifact);
  assert.throws(
    () => normalizePackManifest({}),
    /exactly one package artifact/,
  );
  assert.throws(
    () => normalizePackManifest({ first: artifact, second: artifact }),
    /exactly one package artifact/,
  );
});

test('package smoke pins nested npm operations to the public registry', () => {
  assert.equal(packageRegistry, 'https://registry.npmjs.org/');
});

test('npm pack manifest contains only approved runtime and documentation files', () => {
  const files = npmPackDryRunFiles();
  const fileSet = new Set(files);
  const approvedFiles = [
    'CHANGELOG.md',
    'LICENSE',
    'README.md',
    'README.zh-CN.md',
    'THIRD_PARTY_NOTICES.md',
    'docs/assets/readme/derived-session-provenance.gif',
    'docs/assets/readme/operation-detail.png',
    'docs/assets/readme/project-search-and-read.gif',
    'docs/assets/readme/search-and-jump.gif',
    'docs/assets/readme/session-analyzer-overview.png',
    'docs/assets/readme/session-reading-timeline.png',
    'docs/assets/readme/session-reading-trajectory.png',
    'package.json',
    'public/assets/app.js',
    'public/favicon.ico',
    'public/index.html',
    'public/styles.css',
    'public/vendor/highlightjs/github.min.css',
    'public/vendor/highlightjs/highlight.min.js',
    'public/vendor/katex/katex.min.css',
    'public/vendor/katex/fonts/KaTeX_AMS-Regular.woff2',
    'public/vendor/katex/fonts/KaTeX_Caligraphic-Bold.woff2',
    'public/vendor/katex/fonts/KaTeX_Caligraphic-Regular.woff2',
    'public/vendor/katex/fonts/KaTeX_Fraktur-Bold.woff2',
    'public/vendor/katex/fonts/KaTeX_Fraktur-Regular.woff2',
    'public/vendor/katex/fonts/KaTeX_Main-BoldItalic.woff2',
    'public/vendor/katex/fonts/KaTeX_Main-Bold.woff2',
    'public/vendor/katex/fonts/KaTeX_Main-Italic.woff2',
    'public/vendor/katex/fonts/KaTeX_Main-Regular.woff2',
    'public/vendor/katex/fonts/KaTeX_Math-BoldItalic.woff2',
    'public/vendor/katex/fonts/KaTeX_Math-Italic.woff2',
    'public/vendor/katex/fonts/KaTeX_SansSerif-Bold.woff2',
    'public/vendor/katex/fonts/KaTeX_SansSerif-Italic.woff2',
    'public/vendor/katex/fonts/KaTeX_SansSerif-Regular.woff2',
    'public/vendor/katex/fonts/KaTeX_Script-Regular.woff2',
    'public/vendor/katex/fonts/KaTeX_Size1-Regular.woff2',
    'public/vendor/katex/fonts/KaTeX_Size2-Regular.woff2',
    'public/vendor/katex/fonts/KaTeX_Size3-Regular.woff2',
    'public/vendor/katex/fonts/KaTeX_Size4-Regular.woff2',
    'public/vendor/katex/fonts/KaTeX_Typewriter-Regular.woff2',
    'server.js',
    'skills/history-retrieval/SKILL.md',
    'skills/history-retrieval/references/browser-handoff.md',
    'skills/history-retrieval/references/reading.md',
    'skills/history-retrieval/references/search.md',
    'skills/history-retrieval/references/source-locators.md',
    'skills/history-retrieval/references/source-observation.md',
    'src/history-cli.js',
    'src/history-browser-open.js',
    'src/history-server.js',
    'src/history-service.js',
    'src/history-search-text.js',
    'src/history-presentation.js', 'src/history-read-budget.js', 'src/history-search-groups.js', 'src/history-source-locator.js',
    'src/history-source-observation.js',
    'src/history-artifacts.js',
    'src/cache-observation.js',
    'src/cache-observation-presentation.js',
    'src/claude-detail.js',
    'src/claude-forks.js',
    'src/claude-images.js',
    'src/claude-logical.js',
    'src/claude-source.js',
    'src/claude.js',
    'src/cli.js',
    'src/canonical-contract.js',
    'src/codex-code-mode-declared.js',
    'src/codex-code-mode-attempt-inventory.js',
    'src/codex-code-mode-attempt-summary.js',
    'src/codex-cache-observation.js',
    'src/codex-background-terminal.js',
    'src/codex-terminal-continuations.js',
    'src/codex-code-mode-facts.js',
    'src/codex-code-mode.js',
    'src/codex-code-mode-presentation.js',
    'src/codex-delivered-message.js',
    'src/codex-detail.js',
    'src/codex-forks.js',
    'src/codex-goal.js',
    'src/codex-logical.js',
    'src/codex-presentation-context.js',
    'src/codex-search.js',
    'src/codex-source.js',
    'src/codex-turn-items.js',
    'src/codex-tool-identity.js',
    'src/codex-stop-agent.js',
    'src/codex-turn-lineage.js',
    'src/codex-configuration.js',
    'src/deepseek-harness.js',
    'src/opencode.js',
    'src/opencode-storage.js',
    'src/opencode-logical.js',
    'src/opencode-detail.js',
    'src/workbuddy.js',
    'src/workbuddy-desktop-origin.js',
    'src/workbuddy-storage.js',
    'src/workbuddy-logical.js',
    'src/workbuddy-detail.js',
    'src/qoder.js',
    'src/qoder-storage.js',
    'src/qoder-logical.js',
    'src/qoder-detail.js',
    'src/qoder-images.js',
    'src/qoder-desktop-titles.js',
    'src/antigravity.js',
    'src/antigravity-storage.js',
    'src/antigravity-metadata.js',
    'src/antigravity-logical.js',
    'src/antigravity-detail.js',
    'src/sqlite-metadata-snapshot.js',
    'src/index-resources.js',
    'src/index-refresh.js',
    'src/project-path-context.js',
    'src/pi.js',
    'src/pi-navigation.js',
    'src/pi-images.js',
    'src/pi-reading-presentation.js',
    'src/pi-detail.js',
    'src/pi-logical.js',
    'src/pi-storage.js',
    'src/pi-native-tools.js',
    'src/pi-native-statistics.js',
    'src/pi-recorded-state.js',
    'src/pi-nested-calls.js',
    'src/deepseek-harness-detail.js',
    'src/deepseek-harness-storage.js',
    'src/deepseek-harness-sqlite.js',
    'src/deepseek-sqlite-snapshots.js',
    'src/deepseek-snapshot-files.js',
    'src/sqlite-errors.js',
    'src/deepseek-harness-stream.js',
    'src/deepseek-shell-result.js',
    'src/deepseek-subagents.js',
    'src/codex-tool-lifecycle-contract.js',
    'src/codex.js',
    'src/codex-legacy-raw-owners.js',
    'src/codex-async-message.js',
    'src/codex-attachments.js',
    'src/codex-audio-detail.js',
    'src/codex-external-input.js',
    'src/codex-persisted-history.js',
    'src/codex-rollout-storage.js',
    'src/codex-rollout-history.js',
    'src/codex-current-rollout.js',
    'src/codex-rollout-snapshots.js',
    'src/folding.js',
    'src/review-lifecycle.js',
    'src/runtime-capacity.js',
    'src/runtime-diagnostics.js',
    'src/index-revision-lease.js',
    'src/legacy-raw-owner-budget.js',
    'src/materialization-observer.js',
    'src/materialized-session-owner.js',
    'src/session-prewarm.js',
    'src/project-query-store.js',
    'src/project-query-row.js',
    'src/project-query-disk.js',
    'src/plain-value-stream.js',
    'src/search-text-stream.js',
    'src/search-json.js',
    'src/session-query.js',
    'src/source-access.js',
    'src/source-adapters.js',
    'src/source-diagnostics.js',
    'src/shared/agent-coordination.js',
    'src/shared/background-terminal-presentation.js',
    'src/shared/command-highlighting.js',
    'src/shared/canonical-schema.js',
    'src/shared/code-mode-detail-contract.js',
    'src/shared/code-mode-presentation-context.js',
    'src/shared/detail-purpose.js',
    'src/shared/detail-readback.js',
    'src/shared/detail-navigation.js',
    'src/shared/code-mode-presentation-contract.js',
    'src/shared/code-mode-tools.js',
    'src/shared/codex-markdown.js',
    'src/shared/codex-search-filters.js',
    'src/shared/codex-source-stat.js',
    'src/shared/collaboration-navigation.js',
    'src/shared/folding.js',
    'src/shared/fs-path.js',
    'src/shared/i18n.js',
    'src/shared/logical-detail-contract.js',
    'src/shared/logical-detail-sanitizer.js',
    'src/shared/plan-facet.js',
    'src/shared/project-root.js',
    'src/shared/project-path.js',
    'src/shared/query-pagination.js',
    'src/shared/search-text-stream.js',
    'src/shared/session-search.js',
    'src/shared/source-reference-presentation.js',
    'src/shared/static-projection.js',
    'src/shared/static-metadata.js',
    'src/shared/static-query.js',
    'src/shared/static-reference-resolution.js',
    'src/shared/static-reference.js',
    'src/shared/terminal-text.js',
    'src/shared/transcript-markdown.js',
    'src/shared/transcript-math.js',
    'src/source-adapter-contract.js',
    'src/static-agent-text.js',
    'src/static-overlay.js',
    'src/static-overlay-viewer.js',
    'src/static-overlay-viewer.css',
    'src/static-export-files.js',
    'src/static-export.js',
    'src/static-query-snapshot.js',
    'src/frozen-export-context.js',
  ].sort();
  assert.deepEqual(files, approvedFiles);

  const reachableSkillFiles = verifyPackagedHistorySkill(repoRoot);
  assert.deepEqual(reachableSkillFiles, files.filter((file) => file.startsWith('skills/history-retrieval/')),
    'Every packaged skill reference must resolve, and every shipped skill file must be reachable');

  const forbiddenPrefixes = [
    'e2e/',
    'scripts/',
    'src/browser/',
    'test/',
  ];
  for (const file of files) {
    assert.equal(file, file.replace(/\\/g, '/'));
    assert.equal(forbiddenPrefixes.some((prefix) => file.startsWith(prefix)), false, `${file} should not be included in the package`);
    assert.equal(file.endsWith('.map'), false, `${file} source maps should not be included in the package`);
  }

  const forbiddenFiles = new Set([
    'AGENTS.md',
    'restart-default.cmd',
  ]);
  for (const file of forbiddenFiles) {
    assert.equal(fileSet.has(file), false, `${file} should not be included in the package`);
  }
});

test('package smoke state predicate requires final app state payload', () => {
  assert.equal(isPackageStatePayload({ statusCode: 200, json: { sourceKind: 'antigravity',
    totals: {}, supportedLocales: ['en', 'zh-CN'], eventKinds: {}, projectSelected: true }, body: '{}' }), true);
  assert.equal(isPackageStatePayload({ statusCode: 200, json: { sourceKind: 'antigravity',
    totals: {}, supportedLocales: ['en', 'zh-CN'], eventKinds: {}, codeModeRequests: [], projectSelected: true }, body: '{}' }), false);
  assert.equal(isPackageStatePayload({ statusCode: 200, json: { sourceKind: 'qoder',
    totals: {}, supportedLocales: ['en', 'zh-CN'], eventKinds: {}, projectSelected: true }, body: '{}' }), true);
  assert.equal(isPackageStatePayload({ statusCode: 200, json: { sourceKind: 'qoder',
    totals: {}, supportedLocales: ['en', 'zh-CN'], eventKinds: {}, codeModeRequests: [], projectSelected: true }, body: '{}' }), false);
  assert.equal(isPackageStatePayload({ statusCode: 200, json: { sourceKind: 'workbuddy',
    totals: {}, supportedLocales: ['en', 'zh-CN'], eventKinds: {}, projectSelected: true }, body: '{}' }), true);
  assert.equal(isPackageStatePayload({ statusCode: 200, json: { sourceKind: 'workbuddy',
    totals: {}, supportedLocales: ['en', 'zh-CN'], eventKinds: {}, codeModeRequests: [], projectSelected: true }, body: '{}' }), false);
  assert.equal(isPackageStatePayload({ statusCode: 200, json: { sourceKind: 'opencode',
    totals: {}, supportedLocales: ['en', 'zh-CN'], eventKinds: {}, projectSelected: true }, body: '{}' }), true);
  assert.equal(isPackageStatePayload({ statusCode: 200, json: { sourceKind: 'opencode',
    totals: {}, supportedLocales: ['en', 'zh-CN'], eventKinds: {}, codeModeRequests: [], projectSelected: true }, body: '{}' }), false);
  assert.equal(isPackageStatePayload({
    statusCode: 202,
    json: { job: { id: '1', status: 'running' } },
    body: '{"job":{"id":"1","status":"running"}}',
  }), false);

  assert.equal(isPackageStatePayload({
    statusCode: 200,
    json: {
      sourceKind: 'codex',
      totals: {},
      supportedLocales: ['en', 'zh-CN'],
      eventKinds: {},
      codeModeRequests: [],
      projectSelected: true,
    },
    body: '{}',
  }), true);

  assert.equal(isPackageStatePayload({
    statusCode: 200,
    json: {
      sourceKind: 'claude-code',
      totals: {},
      supportedLocales: ['en', 'zh-CN'],
      eventKinds: {},
      projectSelected: true,
    },
    body: '{}',
  }), true);

  assert.equal(isPackageStatePayload({
    statusCode: 200,
    json: {
      sourceKind: 'claude-code',
      totals: {},
      supportedLocales: ['en', 'zh-CN'],
      eventKinds: {},
      codeModeRequests: [],
      projectSelected: true,
    },
    body: '{}',
  }), false);
});

test('package smoke waits past a 202 indexing job before passing state', async () => {
  const statePayload = {
    sourceKind: 'codex',
    totals: {},
    supportedLocales: ['en', 'zh-CN'],
    eventKinds: {},
    codeModeRequests: [],
    projectSelected: true,
  };
  let stateCalls = 0;
  const requestedUrls = [];

  const result = await waitForPackageState('http://127.0.0.1:12345', {
    timeoutMs: 1000,
    pollIntervalMs: 1,
    requestJson: async (url) => {
      requestedUrls.push(url);
      if (url.endsWith('/api/state')) {
        stateCalls += 1;
        if (stateCalls === 1) {
          return {
            statusCode: 202,
            json: { job: { id: 'job-1', status: 'running' } },
            body: '{"job":{"id":"job-1","status":"running"}}',
          };
        }
        return {
          statusCode: 200,
          json: statePayload,
          body: JSON.stringify(statePayload),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(result.json, statePayload);
  assert.deepEqual(requestedUrls, [
    'http://127.0.0.1:12345/api/state',
    'http://127.0.0.1:12345/api/state',
  ]);
});

test('package smoke reports indexing failure after an initial 202 state response', async () => {
  let stateCalls = 0;
  await assert.rejects(waitForPackageState('http://127.0.0.1:12345', {
    timeoutMs: 1000,
    pollIntervalMs: 1,
    requestJson: async (url) => {
      if (url.endsWith('/api/state')) {
        stateCalls += 1;
        if (stateCalls === 1) {
          return {
            statusCode: 202,
            json: { job: { id: 'job-1', status: 'running' } },
            body: '{"job":{"id":"job-1","status":"running"}}',
          };
        }
        return {
          statusCode: 409,
          json: { error: 'Project not selected' },
          body: '{"error":"Project not selected"}',
        };
      }
      if (url.endsWith('/api/project/status?jobId=job-1')) {
        return {
          statusCode: 200,
          json: { job: { id: 'job-1', status: 'failed', error: 'synthetic failure' } },
          body: '{"job":{"id":"job-1","status":"failed","error":"synthetic failure"}}',
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  }), /Indexing job failed during package smoke: synthetic failure/);
});
