#!/usr/bin/env node
/**
 * Antigravity Stop hook: lightweight one-shot `npm test` check when core code changed.
 * Strictly guarded by `continuationActive` so it warns at most once and never traps the agent in a loop.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function resolveRepoRoot(payload) {
  const candidates = [
    path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..'),
    payload.cwd,
    ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'server.js')) && fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
  }
  return candidates[0] || process.cwd();
}

function hasRelevantChanges(repoRoot) {
  try {
    const out = execFileSync('git', ['status', '--porcelain=v1', '-uall'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 3000,
    });
    for (const line of out.split('\n')) {
      if (!line || line.length < 4) continue;
      let rel = line.slice(3).trim();
      if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
      rel = rel.replace(/\\/g, '/');
      if (
        rel === 'server.js' ||
        rel === 'index.html' ||
        rel === 'public/index.html' ||
        rel === 'tests/property.test.js' ||
        rel.startsWith('client/') ||
        rel.startsWith('scripts/')
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function main() {
  const raw = readStdin();
  let payload = {};
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    return emit({});
  }

  // Only run on normal turn completion, and never repeat if a Stop continuation already fired.
  if (payload.terminationReason !== 'NO_TOOL_CALL' || payload.continuationActive === true) {
    return emit({});
  }

  const repoRoot = resolveRepoRoot(payload);
  if (!fs.existsSync(path.join(repoRoot, 'node_modules', 'ws'))) {
    return emit({});
  }
  if (!hasRelevantChanges(repoRoot)) {
    return emit({});
  }

  const res = spawnSync(process.execPath, ['--test', 'tests/property.test.js'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 38000,
  });

  if (res.status === 0) {
    return emit({});
  }

  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const interesting = combined
    .split('\n')
    .filter((line) => /not ok |error:|AssertionError|ERR_TEST_FAILURE|# fail /i.test(line))
    .slice(0, 10)
    .join('\n')
    .slice(0, 800);

  return emit({
    decision: 'continue',
    reason:
      `⚠️ One-shot test check: \`npm test\` failed after edits to core files.\n` +
      `${interesting || 'Run `npm test` to inspect the failure.'}\n` +
      `Either fix the failing test(s) or report the failure clearly to the user (this warning will not repeat).`,
  });
}

main();
