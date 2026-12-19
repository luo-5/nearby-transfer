'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const rootDir = path.join(__dirname, '..');
const scanRoots = ['src', 'test', 'scripts'];
const excludedDirs = new Set(['node_modules', 'vendor', 'dev', 'dist', 'build', '.git']);
const extensions = new Set(['.js', '.cjs', '.mjs']);

function collectFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (excludedDirs.has(entry.name)) continue;
      collectFiles(path.join(dir, entry.name), out);
    } else if (entry.isFile() && extensions.has(path.extname(entry.name))) {
      out.push(path.join(dir, entry.name));
    }
  }
}

const files = [];
for (const rel of scanRoots) {
  collectFiles(path.join(rootDir, rel), files);
}
files.sort();

let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) {
    failed += 1;
  }
}

if (failed > 0) {
  console.error(`check-syntax: ${failed} of ${files.length} file(s) failed syntax check`);
  process.exit(1);
}
console.log(`check-syntax: ${files.length} file(s) passed`);
