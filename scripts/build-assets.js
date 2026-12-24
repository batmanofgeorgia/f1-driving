'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const CLIENT_DIR = path.join(ROOT, 'client');
const STATIC_DIR = path.join(ROOT, 'public', 'static');

function contentHash(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);
}

function minifyCss(css) {
  // Preserve strings while stripping comments and collapsing whitespace safely (keeping calc() + / - spaces intact)
  let out = '';
  let i = 0;
  const n = css.length;
  while (i < n) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = css[i];
        out += c;
        i++;
        if (c === '\\' && i < n) { out += css[i]; i++; continue; }
        if (c === q) break;
      }
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      i += 2;
      while (i < n && !(css[i] === '*' && css[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '\r' || ch === '\n' || ch === '\t' || ch === ' ') {
      while (i < n && (css[i] === '\r' || css[i] === '\n' || css[i] === '\t' || css[i] === ' ')) i++;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  // Safe punctuation trimming (outside strings: our CSS has no {:;}, inside quotes except content: "✓ ")
  // Do a string-aware pass for punctuation spacing
  let res = '';
  i = 0;
  const m = out.length;
  while (i < m) {
    const ch = out[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      res += ch;
      i++;
      while (i < m) {
        const c = out[i];
        res += c;
        i++;
        if (c === '\\' && i < m) { res += out[i]; i++; continue; }
        if (c === q) break;
      }
      continue;
    }
    if (ch === ' ') {
      const prev = res[res.length - 1] || '';
      const next = out[i + 1] || '';
      if ('{}:;,>~'.includes(prev) || '{}:;,>~'.includes(next)) {
        i++;
        continue;
      }
    }
    if (ch === ';' && out[i + 1] === '}') {
      i++;
      continue;
    }
    res += ch;
    i++;
  }
  return res.trim();
}

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'of', 'else', 'do'
]);

function canPrecedeRegex(prevToken) {
  if (!prevToken) return true;
  if (REGEX_PREV_KEYWORDS.has(prevToken)) return true;
  const last = prevToken[prevToken.length - 1];
  return '([{,;:?=!&|+-*%^~<>'.includes(last);
}

function minifyJs(code) {
  let out = '';
  let i = 0;
  const n = code.length;
  let prevToken = '';
  const templateBraceStack = [];

  function readTokenWord(start) {
    let j = start;
    while (j < n && /[A-Za-z0-9_$]/.test(code[j])) j++;
    return code.slice(start, j);
  }

  while (i < n) {
    const ch = code[i];

    // String literals
    if (ch === '"' || ch === "'") {
      const q = ch;
      let lit = ch;
      i++;
      while (i < n) {
        const c = code[i];
        lit += c;
        i++;
        if (c === '\\' && i < n) { lit += code[i]; i++; continue; }
        if (c === q) break;
      }
      out += lit;
      prevToken = '""';
      continue;
    }

    // Template literals
    if (ch === '`') {
      out += '`';
      i++;
      while (i < n) {
        const c = code[i];
        if (c === '\\' && i + 1 < n) {
          out += c + code[i + 1];
          i += 2;
          continue;
        }
        if (c === '`') {
          out += '`';
          i++;
          prevToken = '``';
          break;
        }
        if (c === '$' && code[i + 1] === '{') {
          out += '${';
          i += 2;
          templateBraceStack.push(0);
          prevToken = '{';
          break;
        }
        out += c;
        i++;
      }
      continue;
    }

    // Resume template literal when closing `${ ... }`
    if (ch === '}' && templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === 0) {
      templateBraceStack.pop();
      out += '}';
      i++;
      while (i < n) {
        const c = code[i];
        if (c === '\\' && i + 1 < n) {
          out += c + code[i + 1];
          i += 2;
          continue;
        }
        if (c === '`') {
          out += '`';
          i++;
          prevToken = '``';
          break;
        }
        if (c === '$' && code[i + 1] === '{') {
          out += '${';
          i += 2;
          templateBraceStack.push(0);
          prevToken = '{';
          break;
        }
        out += c;
        i++;
      }
      continue;
    }

    // Track nested braces inside template expressions
    if (ch === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]++;
      out += '{';
      prevToken = '{';
      i++;
      continue;
    }
    if (ch === '}' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]--;
      out += '}';
      prevToken = '}';
      i++;
      continue;
    }

    // Single-line comment
    if (ch === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < n && code[i] !== '\n') i++;
      continue;
    }

    // Multi-line comment
    if (ch === '/' && code[i + 1] === '*') {
      let hasNewline = false;
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n') hasNewline = true;
        i++;
      }
      i += 2;
      out += hasNewline ? '\n' : ' ';
      continue;
    }

    // Regex literal
    if (ch === '/' && canPrecedeRegex(prevToken)) {
      let lit = '/';
      i++;
      let inClass = false;
      while (i < n) {
        const c = code[i];
        lit += c;
        i++;
        if (c === '\\' && i < n) { lit += code[i]; i++; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
      }
      while (i < n && /[a-z]/i.test(code[i])) { lit += code[i]; i++; }
      out += lit;
      prevToken = '//';
      continue;
    }

    // Newlines: collapse consecutive blank lines and trim trailing horizontal spaces
    if (ch === '\r' || ch === '\n') {
      while (i < n && (code[i] === '\r' || code[i] === '\n' || code[i] === ' ' || code[i] === '\t')) i++;
      if (out.length > 0 && out[out.length - 1] !== '\n') out += '\n';
      continue;
    }

    // Horizontal whitespace: collapse runs to single space (or omit right after newline)
    if (ch === ' ' || ch === '\t') {
      while (i < n && (code[i] === ' ' || code[i] === '\t')) i++;
      if (out.length > 0 && out[out.length - 1] !== '\n' && out[out.length - 1] !== ' ') {
        out += ' ';
      }
      continue;
    }

    // Identifiers / numbers
    if (/[A-Za-z0-9_$]/.test(ch)) {
      const word = readTokenWord(i);
      out += word;
      prevToken = word;
      i += word.length;
      continue;
    }

    out += ch;
    prevToken = ch;
    i++;
  }
  return out.trim() + '\n';
}

function minifyHtml(html) {
  // Strip HTML comments and trim per-line indentation while preserving <style> contents intact
  const stylePlaceholder = '__STYLE_BLOCK_HOLD__';
  const styleBlocks = [];
  let work = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (m) => {
    styleBlocks.push(m);
    return `${stylePlaceholder}${styleBlocks.length - 1}__`;
  });
  work = work.replace(/<!--[\s\S]*?-->/g, '');
  work = work
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .replace(/>\n</g, '><');
  for (let i = 0; i < styleBlocks.length; i++) {
    work = work.replace(`${stylePlaceholder}${i}__`, styleBlocks[i]);
  }
  return work + '\n';
}

function buildAssets() {
  fs.mkdirSync(STATIC_DIR, { recursive: true });

  const criticalCss = minifyCss(fs.readFileSync(path.join(CLIENT_DIR, 'styles', 'critical.css'), 'utf8'));
  const cssEntries = [
    { key: 'joinCss', name: 'join', src: path.join(CLIENT_DIR, 'styles', 'join.css') },
    { key: 'appCss', name: 'app', src: path.join(CLIENT_DIR, 'styles', 'app.css') }
  ];
  const jsEntries = [
    { key: 'bootstrap', name: 'bootstrap', src: path.join(CLIENT_DIR, 'js', 'bootstrap.js') },
    { key: 'session', name: 'session', src: path.join(CLIENT_DIR, 'js', 'session.js') },
    { key: 'qr', name: 'qr', src: path.join(CLIENT_DIR, 'js', 'qr.js') },
    { key: 'drawEditor', name: 'draw-editor', src: path.join(CLIENT_DIR, 'js', 'draw-editor.js') },
    { key: 'trackBaker', name: 'track-baker', src: path.join(CLIENT_DIR, 'js', 'track-baker.js') },
    { key: 'raceRenderer', name: 'race-renderer', src: path.join(CLIENT_DIR, 'js', 'race-renderer.js') }
  ];

  const writtenFiles = new Set();
  const assetUrls = {};

  for (const entry of cssEntries) {
    const raw = fs.readFileSync(entry.src, 'utf8');
    const min = minifyCss(raw);
    const hash = contentHash(Buffer.from(min, 'utf8'));
    const filename = `${entry.name}.${hash}.css`;
    const outPath = path.join(STATIC_DIR, filename);
    fs.writeFileSync(outPath, min, 'utf8');
    writtenFiles.add(filename);
    assetUrls[entry.key] = `/static/${filename}`;
  }

  for (const entry of jsEntries) {
    const raw = fs.readFileSync(entry.src, 'utf8');
    const min = minifyJs(raw);
    const hash = contentHash(Buffer.from(min, 'utf8'));
    const filename = `${entry.name}.${hash}.js`;
    const outPath = path.join(STATIC_DIR, filename);
    fs.writeFileSync(outPath, min, 'utf8');
    // Validate syntax of generated ES module using Node's V8 ES module parser
    execFileSync(process.execPath, ['--input-type=module', '--check'], { input: min, stdio: ['pipe', 'pipe', 'pipe'] });
    writtenFiles.add(filename);
    assetUrls[entry.key] = `/static/${filename}`;
  }

  // Remove stale hashed assets
  for (const existing of fs.readdirSync(STATIC_DIR)) {
    if ((existing.endsWith('.css') || existing.endsWith('.js')) && !writtenFiles.has(existing)) {
      fs.unlinkSync(path.join(STATIC_DIR, existing));
    }
  }

  const runtimeAssetMap = {
    appCss: assetUrls.appCss,
    session: assetUrls.session,
    qr: assetUrls.qr,
    drawEditor: assetUrls.drawEditor,
    trackBaker: assetUrls.trackBaker,
    raceRenderer: assetUrls.raceRenderer
  };
  const escapedMetaJson = JSON.stringify(runtimeAssetMap).replace(/"/g, '&quot;');

  let html = fs.readFileSync(path.join(CLIENT_DIR, 'index.template.html'), 'utf8');
  html = html
    .replace('__F1_ASSETS_JSON__', escapedMetaJson)
    .replace('__CRITICAL_CSS__', criticalCss)
    .replace('__JOIN_CSS__', assetUrls.joinCss)
    .replace('__BOOTSTRAP_JS__', assetUrls.bootstrap);

  const minHtml = minifyHtml(html);
  fs.writeFileSync(path.join(ROOT, 'index.html'), minHtml, 'utf8');

  return {
    indexHtmlBytes: Buffer.byteLength(minHtml, 'utf8'),
    assets: assetUrls
  };
}

if (require.main === module) {
  const result = buildAssets();
  console.log('Built static assets:');
  console.log('  index.html:', result.indexHtmlBytes, 'B');
  for (const [k, url] of Object.entries(result.assets)) {
    const p = path.join(ROOT, 'public', url.slice(1));
    console.log(`  ${k.padEnd(13)} -> ${url} (${fs.statSync(p).size} B)`);
  }
}

module.exports = { minifyCss, minifyJs, minifyHtml, buildAssets };
