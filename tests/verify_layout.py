#!/usr/bin/env python3
"""Playwright layout regression checks for flex clipping and flush sticky footer."""

import argparse
import os
import socket
import subprocess
import sys
import time
import urllib.request
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VIEWPORTS = [(360, 640), (390, 844), (844, 390)]

SAMPLE_RACERS = [
    ("MaxV (Formula 1)", "#ef4444", "01:12.45", "#f5c518",
     "Časy kol: 1. kolo 00:36.20 | 2. kolo 00:36.25",
     "Nejlepší kolo: 00:36.20 | Max rychlost: 318 km/h | Mimo trať celkem: 0.4 s | Mezera k vítězi: —"),
    ("[BOT] Verstappen (Hyper Wing)", "#3b82f6", "01:13.91", "#f5c518",
     "Časy kol: 1. kolo 00:36.85 | 2. kolo 00:37.06",
     "Nejlepší kolo: 00:36.85 | Max rychlost: 314 km/h | Mimo trať celkem: 0.9 s | Mezera k vítězi: +00:01.46"),
    ("[BOT] Hamilton (Ground Effect)", "#22c55e", "01:15.22", "#f5c518",
     "Časy kol: 1. kolo 00:37.40 | 2. kolo 00:37.82",
     "Nejlepší kolo: 00:37.40 | Max rychlost: 311 km/h | Mimo trať celkem: 1.2 s | Mezera k vítězi: +00:02.77"),
    ("[BOT] Leclerc (Retro Cigar)", "#eab308", "vybouchl", "#f87171",
     "Časy kol: 1. kolo 00:38.10 | 2. kolo DNF",
     "Nejlepší kolo: 00:38.10 | Max rychlost: 304 km/h | Mimo trať celkem: 2.1 s | Mezera k vítězi: —"),
    ("[BOT] Norris (Street GT)", "#a855f7", "vyřazen", "#fb923c",
     "Časy kol: 1. kolo DNF",
     "Nejlepší kolo: — | Max rychlost: 289 km/h | Mimo trať celkem: 3.5 s | Mezera k vítězi: —"),
    ("[BOT] Piastri (Drift Spec)", "#06b6d4", "01:17.04", "#f5c518",
     "Časy kol: 1. kolo 00:38.40 | 2. kolo 00:38.64",
     "Nejlepší kolo: 00:38.40 | Max rychlost: 302 km/h | Mimo trať celkem: 1.4 s | Mezera k vítězi: +00:04.59"),
    ("[BOT] Russell (Aero GT)", "#f97316", "01:18.12", "#f5c518",
     "Časy kol: 1. kolo 00:38.90 | 2. kolo 00:39.22",
     "Nejlepší kolo: 00:38.90 | Max rychlost: 299 km/h | Mimo trať celkem: 1.8 s | Mezera k vítězi: +00:05.67"),
    ("[BOT] Alonso (Classic V10)", "#ec4899", "nedojel", "#94a3b8",
     "Časy kol: 1. kolo 00:39.50",
     "Nejlepší kolo: 00:39.50 | Max rychlost: 295 km/h | Mimo trať celkem: 2.4 s | Mezera k vítězi: —"),
]


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_server(port: int) -> subprocess.Popen:
    env = os.environ.copy()
    env["PORT"] = str(port)
    proc = subprocess.Popen(
        ["node", "server.js"],
        cwd=ROOT,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    url = f"http://127.0.0.1:{port}/"
    deadline = time.time() + 10.0
    while time.time() < deadline:
        if proc.poll() is not None:
            err = proc.stderr.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"server.js exited early: {err}")
        try:
            with urllib.request.urlopen(url, timeout=1.0) as resp:
                if resp.status == 200:
                    return proc
        except Exception:
            time.sleep(0.1)
    proc.terminate()
    raise RuntimeError("Timed out waiting for server.js to start")


def populate_finish_screen(page, count: int):
    racers = SAMPLE_RACERS[:count]
    page.evaluate(
        """(racers) => {
            document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
            const finish = document.getElementById('finishScreen');
            finish.classList.add('active');
            finish.scrollTop = 0;
            const list = document.getElementById('resultsList');
            list.replaceChildren();
            racers.forEach((r, idx) => {
                const [name, color, status, statusColor, laps, extra] = r;
                const row = document.createElement('div');
                row.className = 'result-row';
                const main = document.createElement('div');
                main.className = 'result-main';
                const pos = document.createElement('span');
                pos.textContent = `${idx + 1}.`;
                const dot = document.createElement('span');
                dot.className = 'color-dot';
                dot.style.backgroundColor = color;
                const label = document.createElement('span');
                label.textContent = name;
                const st = document.createElement('span');
                st.className = 'result-status';
                st.style.color = statusColor;
                st.textContent = status;
                main.append(pos, dot, label, st);
                const lapsEl = document.createElement('div');
                lapsEl.className = 'result-laps';
                lapsEl.textContent = laps;
                const extraEl = document.createElement('div');
                extraEl.className = 'result-laps';
                extraEl.textContent = extra;
                row.append(main, lapsEl, extraEl);
                list.appendChild(row);
            });
            document.getElementById('backToLobbyBtn').style.display = 'inline-flex';
        }""",
        racers,
    )


def verify_layout(screenshot_dir: str | None = None):
    port = pick_free_port()
    base_url = f"http://127.0.0.1:{port}/"
    proc = start_server(port)
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(args=["--no-sandbox"])
            try:
                # 1. Verify #joinScreen and #finishScreen across 360x640, 390x844, 844x390
                for vw, vh in VIEWPORTS:
                    ctx = browser.new_context(viewport={"width": vw, "height": vh})
                    page = ctx.new_page()
                    page.goto(base_url, wait_until="networkidle")

                    # Check #joinScreen
                    join_metrics = page.evaluate("""() => {
                        const screen = document.getElementById('joinScreen');
                        screen.scrollTop = 0;
                        const card = screen.querySelector('.card');
                        const title = card.querySelector('h1');
                        const cRect = card.getBoundingClientRect();
                        const tRect = title.getBoundingClientRect();
                        return {
                            scrollTop: screen.scrollTop,
                            cardTop: cRect.top,
                            cardBottom: cRect.bottom,
                            titleTop: tRect.top,
                            vh: window.innerHeight,
                            scrollHeight: screen.scrollHeight,
                            clientHeight: screen.clientHeight,
                        };
                    }""")
                    assert join_metrics["scrollTop"] == 0
                    assert join_metrics["cardTop"] >= 0, (
                        f"#joinScreen cardTop={join_metrics['cardTop']} < 0 at {vw}x{vh}"
                    )
                    assert join_metrics["titleTop"] >= 0, (
                        f"#joinScreen titleTop={join_metrics['titleTop']} < 0 at {vw}x{vh}"
                    )
                    if vw == 390 and vh == 844:
                        top_gap = join_metrics["cardTop"]
                        bottom_gap = join_metrics["vh"] - join_metrics["cardBottom"]
                        assert top_gap > 20 and abs(top_gap - bottom_gap) <= 2.5, (
                            f"#joinScreen short card should stay vertically centered at 390x844 "
                            f"(top_gap={top_gap}, bottom_gap={bottom_gap})"
                        )
                    if screenshot_dir and (vw, vh) == (844, 390):
                        page.screenshot(path=os.path.join(screenshot_dir, "join-844x390.png"))
                    print(
                        f"PASS joinScreen {vw}x{vh}: cardTop={join_metrics['cardTop']:.1f}, "
                        f"titleTop={join_metrics['titleTop']:.1f}"
                    )

                    # Check #finishScreen with 8 racers
                    populate_finish_screen(page, 8)
                    fin_metrics = page.evaluate("""() => {
                        const screen = document.getElementById('finishScreen');
                        const card = screen.querySelector('.card');
                        const title = document.getElementById('finishTitle');
                        const cRect = card.getBoundingClientRect();
                        const tRect = title.getBoundingClientRect();
                        const initial = {
                            scrollTop: screen.scrollTop,
                            cardTop: cRect.top,
                            titleTop: tRect.top,
                            scrollHeight: screen.scrollHeight,
                            clientHeight: screen.clientHeight,
                        };
                        screen.scrollTop = screen.scrollHeight;
                        const btnRect = document.getElementById('backToLobbyBtn').getBoundingClientRect();
                        initial.btnBottomAtEnd = btnRect.bottom;
                        initial.vh = window.innerHeight;
                        screen.scrollTop = 0;
                        return initial;
                    }""")
                    assert fin_metrics["scrollTop"] == 0
                    assert fin_metrics["cardTop"] >= 0, (
                        f"#finishScreen cardTop={fin_metrics['cardTop']} < 0 at {vw}x{vh}"
                    )
                    assert fin_metrics["titleTop"] >= 0, (
                        f"#finishScreen titleTop={fin_metrics['titleTop']} < 0 at {vw}x{vh}"
                    )
                    assert fin_metrics["btnBottomAtEnd"] <= fin_metrics["vh"] + 1, (
                        f"#backToLobbyBtn unreachable at {vw}x{vh}: {fin_metrics['btnBottomAtEnd']} > {fin_metrics['vh']}"
                    )
                    if screenshot_dir and (vw, vh) in ((390, 844), (360, 640)):
                        page.screenshot(path=os.path.join(screenshot_dir, f"finish-{vw}x{vh}.png"))
                    print(
                        f"PASS finishScreen(8) {vw}x{vh}: cardTop={fin_metrics['cardTop']:.1f}, "
                        f"titleTop={fin_metrics['titleTop']:.1f}"
                    )

                    # Check short #finishScreen (1 racer) stays vertically centered on 390x844
                    if (vw, vh) == (390, 844):
                        populate_finish_screen(page, 1)
                        short_fin = page.evaluate("""() => {
                            const cRect = document.querySelector('#finishScreen > .card').getBoundingClientRect();
                            return { cardTop: cRect.top, cardBottom: cRect.bottom, vh: window.innerHeight };
                        }""")
                        top_gap = short_fin["cardTop"]
                        bottom_gap = short_fin["vh"] - short_fin["cardBottom"]
                        assert top_gap > 50 and abs(top_gap - bottom_gap) <= 2.5, (
                            f"#finishScreen(1) should stay centered at 390x844 "
                            f"(top_gap={top_gap}, bottom_gap={bottom_gap})"
                        )
                        print(
                            f"PASS finishScreen(1) centered 390x844: "
                            f"top_gap={top_gap:.1f}, bottom_gap={bottom_gap:.1f}"
                        )

                    ctx.close()

                # 2. Verify #lobbyScreen host sticky footer & guest bottom spacing at 360x640
                host_ctx = browser.new_context(viewport={"width": 360, "height": 640})
                host_page = host_ctx.new_page()
                host_page.goto(base_url, wait_until="networkidle")
                host_page.fill("#playerNameInput", "HostPlayer")
                host_page.click("#joinBtn")
                host_page.wait_for_selector("#lobbyScreen.active", timeout=5000)
                host_page.wait_for_selector("#hostLobbyControls", state="visible", timeout=5000)

                host_metrics = host_page.evaluate("""() => {
                    const screen = document.getElementById('lobbyScreen');
                    const card = screen.querySelector('.card');
                    const footer = document.getElementById('hostLobbyControls');
                    screen.scrollTop = 0;
                    const f0 = footer.getBoundingClientRect();
                    screen.scrollTop = 100;
                    const f100 = footer.getBoundingClientRect();
                    const c100 = card.getBoundingClientRect();
                    return {
                        vh: window.innerHeight,
                        scrollHeight: screen.scrollHeight,
                        clientHeight: screen.clientHeight,
                        rectBottomAt0: f0.bottom,
                        rectBottomAt100: f100.bottom,
                        footerLeft: f100.left,
                        footerRight: f100.right,
                        cardLeft: c100.left,
                        cardRight: c100.right,
                    };
                }""")
                assert host_metrics["scrollHeight"] > host_metrics["clientHeight"], (
                    "Expected #lobbyScreen to overflow vertically at 360x640"
                )
                assert abs(host_metrics["rectBottomAt0"] - host_metrics["vh"]) <= 1.0, (
                    f"Host sticky footer rectBottom={host_metrics['rectBottomAt0']} != {host_metrics['vh']} at scrollTop=0"
                )
                assert abs(host_metrics["rectBottomAt100"] - host_metrics["vh"]) <= 1.0, (
                    f"Host sticky footer rectBottom={host_metrics['rectBottomAt100']} != {host_metrics['vh']} at scrollTop=100"
                )
                assert abs(host_metrics["footerLeft"] - (host_metrics["cardLeft"] + 1)) <= 1.5, (
                    f"Footer left bleed mismatch: {host_metrics['footerLeft']} vs {host_metrics['cardLeft'] + 1}"
                )
                assert abs(host_metrics["footerRight"] - (host_metrics["cardRight"] - 1)) <= 1.5, (
                    f"Footer right bleed mismatch: {host_metrics['footerRight']} vs {host_metrics['cardRight'] - 1}"
                )
                if screenshot_dir:
                    host_page.screenshot(path=os.path.join(screenshot_dir, "lobby-host-360x640.png"))
                print(
                    f"PASS lobbyScreen host 360x640: rectBottom={host_metrics['rectBottomAt100']:.1f} "
                    f"(vh={host_metrics['vh']})"
                )

                # Guest view in a second browser context while host stays connected
                guest_ctx = browser.new_context(viewport={"width": 360, "height": 640})
                guest_page = guest_ctx.new_page()
                guest_page.goto(base_url, wait_until="networkidle")
                guest_page.fill("#playerNameInput", "GuestPlayer")
                guest_page.click("#joinBtn")
                guest_page.wait_for_selector("#lobbyScreen.active", timeout=5000)

                guest_metrics = guest_page.evaluate("""() => {
                    const screen = document.getElementById('lobbyScreen');
                    const card = screen.querySelector('.card');
                    const footer = document.getElementById('hostLobbyControls');
                    screen.scrollTop = screen.scrollHeight;
                    const cRect = card.getBoundingClientRect();
                    const cardStyle = getComputedStyle(card);
                    return {
                        footerDisplay: getComputedStyle(footer).display,
                        marginBottom: parseFloat(cardStyle.marginBottom),
                        bottomGap: window.innerHeight - cRect.bottom,
                        vh: window.innerHeight,
                    };
                }""")
                assert guest_metrics["footerDisplay"] == "none", (
                    f"Expected #hostLobbyControls hidden for guest, got {guest_metrics['footerDisplay']}"
                )
                assert guest_metrics["marginBottom"] >= 24.0, (
                    f"Expected guest card margin-bottom >= 24px, got {guest_metrics['marginBottom']}"
                )
                assert guest_metrics["bottomGap"] >= 23.0, (
                    f"Expected guest bottom card spacing >= 23px when scrolled to bottom, got {guest_metrics['bottomGap']}"
                )
                if screenshot_dir:
                    guest_page.screenshot(path=os.path.join(screenshot_dir, "lobby-guest-360x640.png"))
                print(
                    f"PASS lobbyScreen guest 360x640: footerDisplay={guest_metrics['footerDisplay']}, "
                    f"marginBottom={guest_metrics['marginBottom']:.1f}, bottomGap={guest_metrics['bottomGap']:.1f}"
                )

                guest_ctx.close()
                host_ctx.close()
            finally:
                browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--screenshots", default=None, help="Directory to save verification screenshots")
    args = parser.parse_args()
    verify_layout(args.screenshots)
    print("ALL LAYOUT CHECKS PASSED")
