#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const QUEUE_LABEL = 'stitch-automerge';
const HUMAN_LABEL = 'stitch-needs-human';
const VERIFY_WORKFLOW_NAME = 'Verify Property Tests & Formal Proofs';
const MAX_CONFLICT_RETRIES = 2;
const MAX_TEST_FIX_RETRIES = 1;
const PR_FILES_PER_PAGE = 100;
const GITHUB_MAX_PR_FILES = 3000;
const MAX_PR_FILE_PAGES = GITHUB_MAX_PR_FILES / PR_FILES_PER_PAGE;
const PROTECTED_EXACT_PATHS = new Set(['package.json', 'package-lock.json', 'Dockerfile']);
const PROTECTED_DIR_PREFIXES = ['.github/', 'tests/'];
const TRUSTED_AUTHOR_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

function getConfig() {
  const ownerRepo = process.env.GITHUB_REPOSITORY || '';
  const [owner, repo] = ownerRepo.split('/');
  return {
    ownerRepo,
    owner,
    repo,
    token: process.env.GH_TOKEN || '',
    eventName: process.env.GITHUB_EVENT_NAME || 'schedule',
    usingCopilotPat: process.env.USING_COPILOT_PAT === 'true',
    apiBaseUrl: (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '')
  };
}

const summaryLines = [];
function log(msg) {
  console.log(msg);
  summaryLines.push(msg);
}

async function gh(apiPath, options = {}) {
  const { token, apiBaseUrl } = getConfig();
  const url = apiPath.startsWith('http') ? apiPath : `${apiBaseUrl}${apiPath}`;
  const res = await fetch(url, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'f1-driving-stitch-automerge',
      ...(options.body ? { 'Content-Type': 'application/json' } : {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }

  if (!res.ok) {
    const err = new Error(`GitHub API ${options.method || 'GET'} ${apiPath} -> ${res.status}: ${typeof data === 'string' ? data : (data && data.message) || text}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function repoPath(suffix) {
  const { owner, repo } = getConfig();
  return `/repos/${owner}/${repo}${suffix}`;
}

async function ensureLabel(name, color, description) {
  try {
    await gh(repoPath(`/labels/${encodeURIComponent(name)}`));
  } catch (e) {
    if (e.status !== 404) throw e;
    await gh(repoPath('/labels'), {
      method: 'POST',
      body: { name, color, description }
    });
  }
}

async function addLabel(prNumber, label) {
  await gh(repoPath(`/issues/${prNumber}/labels`), {
    method: 'POST',
    body: { labels: [label] }
  });
}

async function removeLabel(prNumber, label) {
  try {
    await gh(repoPath(`/issues/${prNumber}/labels/${encodeURIComponent(label)}`), {
      method: 'DELETE'
    });
  } catch (e) {
    if (e.status !== 404) throw e;
  }
}

async function commentPr(prNumber, body) {
  await gh(repoPath(`/issues/${prNumber}/comments`), {
    method: 'POST',
    body: { body }
  });
}

async function markNeedsHuman(prNumber, reason) {
  await removeLabel(prNumber, QUEUE_LABEL);
  await addLabel(prNumber, HUMAN_LABEL);
  await commentPr(
    prNumber,
    `⚠️ **Stitch Automerge:** ${reason}\n\nOdebráno z automatické fronty a označeno \`${HUMAN_LABEL}\` pro ruční kontrolu.`
  );
  log(`- PR #${prNumber}: marked \`${HUMAN_LABEL}\` (${reason})`);
}

function isEligibleStitchPr(pr, ownerRepo = getConfig().ownerRepo) {
  if (!pr || pr.state !== 'open' || pr.draft) return false;
  if (typeof ownerRepo !== 'string' || ownerRepo.length === 0) return false;
  if (!pr.base || pr.base.ref !== 'main') return false;
  const headRef = pr.head && pr.head.ref ? pr.head.ref : '';
  if (!headRef.startsWith('stitch/')) return false;
  if (headRef === 'stitch/pr-assets') return false;

  const headRepo = pr.head && pr.head.repo;
  const baseRepo = pr.base && pr.base.repo;
  if (!headRepo || !baseRepo) return false;
  if (headRepo.id == null || baseRepo.id == null || headRepo.id !== baseRepo.id) return false;
  if (headRepo.full_name !== ownerRepo || baseRepo.full_name !== ownerRepo) return false;
  if (headRepo.fork !== false) return false;

  if (!TRUSTED_AUTHOR_ASSOCIATIONS.has(pr.author_association)) return false;

  const labels = new Set((pr.labels || []).map((l) => l.name));
  if (labels.has(HUMAN_LABEL)) return false;
  return true;
}

async function getMainSha() {
  const ref = await gh(repoPath('/git/ref/heads/main'));
  return ref.object.sha;
}

async function getPrWithMergeability(prNumber) {
  let pr = await gh(repoPath(`/pulls/${prNumber}`));
  for (let attempt = 0; attempt < 10 && pr.mergeable === null; attempt++) {
    await sleep(3000);
    pr = await gh(repoPath(`/pulls/${prNumber}`));
  }
  return pr;
}

function normalizeRepoPath(filePath) {
  if (typeof filePath !== 'string') return '';
  const slashed = filePath.replace(/\\/g, '/').trim();
  if (!slashed) return '';
  const normalized = path.posix.normalize(slashed)
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  return normalized === '.' ? '' : normalized;
}

function isProtectedPath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized || normalized === '..' || normalized.startsWith('../')) {
    return true;
  }
  if (PROTECTED_EXACT_PATHS.has(normalized)) {
    return true;
  }
  for (const prefix of PROTECTED_DIR_PREFIXES) {
    const dirName = prefix.slice(0, -1);
    if (normalized === dirName || normalized.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

async function listAllPrFiles(prNumber, options = {}) {
  const fetchJson = options.fetchJson || options.gh || gh;
  const config = getConfig();
  const owner = options.owner || config.owner;
  const repo = options.repo || config.repo;
  const perPage = options.perPage || PR_FILES_PER_PAGE;
  const maxPages = options.maxPages || MAX_PR_FILE_PAGES;
  const files = [];

  for (let page = 1; page <= maxPages; page++) {
    const pageFiles = await fetchJson(
      `/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=${perPage}&page=${page}`
    );
    if (!Array.isArray(pageFiles)) {
      return { files, truncated: true };
    }
    files.push(...pageFiles);
    if (pageFiles.length < perPage) {
      return { files, truncated: false };
    }
  }
  return { files, truncated: true };
}

async function prTouchesProtectedPaths(prOrNumber, options = {}) {
  const isObj = typeof prOrNumber === 'object' && prOrNumber !== null;
  const prNumber = isObj ? prOrNumber.number : prOrNumber;
  const expectedChangedFiles = isObj ? prOrNumber.changed_files : options.changedFiles;

  if (expectedChangedFiles !== undefined) {
    if (!Number.isInteger(expectedChangedFiles) || expectedChangedFiles <= 0 || expectedChangedFiles > GITHUB_MAX_PR_FILES) {
      return true;
    }
  }

  const { files, truncated } = await listAllPrFiles(prNumber, options);
  if (files.length === 0) {
    return true;
  }
  if (expectedChangedFiles !== undefined) {
    if (files.length !== expectedChangedFiles) {
      return true;
    }
  } else if (truncated) {
    return true;
  }

  for (const f of files) {
    if (!f || typeof f.filename !== 'string' || !f.filename.trim()) {
      return true;
    }
    if (isProtectedPath(f.filename)) {
      return true;
    }
    if (f.previous_filename !== undefined && f.previous_filename !== null && isProtectedPath(f.previous_filename)) {
      return true;
    }
  }
  return false;
}

const prTouchesWorkflows = prTouchesProtectedPaths;

async function getVerifyStatus(headSha) {
  const runsRes = await gh(
    repoPath(`/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=30`)
  );
  const matching = (runsRes.workflow_runs || [])
    .filter((r) => r.name === VERIFY_WORKFLOW_NAME)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  if (matching.length === 0) return { state: 'missing', run: null };
  const latest = matching[0];
  if (latest.status !== 'completed') return { state: 'pending', run: latest };
  if (latest.conclusion === 'success') return { state: 'success', run: latest };
  return { state: 'failed', run: latest };
}

async function getPrComments(prNumber) {
  return gh(repoPath(`/issues/${prNumber}/comments?per_page=100`));
}

function countMarker(comments, prefix) {
  return comments.filter((c) => typeof c.body === 'string' && c.body.includes(prefix)).length;
}

function hasExactMarker(comments, marker) {
  return comments.some((c) => typeof c.body === 'string' && c.body.includes(marker));
}

async function askCopilot(prNumber, instruction, marker, reasonLabel) {
  const { usingCopilotPat } = getConfig();
  if (!usingCopilotPat) {
    await markNeedsHuman(
      prNumber,
      `Je potřeba zásah \`@copilot\` (${reasonLabel}), ale v repozitáři zatím není nastavený secret \`COPILOT_PAT\`.`
    );
    return false;
  }
  await commentPr(prNumber, `@copilot ${instruction}\n\n${marker}`);
  log(`- PR #${prNumber}: požádán \`@copilot\` (${reasonLabel}), čeká se na commit a CI.`);
  return true;
}

async function main() {
  const { ownerRepo, eventName, usingCopilotPat } = getConfig();
  log(`### Stitch Automerge (${eventName})`);
  if (!usingCopilotPat) {
    log('> ⚠️ Secret `COPILOT_PAT` není nastaven — používá se výchozí `GITHUB_TOKEN` (čisté PR se sloučí, ale `@copilot` a řetězení `workflow_run` vyžadují `COPILOT_PAT`).');
  }

  await ensureLabel(QUEUE_LABEL, '0e8a16', 'Queued for nightly Stitch Loop automerge');
  await ensureLabel(HUMAN_LABEL, 'd93f0b', 'Stitch PR needs manual intervention');

  const openPrs = await gh(repoPath('/pulls?state=open&base=main&sort=created&direction=asc&per_page=50'));
  const stitchPrs = openPrs.filter((pr) => isEligibleStitchPr(pr, ownerRepo));

  if (eventName === 'schedule' || eventName === 'workflow_dispatch') {
    for (const pr of stitchPrs) {
      const labels = new Set((pr.labels || []).map((l) => l.name));
      if (!labels.has(QUEUE_LABEL)) {
        await addLabel(pr.number, QUEUE_LABEL);
        log(`- PR #${pr.number} (\`${pr.head.ref}\`): přidáno do večerní fronty (\`${QUEUE_LABEL}\`).`);
      }
    }
  }

  // Re-fetch or filter only PRs that are queued in stitch-automerge
  const queuedPrs = stitchPrs.filter((pr) => {
    const labels = new Set((pr.labels || []).map((l) => l.name));
    return eventName === 'schedule' || eventName === 'workflow_dispatch' || labels.has(QUEUE_LABEL);
  });

  if (queuedPrs.length === 0) {
    log('Žádné Stitch PR ve frontě ke zpracování.');
    return;
  }

  let mainSha = await getMainSha();

  for (const stub of queuedPrs) {
    const pr = await getPrWithMergeability(stub.number);
    if (!isEligibleStitchPr(pr, ownerRepo)) continue;

    // Security guardrail: never auto-merge PRs that modify protected CI, build, or test paths
    if (await prTouchesProtectedPaths(pr)) {
      await markNeedsHuman(
        pr.number,
        'PR upravuje chráněnou CI, build nebo testovací cestu (`.github/`, `tests/`, `package.json`, `package-lock.json`, `Dockerfile`) nebo má prázdný/neúplný seznam změněných souborů — vyžaduje ruční schválení.'
      );
      continue;
    }

    const headSha = pr.head.sha;
    const headRef = pr.head.ref;
    const comments = await getPrComments(pr.number);

    // 1. Merge conflicts
    if (pr.mergeable === false || pr.mergeable_state === 'dirty') {
      const exactMarker = `<!-- stitch-automerge:conflict:${headSha}:${mainSha} -->`;
      if (hasExactMarker(comments, exactMarker)) {
        log(`- PR #${pr.number}: už čeká na \`@copilot\` pro řešení konfliktů (HEAD \`${headSha.slice(0, 7)}\`).`);
        break;
      }
      const attempts = countMarker(comments, '<!-- stitch-automerge:conflict:');
      if (attempts >= MAX_CONFLICT_RETRIES) {
        await markNeedsHuman(pr.number, `Merge konflikty se nepodařilo vyřešit ani po ${attempts} pokusech s \`@copilot\`.`);
        continue;
      }
      const asked = await askCopilot(
        pr.number,
        'Merge in main and resolve the conflicts. Ensure `npm test` and `npm run prove` pass.',
        exactMarker,
        'merge konflikty'
      );
      if (asked) break; // Process one Copilot conflict resolution at a time
      continue;
    }

    // 2. Branch is behind main -> update branch first so CI verifies against latest main
    if (pr.mergeable_state === 'behind') {
      try {
        await gh(repoPath(`/pulls/${pr.number}/update-branch`), {
          method: 'PUT',
          body: { expected_head_sha: headSha }
        });
        log(`- PR #${pr.number}: aktualizováno vůči nejnovějšímu \`main\`, čeká se na \`${VERIFY_WORKFLOW_NAME}\`.`);
        break; // workflow_run will resume once verify.yml finishes
      } catch (e) {
        if (e.status === 422) {
          // Conflict discovered while updating branch
          const exactMarker = `<!-- stitch-automerge:conflict:${headSha}:${mainSha} -->`;
          if (!hasExactMarker(comments, exactMarker)) {
            const asked = await askCopilot(
              pr.number,
              'Merge in main and resolve the conflicts. Ensure `npm test` and `npm run prove` pass.',
              exactMarker,
              'merge konflikty při aktualizaci z main'
            );
            if (asked) break;
          } else {
            break;
          }
          continue;
        }
        throw e;
      }
    }

    // 3. Check CI status on current headSha
    const verify = await getVerifyStatus(headSha);
    if (verify.state === 'pending') {
      log(`- PR #${pr.number}: \`${VERIFY_WORKFLOW_NAME}\` právě běží, pokračuje se po dokončení.`);
      break;
    }

    if (verify.state === 'missing') {
      // Trigger CI by updating branch or waiting if just pushed
      log(`- PR #${pr.number}: zatím chybí běh \`${VERIFY_WORKFLOW_NAME}\` pro \`${headSha.slice(0, 7)}\`, přeskakuji pro tento běh.`);
      continue;
    }

    if (verify.state === 'failed') {
      const exactMarker = `<!-- stitch-automerge:fix-tests:${headSha} -->`;
      if (hasExactMarker(comments, exactMarker)) {
        log(`- PR #${pr.number}: už čeká na \`@copilot\` pro opravu padajících testů (HEAD \`${headSha.slice(0, 7)}\`).`);
        break;
      }
      const attempts = countMarker(comments, '<!-- stitch-automerge:fix-tests:');
      if (attempts >= MAX_TEST_FIX_RETRIES) {
        await markNeedsHuman(pr.number, `Testy ve \`${VERIFY_WORKFLOW_NAME}\` selhaly i po opravě od \`@copilot\`.`);
        continue;
      }
      const asked = await askCopilot(
        pr.number,
        'Fix the failing tests in `Verify Property Tests & Formal Proofs` (`npm test` and `npm run prove`).',
        exactMarker,
        'oprava padajících testů'
      );
      if (asked) break;
      continue;
    }

    // 4. Mergeable + CI green -> squash merge and delete branch!
    if (pr.mergeable === true && verify.state === 'success') {
      try {
        await gh(repoPath(`/pulls/${pr.number}/merge`), {
          method: 'PUT',
          body: {
            merge_method: 'squash',
            sha: headSha,
            commit_title: `${pr.title} (#${pr.number})`
          }
        });
      } catch (e) {
        if (e.status === 405 || e.status === 409) {
          log(`- PR #${pr.number}: merge zablokován (${e.status}), zkusí se znovu v dalším kroku.`);
          break;
        }
        throw e;
      }

      await removeLabel(pr.number, QUEUE_LABEL);

      if (headRef.startsWith('stitch/') && headRef !== 'stitch/pr-assets') {
        try {
          const encodedRef = headRef.split('/').map(encodeURIComponent).join('/');
          await gh(repoPath(`/git/refs/heads/${encodedRef}`), {
            method: 'DELETE'
          });
        } catch (e) {
          if (e.status !== 404 && e.status !== 422) {
            log(`- PR #${pr.number}: varování při mazání větve \`${headRef}\`: ${e.message}`);
          }
        }
      }

      log(`- ✅ PR #${pr.number} (**${pr.title}**) sloučeno (squash) do \`main\` a větev \`${headRef}\` smazána.`);
      mainSha = await getMainSha();
    }
  }
}

module.exports = {
  TRUSTED_AUTHOR_ASSOCIATIONS,
  PR_FILES_PER_PAGE,
  GITHUB_MAX_PR_FILES,
  MAX_PR_FILE_PAGES,
  PROTECTED_EXACT_PATHS,
  PROTECTED_DIR_PREFIXES,
  normalizeRepoPath,
  isProtectedPath,
  listAllPrFiles,
  prTouchesProtectedPaths,
  prTouchesWorkflows,
  isEligibleStitchPr,
  main
};

if (require.main === module) {
  const { owner, repo, token } = getConfig();
  if (!owner || !repo) {
    console.error('Missing GITHUB_REPOSITORY (expected owner/repo).');
    process.exit(1);
  }
  if (!token) {
    console.error('Missing GH_TOKEN.');
    process.exit(1);
  }

  main()
    .catch((err) => {
      console.error(err);
      summaryLines.push(`\n❌ Chyba: ${err.message}`);
      process.exitCode = 1;
    })
    .finally(() => {
      const summaryPath = process.env.GITHUB_STEP_SUMMARY;
      if (summaryPath && summaryLines.length > 0) {
        try {
          fs.appendFileSync(summaryPath, summaryLines.join('\n') + '\n');
        } catch {}
      }
    });
}
