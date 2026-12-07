#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { compareText, sha256 } = require('../src/static-export-files');
const { exportStaticSite } = require('../src/static-export');
const { createStaticExportFixture } = require('./static-export-fixture');

async function readTree(root) {
  const files = [];
  async function visit(relative) {
    const listing = await fs.readdir(path.join(root, relative), { withFileTypes: true });
    for (const entry of listing) {
      const file = [relative, entry.name].filter(Boolean).join('/');
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) files.push(file);
      else throw new Error(`Unexpected export entry: ${file}`);
    }
  }
  await visit('');
  return Promise.all(files.sort(compareText).map(async (file) => {
    const bytes = await fs.readFile(path.join(root, file));
    return { path: file, bytes: bytes.length, sha256: sha256(bytes) };
  }));
}

async function main() {
  const fixture = await createStaticExportFixture();
  try {
    const out = path.join(fixture.directory, 'site');
    await exportStaticSite({ source: 'codex', codexHome: fixture.codexHome, repo: fixture.repo, projectPathSemantics: 'posix',
      agentText: true, out });
    const files = await readTree(out);
    if (process.env.STATIC_EXPORT_TREE_ENTRIES) {
      await fs.writeFile(process.env.STATIC_EXPORT_TREE_ENTRIES, `${JSON.stringify(files, null, 2)}\n`);
    }
    process.stdout.write(`${sha256(JSON.stringify(files))}\n`);
  } finally {
    await fs.rm(fixture.directory, { recursive: true, force: true });
  }
}

if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; });

module.exports = { readTree };
