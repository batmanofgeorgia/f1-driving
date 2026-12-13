#!/usr/bin/env node
'use strict';

const fs = require('node:fs');

const OWNER_REPO = process.env.GITHUB_REPOSITORY || '';
const [OWNER, REPO] = OWNER_REPO.split('/');
const TOKEN = process.env.GH_TOKEN || '';
const EVENT_NAME = process.env.GITHUB_EVENT_NAME || 'schedule';
const USING_COPILOT_PAT = process.env.USING_COPILOT_PAT === 'true';

const QUEUE_LABEL = 'stitch-automerge';
const HUMAN_LABEL = 'stitch-needs-human';
const VERIFY_WORKFLOW_NAME = 'Verify Property Tests & Formal Proofs';
const MAX_CONFLICT_RETRIES = 2;
const MAX_TEST_FIX_RETRIES = 1;

if (!OWNER || !REPO) {
  console.error('Missing GITHUB_REPOSITORY (expected owner/repo).');
  process.exit(1);
}
if (!TOKEN) {
  console.error('Missing GH_TOKEN.');
  process.exit(1);
}

const summaryLines = [];
function log(msg) {
  console.log(msg);
  summaryLines.push(msg);
}

async function gh(path, options = {}) {
  const url = path.startsWith('http') ? path : `https://api.github.com${path}`;
  const res = await fetch(url, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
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
    const err = new Error(`GitHub API ${options.method || 'GET'} ${path} -> ${res.status}: ${typeof data === 'string' ? data : (data && data.message) || text}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureLabel(name, color, description) {
  try {
    await gh(`/repos/${OWNER}/${REPO}/labels/${encodeURIComponent(name)}`);
  } catch (e) {
    if (e.status !== 404) throw e;
    await gh(`/repos/${OWNER}/${REPO}/labels`, {
      method: 'POST',
      body: { name, color, description }
    });
  }
}

async function addLabel(prNumber, label) {
  await gh(`/repos/${OWNER}/${REPO}/issues/${prNumber}/labels`, {
    method: 'POST',
    body: { labels: [label] }
  });
}

async function removeLabel(prNumber, label) {
  try {
    await gh(`/repos/${OWNER}/${REPO}/issues/${prNumber}/labels/${encodeURIComponent(label)}`, {
      method: 'DELETE'
    });
  } catch (e) {
    if (e.status !== 404) throw e;
  }
}

async function commentPr(prNumber, body) {
  await gh(`/repos/${OWNER}/${REPO}/issues/${prNumber}/comments`, {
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

function isEligibleStitchPr(pr) {
  if (!pr || pr.state !== 'open' || pr.draft) return false;
  if (!pr.base || pr.base.ref !== 'main') return false;
  const headRef = pr.head && pr.head.ref ? pr.head.ref : '';
  if (!headRef.startsWith('stitch/')) return false;
  if (headRef === 'stitch/pr-assets') return false;
  const labels = new Set((pr.labels || []).map((l) => l.name));
  if (labels.has(HUMAN_LABEL)) return false;
  return true;
}

async function getMainSha() {
  const ref = await gh(`/repos/${OWNER}/${REPO}/git/ref/heads/main`);
  return ref.object.sha;
}

async function getPrWithMergeability(prNumber) {
  let pr = await gh(`/repos/${OWNER}/${REPO}/pulls/${prNumber}`);
  for (let attempt = 0; attempt < 10 && pr.mergeable === null; attempt++) {
    await sleep(3000);
    pr = await gh(`/repos/${OWNER}/${REPO}/pulls/${prNumber}`);
  }
  return pr;
}

async function prTouchesWorkflows(prNumber) {
  const files = await gh(`/repos/${OWNER}/${REPO}/pulls/${prNumber}/files?per_page=100`);
  return files.some((f) => f.filename && f.filename.startsWith('.github/workflows/'));
}

async function getVerifyStatus(headSha) {
  const runsRes = await gh(
    `/repos/${OWNER}/${REPO}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=30`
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
  return gh(`/repos/${OWNER}/${REPO}/issues/${prNumber}/comments?per_page=100`);
}

function countMarker(comments, prefix) {
  return comments.filter((c) => typeof c.body === 'string' && c.body.includes(prefix)).length;
}

function hasExactMarker(comments, marker) {
  return comments.some((c) => typeof c.body === 'string' && c.body.includes(marker));
}

async function askCopilot(prNumber, instruction, marker, reasonLabel) {
  if (!USING_COPILOT_PAT) {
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
  log(`### Stitch Automerge (${EVENT_NAME})`);
  if (!USING_COPILOT_PAT) {
    log('> ⚠️ Secret `COPILOT_PAT` není nastaven — používá se výchozí `GITHUB_TOKEN` (čisté PR se sloučí, ale `@copilot` a řetězení `workflow_run` vyžadují `COPILOT_PAT`).');
  }

  await ensureLabel(QUEUE_LABEL, '0e8a16', 'Queued for nightly Stitch Loop automerge');
  await ensureLabel(HUMAN_LABEL, 'd93f0b', 'Stitch PR needs manual intervention');

  const openPrs = await gh(`/repos/${OWNER}/${REPO}/pulls?state=open&base=main&sort=created&direction=asc&per_page=50`);
  const stitchPrs = openPrs.filter(isEligibleStitchPr);

  if (EVENT_NAME === 'schedule' || EVENT_NAME === 'workflow_dispatch') {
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
    return EVENT_NAME === 'schedule' || EVENT_NAME === 'workflow_dispatch' || labels.has(QUEUE_LABEL);
  });

  if (queuedPrs.length === 0) {
    log('Žádné Stitch PR ve frontě ke zpracování.');
    return;
  }

  let mainSha = await getMainSha();

  for (const stub of queuedPrs) {
    const pr = await getPrWithMergeability(stub.number);
    if (pr.state !== 'open') continue;

    // Security guardrail: never auto-merge PRs that modify GitHub Actions workflows
    if (await prTouchesWorkflows(pr.number)) {
      await markNeedsHuman(pr.number, 'PR upravuje soubory v `.github/workflows/` — vyžaduje ruční schválení.');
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
        await gh(`/repos/${OWNER}/${REPO}/pulls/${pr.number}/update-branch`, {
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
        await gh(`/repos/${OWNER}/${REPO}/pulls/${pr.number}/merge`, {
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
          await gh(`/repos/${OWNER}/${REPO}/git/refs/heads/${encodedRef}`, {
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
