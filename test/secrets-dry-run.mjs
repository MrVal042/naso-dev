#!/usr/bin/env node
// Runs the gate's content rules over every tracked file of real repositories, as though
// every line were being committed, and prints how often each rule fires.
//
// A rule that fires on ordinary code teaches people to ignore the gate, so a change to the
// secret rules is measured here before it ships: the numbers go in the pull request.
// It prints the path, line and rule of each finding, never the matched text, so the output
// is safe to paste. Not a test: `npm test` runs only *.test.mjs.
//
//   node test/secrets-dry-run.mjs <repo> [<repo> …]          counts by rule
//   node test/secrets-dry-run.mjs --list <repo> [<repo> …]   and every finding

import { readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { scanAddedLines } from '../tooling/lib.mjs';
import { scanCodeAssignments, isTestPath } from '../tooling/validate.mjs';

// As the gate does: in a test file these warn, everywhere else they refuse.
const WARN_IN_TESTS = new Set(['JWT', 'URL_PASSWORD']);

const args = process.argv.slice(2);
const list = args.includes('--list');
const repos = args.filter((arg) => arg !== '--list');
if (repos.length === 0) {
  console.error('usage: node test/secrets-dry-run.mjs [--list] <repo> [<repo> …]');
  process.exit(2);
}

const byRule = {};
let fileCount = 0;
let lineCount = 0;
for (const repo of repos) {
  const ls = spawnSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (ls.status !== 0) {
    console.error(`${repo}: not a git repository, skipped`);
    continue;
  }
  const files = new Map();
  for (const file of ls.stdout.split('\0').filter(Boolean)) {
    const full = path.join(repo, file);
    try {
      // Large and binary files are what the staged diff skips too.
      if (statSync(full).size > 1_000_000) continue;
      const bytes = readFileSync(full);
      if (bytes.includes(0)) continue;
      const lines = bytes.toString('utf8').split('\n');
      files.set(file, lines.map((text, i) => ({ text: text.replace(/\r$/, ''), line: i + 1 })));
      fileCount += 1;
      lineCount += lines.length;
    } catch {
      // A submodule or a file deleted since the index was written.
    }
  }
  const shaped = new Set();
  const hits = scanAddedLines(files);
  for (const hit of hits) shaped.add(`${hit.path}:${hit.line}`);
  for (const hit of scanCodeAssignments(files)) if (!shaped.has(`${hit.path}:${hit.line}`)) hits.push(hit);
  for (const hit of hits) {
    const label = WARN_IN_TESTS.has(hit.rule) && isTestPath(hit.path) ? `${hit.rule} (warn, test file)` : hit.rule;
    byRule[label] = (byRule[label] ?? 0) + 1;
    if (list) console.log(`${path.basename(path.resolve(repo))}/${hit.path}:${hit.line}  ${label}`);
  }
}

console.log(`${fileCount} files, ${lineCount} lines in ${repos.length} repositories`);
const rules = Object.entries(byRule).sort(([, a], [, b]) => b - a);
if (rules.length === 0) console.log('no findings');
for (const [rule, count] of rules) console.log(`${String(count).padStart(6)}  ${rule}`);
