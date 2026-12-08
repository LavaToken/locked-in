#!/usr/bin/env node
/*
 * Sanity-checks extension/: every file referenced by the manifest and by the
 * HTML pages exists. Cross-platform:  node scripts/check-manifest.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'extension');
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const refs = new Set([
  manifest.background.service_worker,
  manifest.action.default_popup,
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
]);
for (const war of manifest.web_accessible_resources) for (const r of war.resources) if (!r.includes('*')) refs.add(r);

for (const html of fs.readdirSync(dir).filter((f) => f.endsWith('.html'))) {
  const src = fs.readFileSync(path.join(dir, html), 'utf8');
  for (const m of src.matchAll(/(?:src|href)="([^"#:]+)"/g)) refs.add(m[1]);
}
const bg = fs.readFileSync(path.join(dir, manifest.background.service_worker), 'utf8');
for (const m of bg.matchAll(/'(lib\/[^']+\.js)'/g)) refs.add(m[1]);

let missing = 0;
for (const r of refs) {
  if (!fs.existsSync(path.join(dir, r))) {
    console.error('missing: ' + r);
    missing++;
  }
}
if (missing) process.exit(1);
console.log('manifest OK: ' + refs.size + ' referenced files present');
