#!/usr/bin/env node
/**
 * Antigravity PreToolUse hook: lightweight, non-blocking safety warnings.
 * Never returns "deny" — uses "ask" with a clear warning reason so the user/model stays in control.
 */

import fs from 'node:fs';
import path from 'node:path';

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

function countBaselineExemptions(jsonText) {
  try {
    const parsed = JSON.parse(jsonText);
    const ex = parsed && parsed.exemptions ? parsed.exemptions : {};
    const axe = Array.isArray(ex.axe) ? ex.axe.length : 0;
    const kb = Array.isArray(ex.keyboard) ? ex.keyboard.length : 0;
    const contrast = Array.isArray(ex.contrast) ? ex.contrast.length : 0;
    return axe + kb + contrast;
  } catch {
    return null;
  }
}

function checkRunCommand(args) {
  const cmd = String(args.CommandLine || '');
  if (!/\bgcloud\s+run\s+deploy\b/i.test(cmd)) return null;

  const warnings = [];
  if (!/--max-instances(?:=|\s+)1(?:\s|$)/.test(cmd)) {
    warnings.push('missing `--max-instances=1` (scaling above 1 splits in-memory WebSocket lobbies)');
  }
  const regionMatch = cmd.match(/--region(?:=|\s+)([^\s]+)/);
  if (!regionMatch) {
    warnings.push('missing `--region europe-central2`');
  } else if (regionMatch[1] !== 'europe-central2') {
    warnings.push(`region is \`${regionMatch[1]}\` instead of \`europe-central2\``);
  }
  if (/--set-env-vars\b/.test(cmd)) {
    warnings.push('uses `--set-env-vars` (replaces all existing env vars; prefer `--update-env-vars` to keep SUPABASE_* intact)');
  }

  if (warnings.length === 0) return null;
  return `⚠️ Cloud Run deploy warning: ${warnings.join('; ')}. Confirm if you want to proceed anyway.`;
}

function checkBaselineEdit(toolName, args) {
  const targetFile = String(args.TargetFile || '').replace(/\\/g, '/');
  if (!targetFile.endsWith('tests/a11y-baseline.json')) return null;

  const currentText = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf8') : null;
  const currentCount = currentText ? countBaselineExemptions(currentText) : 0;

  let proposedText = null;
  if (toolName === 'write_to_file') {
    proposedText = String(args.CodeContent || '');
  } else if (toolName === 'replace_file_content' && currentText) {
    const target = String(args.TargetContent || '');
    const replacement = String(args.ReplacementContent || '');
    if (target && currentText.includes(target)) {
      proposedText = currentText.replace(target, replacement);
    }
  }

  if (proposedText === null) return null;
  const nextCount = countBaselineExemptions(proposedText);
  if (nextCount !== null && currentCount !== null && nextCount > currentCount) {
    return `⚠️ Accessibility ratchet warning: this edit increases exemptions in tests/a11y-baseline.json (${currentCount} -> ${nextCount}). Fix the a11y issue in code instead, or confirm to proceed.`;
  }
  return null;
}

function checkSchemaEdit(toolName, args) {
  const targetFile = String(args.TargetFile || '').replace(/\\/g, '/');
  if (!targetFile.endsWith('supabase/schema.sql')) return null;

  const content = toolName === 'write_to_file'
    ? String(args.CodeContent || '')
    : String(args.ReplacementContent || '');

  const triggers = [];
  if (/\bDROP\s+TABLE\b/i.test(content)) triggers.push('DROP TABLE');
  if (/\bTRUNCATE\b/i.test(content)) triggers.push('TRUNCATE');
  if (/\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(content)) triggers.push('DISABLE ROW LEVEL SECURITY');

  if (triggers.length === 0) return null;
  return `⚠️ Supabase schema warning: detected ${triggers.join(', ')} in ${path.basename(targetFile)}. Confirm before modifying database safety constraints.`;
}

function main() {
  const raw = readStdin();
  let payload = {};
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    return emit({});
  }

  const toolCall = payload.toolCall || {};
  const toolName = String(toolCall.name || '');
  const args = toolCall.args || {};

  let warning = null;
  if (toolName === 'run_command') {
    warning = checkRunCommand(args);
  } else if (toolName === 'replace_file_content' || toolName === 'write_to_file') {
    warning = checkBaselineEdit(toolName, args) || checkSchemaEdit(toolName, args);
  }

  if (warning) {
    return emit({
      decision: 'ask',
      reason: warning,
    });
  }
  return emit({});
}

main();
