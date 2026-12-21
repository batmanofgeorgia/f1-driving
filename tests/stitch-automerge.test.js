'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const SCRIPT_PATH = path.resolve(__dirname, '../.github/scripts/stitch-automerge.js');
const {
  isEligibleStitchPr,
  isProtectedPath,
  prTouchesProtectedPaths
} = require(SCRIPT_PATH);

const OWNER_REPO = 'owner/f1-driving';

function makeValidPr(overrides = {}) {
  return {
    number: 101,
    title: 'Fix race physics',
    state: 'open',
    draft: false,
    mergeable: true,
    mergeable_state: 'clean',
    author_association: 'OWNER',
    user: { login: 'owner' },
    labels: [],
    base: {
      ref: 'main',
      repo: { id: 1001, full_name: OWNER_REPO, fork: false }
    },
    head: {
      ref: 'stitch/fix-physics',
      sha: '1111111111111111111111111111111111111111',
      repo: { id: 1001, full_name: OWNER_REPO, fork: false }
    },
    ...overrides
  };
}

function startMockGitHubApi(handler) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let body = null;
        if (rawBody) {
          try { body = JSON.parse(rawBody); } catch { body = rawBody; }
        }
        const entry = { method: req.method, url: req.url, body };
        requests.push(entry);

        const result = handler(entry);
        const status = (result && result.status) || 200;
        const payload = result && 'body' in result ? result.body : {};
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(payload === null ? '' : JSON.stringify(payload));
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((done) => {
          server.closeAllConnections();
          server.close(() => done());
        })
      });
    });
  });
}

test('isEligibleStitchPr accepts same-repo PRs from OWNER, MEMBER, and COLLABORATOR', () => {
  for (const role of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
    const pr = makeValidPr({ author_association: role });
    assert.equal(isEligibleStitchPr(pr, OWNER_REPO), true, `expected ${role} to be eligible`);
  }
});

test('isEligibleStitchPr rejects fork PRs, mismatched repo ids/names, and deleted forks', () => {
  // External fork PR
  const forkPr = makeValidPr({
    author_association: 'OWNER',
    head: {
      ref: 'stitch/fork-test',
      sha: '2222222222222222222222222222222222222222',
      repo: { id: 9999, full_name: 'external-fork/f1-driving', fork: true }
    }
  });
  assert.equal(isEligibleStitchPr(forkPr, OWNER_REPO), false);

  // Fork flag true even if id/full_name spoofed
  const forkFlagPr = makeValidPr({
    head: {
      ref: 'stitch/fork-flag',
      sha: '2222222222222222222222222222222222222222',
      repo: { id: 1001, full_name: OWNER_REPO, fork: true }
    }
  });
  assert.equal(isEligibleStitchPr(forkFlagPr, OWNER_REPO), false);

  // Mismatched repo id
  const mismatchIdPr = makeValidPr({
    head: {
      ref: 'stitch/mismatch-id',
      sha: '2222222222222222222222222222222222222222',
      repo: { id: 9999, full_name: OWNER_REPO, fork: false }
    }
  });
  assert.equal(isEligibleStitchPr(mismatchIdPr, OWNER_REPO), false);

  // Mismatched full_name against OWNER_REPO
  const wrongOwnerRepoPr = makeValidPr({
    base: { ref: 'main', repo: { id: 1001, full_name: 'other/f1-driving', fork: false } },
    head: {
      ref: 'stitch/wrong-owner',
      sha: '2222222222222222222222222222222222222222',
      repo: { id: 1001, full_name: 'other/f1-driving', fork: false }
    }
  });
  assert.equal(isEligibleStitchPr(wrongOwnerRepoPr, OWNER_REPO), false);

  // Deleted fork repository (head.repo is null)
  const deletedForkPr = makeValidPr({
    head: {
      ref: 'stitch/deleted-fork',
      sha: '2222222222222222222222222222222222222222',
      repo: null
    }
  });
  assert.equal(isEligibleStitchPr(deletedForkPr, OWNER_REPO), false);

  // Missing base.repo
  const missingBaseRepoPr = makeValidPr({
    base: { ref: 'main', repo: null }
  });
  assert.equal(isEligibleStitchPr(missingBaseRepoPr, OWNER_REPO), false);

  // Missing repo id
  const missingRepoIdPr = makeValidPr({
    base: { ref: 'main', repo: { full_name: OWNER_REPO, fork: false } },
    head: { ref: 'stitch/no-id', sha: '1111', repo: { full_name: OWNER_REPO, fork: false } }
  });
  assert.equal(isEligibleStitchPr(missingRepoIdPr, OWNER_REPO), false);

  // Missing OWNER_REPO fails closed
  assert.equal(isEligibleStitchPr(makeValidPr(), ''), false);
});

test('isEligibleStitchPr rejects untrusted author_association values and basic ineligible states', () => {
  for (const role of ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'MANNEQUIN', undefined, null, '']) {
    const pr = makeValidPr({ author_association: role });
    assert.equal(isEligibleStitchPr(pr, OWNER_REPO), false, `expected ${String(role)} to be rejected`);
  }

  assert.equal(isEligibleStitchPr(makeValidPr({ state: 'closed' }), OWNER_REPO), false);
  assert.equal(isEligibleStitchPr(makeValidPr({ draft: true }), OWNER_REPO), false);
  assert.equal(isEligibleStitchPr(makeValidPr({ labels: [{ name: 'stitch-needs-human' }] }), OWNER_REPO), false);
  assert.equal(isEligibleStitchPr(makeValidPr({
    head: { ref: 'stitch/pr-assets', sha: '1111', repo: { id: 1001, full_name: OWNER_REPO, fork: false } }
  }), OWNER_REPO), false);
  assert.equal(isEligibleStitchPr(makeValidPr({
    head: { ref: 'feature/not-stitch', sha: '1111', repo: { id: 1001, full_name: OWNER_REPO, fork: false } }
  }), OWNER_REPO), false);
});

test('isProtectedPath blocks protected CI, build, test, and malformed paths', () => {
  assert.equal(isProtectedPath('.github/workflows/verify.yml'), true);
  assert.equal(isProtectedPath('.github/scripts/stitch-automerge.js'), true);
  assert.equal(isProtectedPath('.github/CODEOWNERS'), true);
  assert.equal(isProtectedPath('./.github/scripts/stitch-automerge.js'), true);
  assert.equal(isProtectedPath('.github'), true);
  assert.equal(isProtectedPath('tests/property.test.js'), true);
  assert.equal(isProtectedPath('package.json'), true);
  assert.equal(isProtectedPath('package-lock.json'), true);
  assert.equal(isProtectedPath('Dockerfile'), true);
  assert.equal(isProtectedPath(''), true);
  assert.equal(isProtectedPath(null), true);
  assert.equal(isProtectedPath('src/../.github/scripts/stitch-automerge.js'), true);

  assert.equal(isProtectedPath('server.js'), false);
  assert.equal(isProtectedPath('index.html'), false);
  assert.equal(isProtectedPath('.github-docs/readme.md'), false);
});

test('prTouchesProtectedPaths paginates across pages and fails closed on .github/, empty, or truncated lists', async () => {
  // Detects .github/scripts/stitch-automerge.js on page 2
  const seenUrls = [];
  const touchesOnPage2 = await prTouchesProtectedPaths(7, {
    owner: 'owner',
    repo: 'f1-driving',
    perPage: 2,
    maxPages: 5,
    gh: async (url) => {
      seenUrls.push(url);
      if (url.endsWith('page=1')) {
        return [{ filename: 'server.js' }, { filename: 'index.html' }];
      }
      if (url.endsWith('page=2')) {
        return [{ filename: '.github/scripts/stitch-automerge.js' }];
      }
      return [];
    }
  });
  assert.equal(touchesOnPage2, true);
  assert.equal(seenUrls.length, 2);

  // Detects rename away from .github/ via previous_filename
  const touchesViaRename = await prTouchesProtectedPaths(8, {
    owner: 'owner',
    repo: 'f1-driving',
    gh: async () => [{ filename: 'scripts/moved.js', previous_filename: '.github/scripts/stitch-automerge.js' }]
  });
  assert.equal(touchesViaRename, true);

  // Fails closed on empty file list on page 1
  const emptyList = await prTouchesProtectedPaths(9, {
    owner: 'owner',
    repo: 'f1-driving',
    gh: async () => []
  });
  assert.equal(emptyList, true);

  // Fails closed when pagination hits maxPages with a full page (truncated)
  const truncatedList = await prTouchesProtectedPaths(10, {
    owner: 'owner',
    repo: 'f1-driving',
    perPage: 2,
    maxPages: 2,
    gh: async () => [{ filename: 'a.js' }, { filename: 'b.js' }]
  });
  assert.equal(truncatedList, true);

  // Allows clean multi-page PR (including exact multiple of perPage followed by empty next page)
  const cleanMultiPage = await prTouchesProtectedPaths(11, {
    owner: 'owner',
    repo: 'f1-driving',
    perPage: 2,
    maxPages: 5,
    gh: async (url) => {
      if (url.endsWith('page=1')) return [{ filename: 'server.js' }, { filename: 'index.html' }];
      if (url.endsWith('page=2')) return [];
      throw new Error(`unexpected page request: ${url}`);
    }
  });
  assert.equal(cleanMultiPage, false);
});

test('E2E: stitch-automerge.js ignores fork PR and never labels or merges it', async () => {
  const forkPr = {
    number: 42,
    state: 'open',
    draft: false,
    mergeable: true,
    mergeable_state: 'clean',
    author_association: 'NONE',
    user: { login: 'external-fork-user' },
    labels: [],
    base: { ref: 'main', repo: { id: 1001, full_name: OWNER_REPO, fork: false } },
    head: {
      ref: 'stitch/fork-test',
      sha: '2222222222222222222222222222222222222222',
      repo: { id: 9999, full_name: 'external-fork/f1-driving', fork: true }
    }
  };

  const mock = await startMockGitHubApi(({ method, url }) => {
    if (method === 'GET' && url.startsWith(`/repos/${OWNER_REPO}/labels/`)) {
      return { status: 200, body: { name: 'ok' } };
    }
    if (method === 'GET' && url.startsWith(`/repos/${OWNER_REPO}/pulls?`)) {
      return { status: 200, body: [forkPr] };
    }
    return { status: 500, body: { message: `Unexpected call: ${method} ${url}` } };
  });

  try {
    await execFileAsync(process.execPath, [SCRIPT_PATH], {
      env: {
        ...process.env,
        GITHUB_REPOSITORY: OWNER_REPO,
        GH_TOKEN: 'test-token',
        GITHUB_EVENT_NAME: 'schedule',
        GITHUB_API_URL: mock.url,
        GITHUB_STEP_SUMMARY: ''
      }
    });

    assert.ok(
      mock.requests.some((r) => r.method === 'GET' && r.url.startsWith(`/repos/${OWNER_REPO}/pulls?`)),
      'expected GET /pulls to be called'
    );
    assert.equal(
      mock.requests.some((r) => r.method === 'POST' && r.url.includes('/issues/42/labels')),
      false,
      'POST /issues/42/labels must never be called for a fork PR'
    );
    assert.equal(
      mock.requests.some((r) => r.method === 'POST' && r.url.includes('/issues/42/comments')),
      false,
      'POST /issues/42/comments must never be called for a fork PR'
    );
    assert.equal(
      mock.requests.some((r) => r.method === 'PUT' && r.url.includes('/pulls/42/merge')),
      false,
      'PUT /pulls/42/merge must never be called for a fork PR'
    );
  } finally {
    await mock.close();
  }
});

test('E2E: stitch-automerge.js skips PR that fails re-validation after fetch on workflow_run', async () => {
  const listedPr = makeValidPr({ number: 56, labels: [{ name: 'stitch-automerge' }] });
  const fetchedIneligiblePr = makeValidPr({
    number: 56,
    labels: [{ name: 'stitch-automerge' }],
    author_association: 'NONE',
    head: {
      ref: 'stitch/fix-physics',
      sha: '1111111111111111111111111111111111111111',
      repo: null
    }
  });

  const mock = await startMockGitHubApi(({ method, url }) => {
    if (method === 'GET' && url.startsWith(`/repos/${OWNER_REPO}/labels/`)) {
      return { status: 200, body: { name: 'ok' } };
    }
    if (method === 'GET' && url.startsWith(`/repos/${OWNER_REPO}/pulls?`)) {
      return { status: 200, body: [listedPr] };
    }
    if (method === 'GET' && url === `/repos/${OWNER_REPO}/git/ref/heads/main`) {
      return { status: 200, body: { object: { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } } };
    }
    if (method === 'GET' && url === `/repos/${OWNER_REPO}/pulls/56`) {
      return { status: 200, body: fetchedIneligiblePr };
    }
    return { status: 500, body: { message: `Unexpected call: ${method} ${url}` } };
  });

  try {
    await execFileAsync(process.execPath, [SCRIPT_PATH], {
      env: {
        ...process.env,
        GITHUB_REPOSITORY: OWNER_REPO,
        GH_TOKEN: 'test-token',
        GITHUB_EVENT_NAME: 'workflow_run',
        GITHUB_API_URL: mock.url,
        GITHUB_STEP_SUMMARY: ''
      }
    });

    assert.ok(mock.requests.some((r) => r.method === 'GET' && r.url === `/repos/${OWNER_REPO}/pulls/56`));
    assert.equal(mock.requests.some((r) => r.url.includes('/files')), false);
    assert.equal(mock.requests.some((r) => r.url.includes('/labels') && r.method === 'POST'), false);
    assert.equal(mock.requests.some((r) => r.url.includes('/comments') && r.method === 'POST'), false);
    assert.equal(mock.requests.some((r) => r.url.includes('/merge')), false);
  } finally {
    await mock.close();
  }
});

test('E2E: stitch-automerge.js blocks same-repo PR touching .github/scripts/ on page 2 and marks stitch-needs-human', async () => {
  const scriptEditPr = makeValidPr({ number: 77, labels: [{ name: 'stitch-automerge' }] });
  const page1Files = Array.from({ length: 100 }, (_, i) => ({ filename: `src/file-${i}.js` }));
  const page2Files = [{ filename: '.github/scripts/stitch-automerge.js' }];

  const mock = await startMockGitHubApi(({ method, url }) => {
    if (method === 'GET' && url.startsWith(`/repos/${OWNER_REPO}/labels/`)) {
      return { status: 200, body: { name: 'ok' } };
    }
    if (method === 'GET' && url.startsWith(`/repos/${OWNER_REPO}/pulls?`)) {
      return { status: 200, body: [scriptEditPr] };
    }
    if (method === 'GET' && url === `/repos/${OWNER_REPO}/git/ref/heads/main`) {
      return { status: 200, body: { object: { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } } };
    }
    if (method === 'GET' && url === `/repos/${OWNER_REPO}/pulls/77`) {
      return { status: 200, body: scriptEditPr };
    }
    if (method === 'GET' && url === `/repos/${OWNER_REPO}/pulls/77/files?per_page=100&page=1`) {
      return { status: 200, body: page1Files };
    }
    if (method === 'GET' && url === `/repos/${OWNER_REPO}/pulls/77/files?per_page=100&page=2`) {
      return { status: 200, body: page2Files };
    }
    if (method === 'DELETE' && url === `/repos/${OWNER_REPO}/issues/77/labels/stitch-automerge`) {
      return { status: 200, body: {} };
    }
    if (method === 'POST' && url === `/repos/${OWNER_REPO}/issues/77/labels`) {
      return { status: 200, body: [] };
    }
    if (method === 'POST' && url === `/repos/${OWNER_REPO}/issues/77/comments`) {
      return { status: 201, body: { id: 1 } };
    }
    return { status: 500, body: { message: `Unexpected call: ${method} ${url}` } };
  });

  try {
    await execFileAsync(process.execPath, [SCRIPT_PATH], {
      env: {
        ...process.env,
        GITHUB_REPOSITORY: OWNER_REPO,
        GH_TOKEN: 'test-token',
        GITHUB_EVENT_NAME: 'workflow_run',
        GITHUB_API_URL: mock.url,
        GITHUB_STEP_SUMMARY: ''
      }
    });

    assert.ok(
      mock.requests.some((r) => r.method === 'POST' && r.url === `/repos/${OWNER_REPO}/issues/77/labels` && r.body && r.body.labels.includes('stitch-needs-human')),
      'expected PR #77 to be labeled stitch-needs-human'
    );
    assert.equal(
      mock.requests.some((r) => r.method === 'PUT' && r.url.includes('/pulls/77/merge')),
      false,
      'PR #77 touching .github/scripts/ must never be merged'
    );
  } finally {
    await mock.close();
  }
});

test('E2E: stitch-automerge.js queues and squash-merges valid same-repo PR with green CI', async () => {
  const validPr = makeValidPr({ number: 88 });

  const mock = await startMockGitHubApi(({ method, url }) => {
    if (method === 'GET' && url.startsWith(`/repos/${OWNER_REPO}/labels/`)) {
      return { status: 200, body: { name: 'ok' } };
    }
    if (method === 'GET' && url.startsWith(`/repos/${OWNER_REPO}/pulls?`)) {
      return { status: 200, body: [validPr] };
    }
    if (method === 'POST' && url === `/repos/${OWNER_REPO}/issues/88/labels`) {
      return { status: 200, body: [] };
    }
    if (method === 'GET' && url === `/repos/${OWNER_REPO}/git/ref/heads/main`) {
      return { status: 200, body: { object: { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } } };
    }
    if (method === 'GET' && url === `/repos/${OWNER_REPO}/pulls/88`) {
      return { status: 200, body: validPr };
    }
    if (method === 'GET' && url === `/repos/${OWNER_REPO}/pulls/88/files?per_page=100&page=1`) {
      return { status: 200, body: [{ filename: 'server.js' }] };
    }
    if (method === 'GET' && url === `/repos/${OWNER_REPO}/issues/88/comments?per_page=100`) {
      return { status: 200, body: [] };
    }
    if (method === 'GET' && url.startsWith(`/repos/${OWNER_REPO}/actions/runs?`)) {
      return {
        status: 200,
        body: {
          workflow_runs: [{
            name: 'Verify Property Tests & Formal Proofs',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-20T00:00:00Z'
          }]
        }
      };
    }
    if (method === 'PUT' && url === `/repos/${OWNER_REPO}/pulls/88/merge`) {
      return { status: 200, body: { merged: true } };
    }
    if (method === 'DELETE' && url === `/repos/${OWNER_REPO}/issues/88/labels/stitch-automerge`) {
      return { status: 200, body: {} };
    }
    if (method === 'DELETE' && url === `/repos/${OWNER_REPO}/git/refs/heads/stitch/fix-physics`) {
      return { status: 204, body: null };
    }
    return { status: 500, body: { message: `Unexpected call: ${method} ${url}` } };
  });

  try {
    await execFileAsync(process.execPath, [SCRIPT_PATH], {
      env: {
        ...process.env,
        GITHUB_REPOSITORY: OWNER_REPO,
        GH_TOKEN: 'test-token',
        GITHUB_EVENT_NAME: 'schedule',
        GITHUB_API_URL: mock.url,
        GITHUB_STEP_SUMMARY: ''
      }
    });

    assert.ok(
      mock.requests.some((r) => r.method === 'POST' && r.url === `/repos/${OWNER_REPO}/issues/88/labels` && r.body.labels.includes('stitch-automerge')),
      'expected valid PR #88 to be queued'
    );
    assert.ok(
      mock.requests.some((r) => r.method === 'PUT' && r.url === `/repos/${OWNER_REPO}/pulls/88/merge`),
      'expected valid PR #88 to be squash-merged'
    );
    assert.ok(
      mock.requests.some((r) => r.method === 'DELETE' && r.url === `/repos/${OWNER_REPO}/git/refs/heads/stitch/fix-physics`),
      'expected valid PR #88 branch to be deleted after merge'
    );
  } finally {
    await mock.close();
  }
});
