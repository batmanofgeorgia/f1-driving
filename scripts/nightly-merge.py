#!/usr/bin/env python3
"""Deterministic nightly PR merge, branch cleanup, and Cloud Run deploy helper
for batmanofgeorgia/f1-driving.

Designed to minimize LLM token consumption by executing all deterministic git,
GitHub, safety-scanning, pure-addition diff3 conflict resolution, testing, and
deployment steps locally and returning compact JSON summaries.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any

OWNER = "batmanofgeorgia"
REPO_NAME = "f1-driving"
FULL_REPO = f"{OWNER}/{REPO_NAME}"
DEFAULT_REPO_DIR = Path(f"/home/antigravity/{OWNER}/{REPO_NAME}")

GCP_PROJECT = "gen-lang-client-0906195785"
GCP_REGION = "europe-central2"
CLOUD_RUN_SERVICE = "f1-driving"
LIVE_URL = "https://f1-driving-370222114337.europe-central2.run.app"

PROTECTED_BRANCHES = {"main", "stitch/pr-assets"}

SENSITIVE_PREFIXES = (".github/", "scripts/", "supabase/")
SENSITIVE_EXACT = {"Dockerfile", ".dockerignore", "package.json", "package-lock.json"}
CORE_FILES = {"index.html", "server.js", "tests/property.test.js", "tests/prove_invariants.py"}

SECRET_PATTERNS = [
    ("aws_key", re.compile(r"AKIA[0-9A-Z]{16}")),
    ("private_key", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("github_token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{30,}\b")),
    ("github_pat", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("google_api_key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("openai_or_stripe_key", re.compile(r"\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}\b")),
    ("supabase_service_role", re.compile(r"service_role[\"']?\s*[:=]\s*[\"']eyJ", re.I)),
]

RUNTIME_DANGER_PATTERNS = [
    ("child_process", re.compile(r"\bchild_process\b")),
    ("exec_sync", re.compile(r"\b(?:execSync|spawnSync)\b")),
    ("eval_call", re.compile(r"\beval\s*\(")),
    ("pipe_to_shell", re.compile(r"\b(?:curl|wget)\s+[^|\n]+\|\s*(?:ba)?sh\b")),
]

JS_DECL_RE = re.compile(
    r"^\s*(?:export\s+)?(?:const|let|var|function|async\s+function|class)\s+([A-Za-z_$][\w$]*)"
)

ALLOWED_AUTORESOLVE_EXTS = {".js", ".html", ".css", ".py", ".md", ".json"}


def run(
    cmd: list[str],
    *,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
    timeout: int = 300,
) -> subprocess.CompletedProcess[str]:
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    return subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else None,
        env=merged_env,
        text=True,
        capture_output=True,
        timeout=timeout,
    )


def run_json(cmd: list[str], *, cwd: Path | None = None, timeout: int = 120) -> Any:
    res = run(cmd, cwd=cwd, timeout=timeout)
    if res.returncode != 0:
        raise RuntimeError(f"Command failed ({res.returncode}): {' '.join(cmd)}\n{res.stderr.strip()}")
    return json.loads(res.stdout or "null")


def truncate(text: str, max_chars: int = 600) -> str:
    text = text.strip()
    if len(text) <= max_chars:
        return text
    return text[: max_chars - 3] + "..."


def list_eligible_prs() -> list[dict[str, Any]]:
    prs = run_json(
        [
            "gh",
            "pr",
            "list",
            "--repo",
            FULL_REPO,
            "--state",
            "open",
            "--base",
            "main",
            "--limit",
            "50",
            "--json",
            "number,title,headRefName,isDraft,labels,headRepository,headRepositoryOwner,createdAt",
        ]
    )
    eligible: list[dict[str, Any]] = []
    for pr in prs or []:
        if pr.get("isDraft"):
            continue
        ref = pr.get("headRefName") or ""
        if not ref.startswith("stitch/") or ref in PROTECTED_BRANCHES:
            continue
        owner = (pr.get("headRepositoryOwner") or {}).get("login")
        repo = (pr.get("headRepository") or {}).get("name")
        if owner != OWNER or repo != REPO_NAME:
            continue
        label_names = {lbl.get("name") for lbl in (pr.get("labels") or [])}
        if "stitch-needs-human" in label_names:
            continue
        eligible.append(pr)
    eligible.sort(key=lambda p: (p.get("createdAt") or "", int(p.get("number") or 0)))
    return eligible


def ensure_repo_and_deps(repo_dir: Path) -> None:
    if not (repo_dir / ".git").exists():
        repo_dir.parent.mkdir(parents=True, exist_ok=True)
        res = run(["gh", "repo", "clone", FULL_REPO, str(repo_dir)], timeout=300)
        if res.returncode != 0:
            raise RuntimeError(f"Clone failed: {truncate(res.stderr)}")
    run(["git", "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], cwd=repo_dir)
    res = run(["git", "fetch", "origin", "--prune"], cwd=repo_dir, timeout=180)
    if res.returncode != 0:
        raise RuntimeError(f"git fetch failed: {truncate(res.stderr)}")
    sync_main(repo_dir)
    if not (repo_dir / "node_modules").exists():
        res = run(["npm", "ci", "--silent"], cwd=repo_dir, timeout=300)
        if res.returncode != 0:
            raise RuntimeError(f"npm ci failed: {truncate(res.stderr or res.stdout)}")


def sync_main(repo_dir: Path) -> None:
    run(["git", "merge", "--abort"], cwd=repo_dir)
    res = run(["git", "checkout", "-f", "main"], cwd=repo_dir)
    if res.returncode != 0:
        run(["git", "checkout", "-B", "main", "origin/main"], cwd=repo_dir)
    run(["git", "fetch", "origin", "main"], cwd=repo_dir, timeout=120)
    res = run(["git", "reset", "--hard", "origin/main"], cwd=repo_dir)
    if res.returncode != 0:
        raise RuntimeError(f"Failed to reset main: {truncate(res.stderr)}")
    run(["git", "clean", "-fd"], cwd=repo_dir)


def ensure_z3() -> None:
    check = run(["python3", "-c", "import z3"])
    if check.returncode == 0:
        return
    upd = run(["sudo", "apt-get", "update", "-qq"], timeout=180)
    if upd.returncode != 0:
        raise RuntimeError(f"apt-get update failed: {truncate(upd.stderr)}")
    inst = run(["sudo", "apt-get", "install", "-y", "-qq", "python3-z3"], timeout=240)
    if inst.returncode != 0:
        raise RuntimeError(f"apt-get install python3-z3 failed: {truncate(inst.stderr)}")


def scan_pr_safety(pr_number: int) -> tuple[bool, str, str, list[str]]:
    """Returns (safe_for_auto, reason, detail, changed_files)."""
    meta = run_json(
        [
            "gh",
            "pr",
            "view",
            str(pr_number),
            "--repo",
            FULL_REPO,
            "--json",
            "files",
        ]
    )
    files_info = meta.get("files") or []
    changed_files = [f.get("path", "") for f in files_info if f.get("path")]

    sensitive = [
        p
        for p in changed_files
        if p in SENSITIVE_EXACT or any(p.startswith(pref) for pref in SENSITIVE_PREFIXES)
    ]
    if sensitive:
        return False, "sensitive_files", f"Touches sensitive files: {', '.join(sensitive)}", changed_files

    diff_res = run(["gh", "pr", "diff", str(pr_number), "--repo", FULL_REPO], timeout=120)
    if diff_res.returncode != 0:
        return False, "diff_error", truncate(diff_res.stderr, 300), changed_files

    current_file = ""
    findings: list[str] = []
    for raw_line in diff_res.stdout.splitlines():
        if raw_line.startswith("diff --git "):
            parts = raw_line.split(" ")
            if len(parts) >= 4:
                current_file = parts[3][2:] if parts[3].startswith("b/") else parts[3]
            continue
        if raw_line.startswith("deleted file mode ") and current_file in CORE_FILES:
            return False, "core_file_deleted", f"Deletes core file: {current_file}", changed_files
        if not raw_line.startswith("+") or raw_line.startswith("+++"):
            continue
        added = raw_line[1:]
        for name, rx in SECRET_PATTERNS:
            if rx.search(added):
                findings.append(f"{name} in {current_file}: {truncate(added, 120)}")
                break
        if not current_file.startswith("tests/"):
            for name, rx in RUNTIME_DANGER_PATTERNS:
                if rx.search(added):
                    findings.append(f"{name} in {current_file}: {truncate(added, 120)}")
                    break
        if len(findings) >= 5:
            break

    if findings:
        return False, "safety_flag", "; ".join(findings), changed_files
    return True, "", "", changed_files


def try_resolve_pure_addition_diff3(file_path: Path) -> tuple[bool, str]:
    """Resolve ONLY pure-addition diff3 conflict hunks (empty base section)
    with no duplicate JS top-level declarations. Returns (resolved_ok, reason)."""
    if file_path.suffix not in ALLOWED_AUTORESOLVE_EXTS:
        return False, f"unsupported extension {file_path.suffix}"
    try:
        lines = file_path.read_text(encoding="utf-8").splitlines(keepends=True)
    except Exception as exc:
        return False, f"read error: {exc}"

    out: list[str] = []
    i = 0
    n = len(lines)
    hunks = 0
    check_js_dups = file_path.suffix in {".js", ".html"}

    while i < n:
        if lines[i].startswith("<<<<<<<"):
            hunks += 1
            ours: list[str] = []
            base: list[str] = []
            theirs: list[str] = []
            i += 1
            state = "ours"
            closed = False
            while i < n:
                ln = lines[i]
                if ln.startswith("|||||||") and state == "ours":
                    state = "base"
                elif ln.startswith("=======") and state == "base":
                    state = "theirs"
                elif ln.startswith(">>>>>>>") and state == "theirs":
                    closed = True
                    i += 1
                    break
                elif ln.startswith(("<<<<<<<", "|||||||", "=======", ">>>>>>>")):
                    return False, "nested or non-diff3 conflict marker"
                else:
                    if state == "ours":
                        ours.append(ln)
                    elif state == "base":
                        base.append(ln)
                    else:
                        theirs.append(ln)
                i += 1
            if not closed:
                return False, "unclosed conflict marker"
            if any(b.strip() for b in base) or len(base) > 0:
                return False, "non-empty base (semantic conflict)"
            if check_js_dups:
                ours_decls = {m.group(1) for l in ours if (m := JS_DECL_RE.match(l))}
                theirs_decls = {m.group(1) for l in theirs if (m := JS_DECL_RE.match(l))}
                overlap = ours_decls & theirs_decls
                if overlap:
                    return False, f"duplicate JS declarations: {', '.join(sorted(overlap))}"
            # Preserve origin/main (theirs) first, then PR additions (ours)
            out.extend(theirs)
            out.extend(ours)
        else:
            out.append(lines[i])
            i += 1

    if hunks == 0:
        return False, "no conflict markers found"
    file_path.write_text("".join(out), encoding="utf-8")
    return True, f"auto-resolved {hunks} pure-addition hunk(s)"


def verify_syntax(repo_dir: Path) -> tuple[bool, str]:
    js_check = run(
        [
            "node",
            "-e",
            (
                "const fs=require('fs'),h=fs.readFileSync('index.html','utf8');"
                "const m=h.match(/<script>([\\s\\S]*?)<\\/script>/);"
                "if(!m) throw new Error('Missing <script> block');"
                "new Function(m[1]);"
            ),
        ],
        cwd=repo_dir,
        timeout=60,
    )
    if js_check.returncode != 0:
        return False, f"index.html <script> syntax error: {truncate(js_check.stderr or js_check.stdout, 350)}"

    for rel in ("server.js", "tests/property.test.js", "tests/ui-a11y.spec.js"):
        p = repo_dir / rel
        if p.exists():
            chk = run(["node", "--check", rel], cwd=repo_dir, timeout=60)
            if chk.returncode != 0:
                return False, f"{rel} syntax error: {truncate(chk.stderr or chk.stdout, 350)}"
    return True, ""


def run_tests_and_proofs(
    repo_dir: Path,
    *,
    log_prefix: str,
    run_prove: bool,
) -> tuple[bool, str, str]:
    """Returns (ok, summary, log_path)."""
    syn_ok, syn_err = verify_syntax(repo_dir)
    if not syn_ok:
        return False, syn_err, ""

    test_log = Path(f"/tmp/{log_prefix}-test.log")
    t_res = run(["npm", "test"], cwd=repo_dir, timeout=240)
    combined = (t_res.stdout or "") + "\n" + (t_res.stderr or "")
    test_log.write_text(combined, encoding="utf-8")
    if t_res.returncode != 0:
        not_ok = [ln.strip() for ln in combined.splitlines() if ln.strip().startswith("not ok ")]
        tail_lines = [ln for ln in combined.splitlines() if ln.strip()][-15:]
        summary = "npm test failed"
        if not_ok:
            summary += f" ({len(not_ok)} failing: {'; '.join(not_ok[:3])})"
        summary += " | tail: " + " / ".join(tail_lines[-5:])
        return False, truncate(summary, 650), str(test_log)

    if run_prove:
        ensure_z3()
        prove_log = Path(f"/tmp/{log_prefix}-prove.log")
        p_res = run(["npm", "run", "prove"], cwd=repo_dir, timeout=180)
        p_combined = (p_res.stdout or "") + "\n" + (p_res.stderr or "")
        prove_log.write_text(p_combined, encoding="utf-8")
        if p_res.returncode != 0:
            return False, f"npm run prove failed: {truncate(p_combined[-500:], 500)}", str(prove_log)

    return True, "ok", str(test_log)


def squash_merge_pr(
    repo_dir: Path,
    pr_number: int,
    title: str,
    head_ref: str,
    *,
    pushed_branch: bool,
    has_merge_commit: bool,
) -> tuple[bool, str]:
    merge_cmd = [
        "gh",
        "pr",
        "merge",
        str(pr_number),
        "--repo",
        FULL_REPO,
        "--squash",
        "--delete-branch",
        "--subject",
        f"{title} (#{pr_number})",
    ]
    if pushed_branch:
        time.sleep(3)
    res = run(merge_cmd, cwd=repo_dir, timeout=120)
    if res.returncode == 0:
        return True, ""

    # Retry path: if we had a clean local merge commit we hadn't pushed yet, push it now and retry
    if not pushed_branch and has_merge_commit:
        p_res = run(["git", "push", "origin", f"HEAD:{head_ref}"], cwd=repo_dir, timeout=120)
        if p_res.returncode == 0:
            time.sleep(3)
            res = run(merge_cmd, cwd=repo_dir, timeout=120)
            if res.returncode == 0:
                return True, ""
        else:
            return False, f"push_rejected: {truncate(p_res.stderr, 300)}"
    else:
        time.sleep(3)
        res = run(merge_cmd, cwd=repo_dir, timeout=120)
        if res.returncode == 0:
            return True, ""

    return False, truncate(res.stderr or res.stdout, 400)


def cleanup_stale_branches(*, dry_run: bool = False) -> dict[str, Any]:
    """Remote-only cleanup via gh api (works even without local git clone)."""
    refs_res = run(
        [
            "gh",
            "api",
            "--paginate",
            f"repos/{FULL_REPO}/git/matching-refs/heads/stitch/",
        ],
        timeout=120,
    )
    if refs_res.returncode != 0:
        return {"deleted": [], "orphans": [], "error": truncate(refs_res.stderr, 300)}

    # --paginate may concatenate JSON arrays across pages
    raw = refs_res.stdout.strip()
    refs: list[dict[str, Any]] = []
    if raw:
        dec = json.JSONDecoder()
        idx = 0
        while idx < len(raw):
            while idx < len(raw) and raw[idx].isspace():
                idx += 1
            if idx >= len(raw):
                break
            chunk, idx = dec.raw_decode(raw, idx)
            if isinstance(chunk, list):
                refs.extend(chunk)

    stitch_branches: list[str] = []
    for item in refs:
        ref = item.get("ref") or ""
        if ref.startswith("refs/heads/"):
            b = ref[len("refs/heads/") :]
            if b not in PROTECTED_BRANCHES:
                stitch_branches.append(b)

    if not stitch_branches:
        return {"deleted": [], "orphans": [], "error": None}

    prs = run_json(
        [
            "gh",
            "pr",
            "list",
            "--repo",
            FULL_REPO,
            "--state",
            "all",
            "--limit",
            "250",
            "--json",
            "number,state,headRefName",
        ]
    )
    states_by_branch: dict[str, set[str]] = {}
    for pr in prs or []:
        b = pr.get("headRefName") or ""
        if b:
            states_by_branch.setdefault(b, set()).add(pr.get("state") or "")

    deleted: list[str] = []
    orphans: list[str] = []
    for b in sorted(stitch_branches):
        if b in PROTECTED_BRANCHES:
            continue
        states = states_by_branch.get(b)
        if states is None:
            # Fallback for branches older than the latest 250 PRs
            fb = run_json(
                [
                    "gh",
                    "pr",
                    "list",
                    "--repo",
                    FULL_REPO,
                    "--state",
                    "all",
                    "--head",
                    b,
                    "--limit",
                    "5",
                    "--json",
                    "state",
                ]
            )
            states = {item.get("state") or "" for item in (fb or [])}
        if "OPEN" in states:
            continue
        if "MERGED" in states:
            if not dry_run:
                enc = urllib.parse.quote(b, safe="/")
                del_res = run(
                    ["gh", "api", "-X", "DELETE", f"repos/{FULL_REPO}/git/refs/heads/{enc}"],
                    timeout=60,
                )
                if del_res.returncode == 0:
                    deleted.append(b)
            else:
                deleted.append(b)
        else:
            # No open or merged PR: check if commits ahead of main
            enc = urllib.parse.quote(b, safe="")
            cmp_res = run(
                ["gh", "api", f"repos/{FULL_REPO}/compare/main...{enc}", "--jq", ".ahead_by"],
                timeout=60,
            )
            if cmp_res.returncode == 0:
                try:
                    ahead = int((cmp_res.stdout or "0").strip())
                except ValueError:
                    ahead = 0
                if ahead > 0:
                    orphans.append(f"{b} (+{ahead} commits)")

    return {"deleted": deleted, "orphans": orphans, "error": None}


def cmd_run(args: argparse.Namespace) -> int:
    repo_dir = Path(args.repo_dir)
    eligible = list_eligible_prs()
    if args.max_prs and len(eligible) > args.max_prs:
        deferred = len(eligible) - args.max_prs
        eligible = eligible[: args.max_prs]
    else:
        deferred = 0

    if not eligible:
        cleanup = cleanup_stale_branches(dry_run=args.dry_run)
        print(
            json.dumps(
                {
                    "eligible_count": 0,
                    "deferred_count": 0,
                    "merged": [],
                    "needs_ai": [],
                    "stale_branches_deleted": len(cleanup["deleted"]),
                    "orphan_branches": cleanup["orphans"],
                    "cleanup_error": cleanup["error"],
                },
                ensure_ascii=False,
            )
        )
        return 0

    if args.dry_run:
        cleanup = cleanup_stale_branches(dry_run=True)
        print(
            json.dumps(
                {
                    "dry_run": True,
                    "eligible_count": len(eligible),
                    "deferred_count": deferred,
                    "eligible_prs": [{"number": p["number"], "title": p["title"]} for p in eligible],
                    "stale_branches_would_delete": len(cleanup["deleted"]),
                    "orphan_branches": cleanup["orphans"],
                },
                ensure_ascii=False,
            )
        )
        return 0

    ensure_repo_and_deps(repo_dir)

    merged: list[dict[str, Any]] = []
    needs_ai: list[dict[str, Any]] = []

    for pr in eligible:
        num = int(pr["number"])
        title = pr["title"]
        head_ref = pr["headRefName"]

        safe_ok, safe_reason, safe_detail, changed_files = scan_pr_safety(num)
        if not safe_ok:
            needs_ai.append(
                {
                    "number": num,
                    "title": title,
                    "headRefName": head_ref,
                    "reason": safe_reason,
                    "files": changed_files,
                    "detail": safe_detail,
                }
            )
            continue

        # Fetch latest PR branch right before checkout (Stitch Loop may auto-sync)
        f_res = run(["git", "fetch", "origin", head_ref], cwd=repo_dir, timeout=120)
        if f_res.returncode != 0:
            needs_ai.append(
                {
                    "number": num,
                    "title": title,
                    "headRefName": head_ref,
                    "reason": "fetch_failed",
                    "files": changed_files,
                    "detail": truncate(f_res.stderr, 300),
                }
            )
            continue

        co_res = run(["git", "checkout", "-B", f"pr-{num}", "FETCH_HEAD"], cwd=repo_dir)
        if co_res.returncode != 0:
            sync_main(repo_dir)
            needs_ai.append(
                {
                    "number": num,
                    "title": title,
                    "headRefName": head_ref,
                    "reason": "checkout_failed",
                    "files": changed_files,
                    "detail": truncate(co_res.stderr, 300),
                }
            )
            continue

        before_sha = run(["git", "rev-parse", "HEAD"], cwd=repo_dir).stdout.strip()
        m_res = run(
            ["git", "-c", "merge.conflictStyle=diff3", "merge", "origin/main", "--no-edit"],
            cwd=repo_dir,
            timeout=120,
        )

        auto_resolved = False
        if m_res.returncode != 0:
            unmerged_res = run(["git", "diff", "--name-only", "--diff-filter=U"], cwd=repo_dir)
            conflicted = [f.strip() for f in unmerged_res.stdout.splitlines() if f.strip()]
            all_ok = bool(conflicted)
            reasons: list[str] = []
            for rel in conflicted:
                ok_f, msg_f = try_resolve_pure_addition_diff3(repo_dir / rel)
                if not ok_f:
                    all_ok = False
                    reasons.append(f"{rel}: {msg_f}")
            if all_ok:
                syn_ok, syn_err = verify_syntax(repo_dir)
                if syn_ok:
                    run(["git", "add", *conflicted], cwd=repo_dir)
                    c_res = run(["git", "commit", "--no-edit"], cwd=repo_dir)
                    if c_res.returncode == 0:
                        auto_resolved = True
                    else:
                        all_ok = False
                        reasons.append(f"commit failed: {truncate(c_res.stderr, 200)}")
                else:
                    all_ok = False
                    reasons.append(syn_err)

            if not all_ok:
                sync_main(repo_dir)
                run(["git", "branch", "-D", f"pr-{num}"], cwd=repo_dir)
                needs_ai.append(
                    {
                        "number": num,
                        "title": title,
                        "headRefName": head_ref,
                        "reason": "merge_conflict",
                        "files": conflicted or changed_files,
                        "detail": "; ".join(reasons)[:400],
                    }
                )
                continue

        after_sha = run(["git", "rev-parse", "HEAD"], cwd=repo_dir).stdout.strip()
        has_merge_commit = after_sha != before_sha

        run_prove = "tests/prove_invariants.py" in changed_files
        ok_tests, test_summary, log_path = run_tests_and_proofs(
            repo_dir, log_prefix=f"nightly-pr-{num}", run_prove=run_prove
        )
        if not ok_tests:
            sync_main(repo_dir)
            run(["git", "branch", "-D", f"pr-{num}"], cwd=repo_dir)
            needs_ai.append(
                {
                    "number": num,
                    "title": title,
                    "headRefName": head_ref,
                    "reason": "test_failure",
                    "files": changed_files,
                    "detail": test_summary,
                    "log_path": log_path,
                }
            )
            continue

        pushed = False
        if auto_resolved and has_merge_commit:
            p_res = run(["git", "push", "origin", f"HEAD:{head_ref}"], cwd=repo_dir, timeout=120)
            if p_res.returncode != 0:
                sync_main(repo_dir)
                run(["git", "branch", "-D", f"pr-{num}"], cwd=repo_dir)
                needs_ai.append(
                    {
                        "number": num,
                        "title": title,
                        "headRefName": head_ref,
                        "reason": "push_rejected",
                        "files": changed_files,
                        "detail": truncate(p_res.stderr, 300),
                    }
                )
                continue
            pushed = True

        merged_ok, merge_err = squash_merge_pr(
            repo_dir,
            num,
            title,
            head_ref,
            pushed_branch=pushed,
            has_merge_commit=has_merge_commit,
        )
        sync_main(repo_dir)
        run(["git", "branch", "-D", f"pr-{num}"], cwd=repo_dir)
        if not merged_ok:
            needs_ai.append(
                {
                    "number": num,
                    "title": title,
                    "headRefName": head_ref,
                    "reason": "merge_failed",
                    "files": changed_files,
                    "detail": merge_err,
                }
            )
            continue

        merged.append({"number": num, "title": title, "auto_resolved_conflicts": auto_resolved})

    cleanup = cleanup_stale_branches(dry_run=False)
    print(
        json.dumps(
            {
                "eligible_count": len(eligible),
                "deferred_count": deferred,
                "merged": merged,
                "needs_ai": needs_ai,
                "stale_branches_deleted": len(cleanup["deleted"]),
                "orphan_branches": cleanup["orphans"],
                "cleanup_error": cleanup["error"],
            },
            ensure_ascii=False,
        )
    )
    return 0


def cmd_conflict_context(args: argparse.Namespace) -> int:
    """Checkout pr-<num>, attempt merge with diff3, and print ONLY conflict hunks
    with +/-20 lines of context and exact line numbers (never whole monolith files)."""
    repo_dir = Path(args.repo_dir)
    num = args.pr_number
    ensure_repo_and_deps(repo_dir)

    meta = run_json(
        [
            "gh",
            "pr",
            "view",
            str(num),
            "--repo",
            FULL_REPO,
            "--json",
            "number,title,headRefName,files",
        ]
    )
    head_ref = meta["headRefName"]
    run(["git", "fetch", "origin", head_ref], cwd=repo_dir, timeout=120)
    run(["git", "checkout", "-B", f"pr-{num}", "FETCH_HEAD"], cwd=repo_dir)
    m_res = run(
        ["git", "-c", "merge.conflictStyle=diff3", "merge", "origin/main", "--no-edit"],
        cwd=repo_dir,
        timeout=120,
    )

    unmerged_res = run(["git", "diff", "--name-only", "--diff-filter=U"], cwd=repo_dir)
    conflicted = [f.strip() for f in unmerged_res.stdout.splitlines() if f.strip()]

    hunks_out: dict[str, list[dict[str, Any]]] = {}
    for rel in conflicted:
        p = repo_dir / rel
        lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
        file_hunks: list[dict[str, Any]] = []
        i = 0
        while i < len(lines):
            if lines[i].startswith("<<<<<<<"):
                start = i
                end = i
                while end < len(lines) and not lines[end].startswith(">>>>>>>"):
                    end += 1
                ctx_start = max(0, start - 15)
                ctx_end = min(len(lines), end + 16)
                snippet_lines = [f"{ln_no + 1}: {lines[ln_no]}" for ln_no in range(ctx_start, ctx_end)]
                snippet = "\n".join(snippet_lines)
                if len(snippet) > 6000:
                    snippet = snippet[:5950] + "\n... [hunk truncated; use view_file on this range]"
                file_hunks.append(
                    {
                        "conflict_start_line": start + 1,
                        "conflict_end_line": end + 1,
                        "snippet": snippet,
                    }
                )
                i = end + 1
            else:
                i += 1
        hunks_out[rel] = file_hunks

    print(
        json.dumps(
            {
                "number": num,
                "title": meta["title"],
                "headRefName": head_ref,
                "merge_clean": m_res.returncode == 0,
                "conflicted_files": conflicted,
                "hunks": hunks_out,
            },
            ensure_ascii=False,
        )
    )
    return 0


def cmd_verify_pr(args: argparse.Namespace) -> int:
    repo_dir = Path(args.repo_dir)
    ok, summary, log_path = run_tests_and_proofs(
        repo_dir, log_prefix=f"nightly-pr-{args.pr_number}", run_prove=args.prove
    )
    print(json.dumps({"ok": ok, "summary": summary, "log_path": log_path}, ensure_ascii=False))
    return 0 if ok else 1


def cmd_finish_pr(args: argparse.Namespace) -> int:
    repo_dir = Path(args.repo_dir)
    num = args.pr_number
    meta = run_json(
        ["gh", "pr", "view", str(num), "--repo", FULL_REPO, "--json", "title,headRefName"]
    )
    title = args.title or meta["title"]
    head_ref = meta["headRefName"]

    p_res = run(["git", "push", "origin", f"HEAD:{head_ref}"], cwd=repo_dir, timeout=120)
    if p_res.returncode != 0:
        print(json.dumps({"merged": False, "error": f"push_rejected: {truncate(p_res.stderr, 300)}"}))
        return 1

    ok, err = squash_merge_pr(
        repo_dir,
        num,
        title,
        head_ref,
        pushed_branch=True,
        has_merge_commit=True,
    )
    sync_main(repo_dir)
    run(["git", "branch", "-D", f"pr-{num}"], cwd=repo_dir)
    print(json.dumps({"merged": ok, "number": num, "title": title, "error": err or None}, ensure_ascii=False))
    return 0 if ok else 1


def cmd_label_human(args: argparse.Namespace) -> int:
    repo_dir = Path(args.repo_dir)
    num = args.pr_number
    if (repo_dir / ".git").exists():
        sync_main(repo_dir)
        run(["git", "branch", "-D", f"pr-{num}"], cwd=repo_dir)

    run(
        [
            "gh",
            "label",
            "create",
            "stitch-needs-human",
            "--repo",
            FULL_REPO,
            "--color",
            "d93f0b",
            "--description",
            "Stitch PR needs manual intervention",
        ],
        timeout=60,
    )
    lbl = run(
        ["gh", "pr", "edit", str(num), "--repo", FULL_REPO, "--add-label", "stitch-needs-human"],
        timeout=60,
    )
    cmt = run(
        ["gh", "pr", "comment", str(num), "--repo", FULL_REPO, "--body", args.comment],
        timeout=60,
    )
    ok = lbl.returncode == 0 and cmt.returncode == 0
    print(
        json.dumps(
            {
                "labeled": ok,
                "number": num,
                "error": truncate((lbl.stderr + " " + cmt.stderr).strip(), 300) if not ok else None,
            },
            ensure_ascii=False,
        )
    )
    return 0 if ok else 1


def cmd_cleanup_branches(args: argparse.Namespace) -> int:
    cleanup = cleanup_stale_branches(dry_run=args.dry_run)
    print(
        json.dumps(
            {
                "stale_branches_deleted": len(cleanup["deleted"]),
                "deleted": cleanup["deleted"],
                "orphan_branches": cleanup["orphans"],
                "error": cleanup["error"],
            },
            ensure_ascii=False,
        )
    )
    return 0


def cmd_deploy(args: argparse.Namespace) -> int:
    repo_dir = Path(args.repo_dir)
    ensure_repo_and_deps(repo_dir)

    # Final verification on merged main (both property tests and Z3 formal proofs)
    ok_tests, test_summary, log_path = run_tests_and_proofs(
        repo_dir, log_prefix="nightly-final-main", run_prove=True
    )
    if not ok_tests:
        print(
            json.dumps(
                {
                    "deployed": False,
                    "ready": False,
                    "url": LIVE_URL,
                    "auth_error": False,
                    "error": f"Final main verification failed: {test_summary}",
                    "log_path": log_path,
                },
                ensure_ascii=False,
            )
        )
        return 1

    deploy_cmd = [
        "gcloud",
        "run",
        "deploy",
        CLOUD_RUN_SERVICE,
        f"--project={GCP_PROJECT}",
        f"--billing-project={GCP_PROJECT}",
        "--source",
        ".",
        f"--region={GCP_REGION}",
        "--allow-unauthenticated",
        "--max-instances=1",
        "--timeout=3600",
        "--cpu-boost",
        "--labels=managed-by=antigravity",
        "--quiet",
    ]
    d_res = run(
        deploy_cmd,
        cwd=repo_dir,
        env={"CLOUDSDK_CORE_INTERACTIVE_UX_STYLE": "OFF"},
        timeout=600,
    )
    if d_res.returncode != 0:
        err_text = (d_res.stderr or d_res.stdout or "").strip()
        auth_err = any(
            tok in err_text
            for tok in ("UNAUTHENTICATED", "401", "RefreshError", "Reauthentication required", "not logged in")
        )
        print(
            json.dumps(
                {
                    "deployed": False,
                    "ready": False,
                    "url": LIVE_URL,
                    "auth_error": auth_err,
                    "error": truncate(err_text[-600:], 500),
                },
                ensure_ascii=False,
            )
        )
        return 1

    desc_cmd = [
        "gcloud",
        "run",
        "services",
        "describe",
        CLOUD_RUN_SERVICE,
        f"--project={GCP_PROJECT}",
        f"--billing-project={GCP_PROJECT}",
        f"--region={GCP_REGION}",
        "--format=json(status.url,status.conditions)",
        "--quiet",
    ]
    s_res = run(desc_cmd, cwd=repo_dir, timeout=120)
    ready = False
    url = LIVE_URL
    if s_res.returncode == 0:
        try:
            info = json.loads(s_res.stdout)
            status = info.get("status") or {}
            url = status.get("url") or LIVE_URL
            for cond in status.get("conditions") or []:
                if cond.get("type") == "Ready" and str(cond.get("status")).lower() == "true":
                    ready = True
        except Exception:
            pass

    print(
        json.dumps(
            {
                "deployed": True,
                "ready": ready,
                "url": url,
                "auth_error": False,
                "error": None if ready else "Service did not report Ready: True",
            },
            ensure_ascii=False,
        )
    )
    return 0 if ready else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="Deterministic nightly Stitch PR merge helper")
    parser.add_argument("--repo-dir", default=str(DEFAULT_REPO_DIR))
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_run = sub.add_parser("run")
    p_run.add_argument("--dry-run", action="store_true")
    p_run.add_argument("--max-prs", type=int, default=50)
    p_run.set_defaults(func=cmd_run)

    p_ctx = sub.add_parser("conflict-context")
    p_ctx.add_argument("pr_number", type=int)
    p_ctx.set_defaults(func=cmd_conflict_context)

    p_ver = sub.add_parser("verify-pr")
    p_ver.add_argument("pr_number", type=int)
    p_ver.add_argument("--prove", action="store_true")
    p_ver.set_defaults(func=cmd_verify_pr)

    p_fin = sub.add_parser("finish-pr")
    p_fin.add_argument("pr_number", type=int)
    p_fin.add_argument("--title", default="")
    p_fin.set_defaults(func=cmd_finish_pr)

    p_lbl = sub.add_parser("label-human")
    p_lbl.add_argument("pr_number", type=int)
    p_lbl.add_argument("--comment", required=True)
    p_lbl.set_defaults(func=cmd_label_human)

    p_cln = sub.add_parser("cleanup-branches")
    p_cln.add_argument("--dry-run", action="store_true")
    p_cln.set_defaults(func=cmd_cleanup_branches)

    p_dep = sub.add_parser("deploy")
    p_dep.set_defaults(func=cmd_deploy)

    args = parser.parse_args()
    try:
        return args.func(args)
    except Exception as exc:
        print(json.dumps({"fatal_error": truncate(str(exc), 600)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    sys.exit(main())
