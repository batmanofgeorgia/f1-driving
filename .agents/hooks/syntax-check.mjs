#!/usr/bin/env node
/**
 * Antigravity PostInvocation hook: fast JS syntax check for modified project files.
 * - Validates inline <script> blocks in index.html (skipped cleanly if split into external modules).
 * - Validates server.js and any modified JS files under client/ or scripts/.
 * - Non-blocking: injects a debounced systemMessage warning on syntax error.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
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

function getModifiedFiles(repoRoot) {
  try {
    const out = execFileSync('git', ['status', '--porcelain=v1', '-uall'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 3000,
    });
    const files = new Set();
    for (const line of out.split('\n')) {
      if (!line || line.length < 4) continue;
      const status = line.slice(0, 2);
      if (status.includes('D')) continue;
      let rel = line.slice(3).trim();
      if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
      if (rel) files.add(rel.replace(/\\/g, '/'));
    }
    return [...files];
  } catch {
    return [];
  }
}

function checkHtmlScripts(absPath, relPath) {
  const errors = [];
  const html = fs.readFileSync(absPath, 'utf8');
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  let blockIndex = 0;

  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1] || '';
    const code = match[2] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const typeMatch = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
    const scriptType = typeMatch ? typeMatch[1].toLowerCase() : '';
    if (scriptType && scriptType !== 'text/javascript' && scriptType !== 'application/javascript' && scriptType !== 'module') {
      continue;
    }
    if (!code.trim()) continue;
    blockIndex += 1;
    const prefix = html.slice(0, match.index + match[0].indexOf('>') + 1);
    const lineOffset = prefix.split('\n').length - 1;

    if (scriptType === 'module') {
      const res = spawnSync(process.execPath, ['--input-type=module', '--check'], {
        input: code,
        encoding: 'utf8',
        timeout: 4000,
      });
      if (res.status !== 0) {
        const msg = (res.stderr || res.stdout || 'ESM syntax error').trim().split('\n').slice(0, 4).join(' | ');
        errors.push(`${relPath} (module <script> #${blockIndex}, starts at L${lineOffset + 1}): ${msg}`);
      }
    } else {
      try {
        new vm.Script(code, { filename: `${relPath}:<script>#${blockIndex}`, lineOffset });
      } catch (err) {
        const stackLine = (err.stack || '').split('\n').slice(0, 3).join(' | ');
        errors.push(`${relPath}: ${stackLine || err.message}`);
      }
    }
  }
  return errors;
}

function checkJsFile(absPath, relPath) {
  const res = spawnSync(process.execPath, ['--check', absPath], {
    encoding: 'utf8',
    timeout: 4000,
  });
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || 'JS syntax error').trim().split('\n').slice(0, 4).join(' | ');
    return [`${relPath}: ${msg}`];
  }
  return [];
}

function getStateFile(payload) {
  if (!payload.artifactDirectoryPath) return null;
  const scratchDir = path.join(payload.artifactDirectoryPath, 'scratch');
  try {
    fs.mkdirSync(scratchDir, { recursive: true });
    return path.join(scratchDir, '.f1_syntax_hook_state.json');
  } catch {
    return null;
  }
}

function readState(stateFile) {
  if (!stateFile) return {};
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(stateFile, state) {
  if (!stateFile) return;
  try {
    fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
  } catch {}
}

function main() {
  const raw = readStdin();
  let payload = {};
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    return emit({});
  }

  const repoRoot = resolveRepoRoot(payload);
  const modified = getModifiedFiles(repoRoot);
  const targets = modified.filter((rel) =>
    rel === 'index.html' ||
    rel === 'public/index.html' ||
    rel === 'server.js' ||
    /^client\/.*\.(?:m?js)$/.test(rel) ||
    /^scripts\/.*\.(?:m?js)$/.test(rel)
  );

  const stateFile = getStateFile(payload);
  const convKey = payload.conversationId || 'default';
  const state = readState(stateFile);

  if (targets.length === 0) {
    if (state[convKey]) {
      delete state[convKey];
      writeState(stateFile, state);
    }
    return emit({});
  }

  const errors = [];
  for (const rel of targets) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    if (rel.endsWith('.html')) {
      errors.push(...checkHtmlScripts(abs, rel));
    } else {
      errors.push(...checkJsFile(abs, rel));
    }
  }

  if (errors.length === 0) {
    if (state[convKey]) {
      delete state[convKey];
      writeState(stateFile, state);
    }
    return emit({});
  }

  const digest = crypto.createHash('sha256').update(errors.join('\n')).digest('hex');
  if (state[convKey] === digest) {
    return emit({});
  }
  state[convKey] = digest;
  writeState(stateFile, state);

  return emit({
    injectSteps: [
      {
        systemMessage: {
          systemMessage:
            `⚠️ JS syntax warning detected after edits (non-blocking):\n- ${errors.join('\n- ')}\nFix the syntax issue before finishing.`,
        },
      },
    ],
  });
}

main();
