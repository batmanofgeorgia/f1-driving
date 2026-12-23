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
RACE_HUD_VIEWPORTS = [(360, 640), (390, 844), (414, 896), (640, 360), (844, 390)]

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


def rect_overlap(a: dict, b: dict) -> tuple[float, float]:
    ox = min(a["right"], b["right"]) - max(a["left"], b["left"])
    oy = min(a["bottom"], b["bottom"]) - max(a["top"], b["top"])
    return (max(0.0, ox), max(0.0, oy))


def setup_race_hud(page, show_off_warn: bool, exit_confirming: bool):
    page.evaluate(
        """({ showOffWarn, exitConfirming }) => {
            document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
            const race = document.getElementById('raceScreen');
            race.classList.add('active');

            document.getElementById('hudPos').textContent = 'P2/8';
            document.getElementById('hudLap').textContent = 'Kolo 2/3';
            document.getElementById('hudLapTime').textContent = '1:24.8';
            document.getElementById('hudSpeed').textContent = '286 km/h';

            const offWarn = document.getElementById('hudOffWarn');
            offWarn.style.display = showOffWarn ? 'inline-flex' : 'none';

            const exitBtn = document.getElementById('hudExitBtn');
            exitBtn.textContent = exitConfirming ? 'Potvrdit?' : 'Lobby';
            exitBtn.classList.toggle('confirming', exitConfirming);

            const startLights = document.getElementById('startLights');
            startLights.style.display = 'flex';
            startLights.querySelectorAll('.light').forEach((el, idx) => {
                el.classList.toggle('on', idx < 3);
            });
            document.getElementById('startLightsLabel').textContent = 'Startovní světla 3 z 5';

            const lbList = document.querySelector('#leaderboard .lb-list');
            lbList.replaceChildren();
            const entries = [
                ['1. MaxV', '#ef4444'],
                ['2. Verstappen', '#3b82f6'],
                ['3. Hamilton', '#22c55e'],
                ['4. Leclerc', '#eab308'],
            ];
            for (const [label, color] of entries) {
                const li = document.createElement('li');
                li.className = 'lb-row';
                const dot = document.createElement('span');
                dot.className = 'lb-dot';
                dot.style.backgroundColor = color;
                const txt = document.createElement('span');
                txt.textContent = label;
                li.append(dot, txt);
                lbList.appendChild(li);
            }
        }""",
        {"showOffWarn": show_off_warn, "exitConfirming": exit_confirming},
    )


def verify_race_hud(browser, base_url: str, screenshot_dir: str | None = None):
    states = [
        ("default", False, False),
        ("off_warn", True, False),
        ("exit_confirm", True, True),
    ]
    hud_buttons = ("soundToggleBtn", "autoGasBtn", "hudExitBtn")

    for vw, vh in RACE_HUD_VIEWPORTS:
        ctx = browser.new_context(viewport={"width": vw, "height": vh})
        page = ctx.new_page()
        page.goto(base_url, wait_until="networkidle")

        for state_name, show_off_warn, exit_confirming in states:
            setup_race_hud(page, show_off_warn, exit_confirming)
            metrics = page.evaluate("""() => {
                const rectOf = (el) => {
                    const r = el.getBoundingClientRect();
                    return {
                        left: r.left,
                        top: r.top,
                        right: r.right,
                        bottom: r.bottom,
                        width: r.width,
                        height: r.height,
                    };
                };
                const hudTop = document.querySelector('.hud-top');
                const hudBar = document.querySelector('.hud-bar');
                const steeringZone = document.getElementById('steeringZone');
                return {
                    vw: window.innerWidth,
                    vh: window.innerHeight,
                    hudTopZ: parseInt(getComputedStyle(hudTop).zIndex, 10),
                    hudTopPointerEvents: getComputedStyle(hudTop).pointerEvents,
                    steeringZoneZ: parseInt(getComputedStyle(steeringZone).zIndex, 10),
                    rects: {
                        hudTop: rectOf(hudTop),
                        hudBar: rectOf(hudBar),
                        leaderboard: rectOf(document.getElementById('leaderboard')),
                        minimapCanvas: rectOf(document.getElementById('minimapCanvas')),
                        startLights: rectOf(document.getElementById('startLights')),
                        steeringZone: rectOf(steeringZone),
                        soundToggleBtn: rectOf(document.getElementById('soundToggleBtn')),
                        autoGasBtn: rectOf(document.getElementById('autoGasBtn')),
                        hudExitBtn: rectOf(document.getElementById('hudExitBtn')),
                    },
                };
            }""")

            assert metrics["hudTopZ"] > metrics["steeringZoneZ"], (
                f".hud-top z-index ({metrics['hudTopZ']}) must exceed #steeringZone ({metrics['steeringZoneZ']}) "
                f"at {vw}x{vh} [{state_name}]"
            )
            assert metrics["hudTopPointerEvents"] == "none", (
                f".hud-top pointer-events must be 'none', got {metrics['hudTopPointerEvents']!r}"
            )

            rects = metrics["rects"]
            pairs = [
                ("hudTop", "leaderboard"),
                ("hudTop", "minimapCanvas"),
                ("hudTop", "startLights"),
                ("hudTop", "steeringZone"),
                ("hudBar", "leaderboard"),
                ("hudBar", "minimapCanvas"),
                ("hudBar", "startLights"),
                ("hudBar", "steeringZone"),
                ("minimapCanvas", "leaderboard"),
            ]
            for a_name, b_name in pairs:
                ox, oy = rect_overlap(rects[a_name], rects[b_name])
                assert ox == 0.0 or oy == 0.0, (
                    f"Overlap between {a_name} and {b_name} ({ox:.1f}x{oy:.1f}px) "
                    f"at {vw}x{vh} [{state_name}]: {rects[a_name]} vs {rects[b_name]}"
                )

            for btn_name in hud_buttons:
                btn = rects[btn_name]
                assert btn["width"] >= 44.0 and btn["height"] >= 44.0, (
                    f"#{btn_name} touch target too small ({btn['width']:.1f}x{btn['height']:.1f}px) "
                    f"at {vw}x{vh} [{state_name}]"
                )
                assert btn["left"] >= 0 and btn["top"] >= 0 and btn["right"] <= metrics["vw"] and btn["bottom"] <= metrics["vh"], (
                    f"#{btn_name} out of viewport at {vw}x{vh} [{state_name}]: {btn}"
                )

            for i, a_name in enumerate(hud_buttons):
                for b_name in hud_buttons[i + 1:]:
                    ox, oy = rect_overlap(rects[a_name], rects[b_name])
                    assert ox == 0.0 or oy == 0.0, (
                        f"Overlap between #{a_name} and #{b_name} ({ox:.1f}x{oy:.1f}px) "
                        f"at {vw}x{vh} [{state_name}]"
                    )

            if screenshot_dir and state_name == "exit_confirm" and (vw, vh) in ((360, 640), (390, 844), (640, 360), (844, 390)):
                page.screenshot(path=os.path.join(screenshot_dir, f"race-hud-{vw}x{vh}.png"))

            print(
                f"PASS raceScreen HUD {vw}x{vh} [{state_name}]: "
                f"hudTop.bottom={rects['hudTop']['bottom']:.1f}, "
                f"startLights.top={rects['startLights']['top']:.1f}, "
                f"steeringZone.top={rects['steeringZone']['top']:.1f}"
            )

        ctx.close()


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

                # 3. Verify #drawScreen bottom zoom/pan bar layout & interactions at 390x844
                host_page.set_viewport_size({"width": 390, "height": 844})
                draw_page = host_page
                draw_page.wait_for_selector("#openDrawBtn", state="visible", timeout=5000)
                draw_page.click("#openDrawBtn")
                draw_page.wait_for_selector("#drawScreen.active", timeout=5000)

                draw_layout = draw_page.evaluate("""() => {
                    const hud = document.querySelector('.draw-canvas-hud');
                    const statusPill = document.getElementById('drawStatusPill');
                    const statusText = document.getElementById('drawStatusText');
                    const zoomBar = document.querySelector('.draw-zoom-bar');
                    const controls = document.querySelector('.draw-controls');
                    const ids = ['zoomOutBtn', 'resetZoomBtn', 'zoomInBtn', 'drawPanModeBtn'];
                    const buttons = {};
                    for (const id of ids) {
                        const el = document.getElementById(id);
                        const r = el.getBoundingClientRect();
                        buttons[id] = {
                            width: r.width,
                            height: r.height,
                            top: r.top,
                            bottom: r.bottom,
                            cy: r.top + r.height / 2,
                            disabled: el.disabled,
                            text: el.textContent.trim(),
                            ariaPressed: el.getAttribute('aria-pressed'),
                        };
                    }
                    const zRect = zoomBar.getBoundingClientRect();
                    const cRect = controls.getBoundingClientRect();
                    return {
                        resetInHud: Boolean(hud && hud.querySelector('#resetZoomBtn')),
                        statusTruncated: statusText.scrollWidth > statusText.clientWidth + 1,
                        statusPillOverflow: statusPill.scrollWidth > statusPill.clientWidth + 1,
                        zoomBarBottom: zRect.bottom,
                        controlsTop: cRect.top,
                        buttons,
                    };
                }""")
                assert not draw_layout["resetInHud"], "#resetZoomBtn must be removed from .draw-canvas-hud"
                assert not draw_layout["statusTruncated"] and not draw_layout["statusPillOverflow"], (
                    f"#drawStatusPill should not truncate full status text: {draw_layout}"
                )
                assert draw_layout["zoomBarBottom"] <= draw_layout["controlsTop"] + 1, (
                    f".draw-zoom-bar should sit above .draw-controls "
                    f"({draw_layout['zoomBarBottom']} > {draw_layout['controlsTop']})"
                )
                for btn_id, metrics in draw_layout["buttons"].items():
                    assert metrics["width"] >= 44 and metrics["height"] >= 44, (
                        f"#{btn_id} below 44x44 hit target: {metrics['width']:.1f}x{metrics['height']:.1f}"
                    )
                    assert metrics["cy"] > 380, (
                        f"#{btn_id} cy={metrics['cy']:.1f} is above 380px thumb threshold"
                    )
                assert draw_layout["buttons"]["zoomOutBtn"]["disabled"] is True
                assert draw_layout["buttons"]["resetZoomBtn"]["disabled"] is True
                assert draw_layout["buttons"]["resetZoomBtn"]["text"] == "1,0×"
                assert draw_layout["buttons"]["zoomInBtn"]["disabled"] is False
                assert draw_layout["buttons"]["drawPanModeBtn"]["text"] == "Kreslit"
                assert draw_layout["buttons"]["drawPanModeBtn"]["ariaPressed"] == "false"
                print(
                    "PASS drawScreen zoom bar layout 390x844: "
                    + ", ".join(
                        f"{k}={v['width']:.0f}x{v['height']:.0f}@cy={v['cy']:.0f}"
                        for k, v in draw_layout["buttons"].items()
                    )
                )

                # Test discrete zoom stepping: 1.0 -> 1.5 -> 2.0 -> 2.5 -> 3.0 -> back to 1.0
                expected_up = ["1,5×", "2,0×", "2,5×", "3,0×"]
                for label in expected_up:
                    draw_page.click("#zoomInBtn")
                    state = draw_page.evaluate("""() => ({
                        label: document.getElementById('resetZoomBtn').textContent.trim(),
                        outDisabled: document.getElementById('zoomOutBtn').disabled,
                        resetDisabled: document.getElementById('resetZoomBtn').disabled,
                        inDisabled: document.getElementById('zoomInBtn').disabled,
                    })""")
                    assert state["label"] == label, f"Expected zoom {label}, got {state['label']}"
                    assert state["outDisabled"] is False
                    assert state["resetDisabled"] is False
                    assert state["inDisabled"] is (label == "3,0×")

                for label in ["2,5×", "2,0×", "1,5×", "1,0×"]:
                    draw_page.click("#zoomOutBtn")
                    state = draw_page.evaluate("""() => ({
                        label: document.getElementById('resetZoomBtn').textContent.trim(),
                        outDisabled: document.getElementById('zoomOutBtn').disabled,
                        resetDisabled: document.getElementById('resetZoomBtn').disabled,
                        inDisabled: document.getElementById('zoomInBtn').disabled,
                    })""")
                    assert state["label"] == label, f"Expected zoom {label}, got {state['label']}"
                    assert state["outDisabled"] is (label == "1,0×")
                    assert state["resetDisabled"] is (label == "1,0×")
                    assert state["inDisabled"] is False
                print("PASS drawScreen discrete zoom stepping 1,0× <-> 3,0×")

                # Load preset circuit, activate Posun from 1.0x -> steps to 1.5x
                draw_page.click('[data-preset="monza"]')
                draw_page.click("#drawPanModeBtn")
                pan_state = draw_page.evaluate("""() => ({
                    label: document.getElementById('resetZoomBtn').textContent.trim(),
                    modeText: document.getElementById('drawPanModeBtn').textContent.trim(),
                    ariaPressed: document.getElementById('drawPanModeBtn').getAttribute('aria-pressed'),
                    draft: sessionStorage.getItem('f1_draw_draft'),
                    canvasData: document.getElementById('drawCanvas').toDataURL(),
                })""")
                assert pan_state["label"] == "1,5×", f"Activating Posun at 1.0x should step to 1,5×, got {pan_state['label']}"
                assert pan_state["modeText"] == "Posun"
                assert pan_state["ariaPressed"] == "true"
                assert pan_state["draft"], "Expected preset track draft in sessionStorage"

                if screenshot_dir:
                    draw_page.screenshot(path=os.path.join(screenshot_dir, "draw-editor-390x844-pan.png"))

                # Drag single finger in Posun mode -> canvas pans without modifying track points
                canvas_box = draw_page.locator("#drawCanvas").bounding_box()
                cx = canvas_box["x"] + canvas_box["width"] * 0.5
                cy = canvas_box["y"] + canvas_box["height"] * 0.5
                draw_page.mouse.move(cx, cy)
                draw_page.mouse.down()
                draw_page.mouse.move(cx + 70, cy + 45, steps=5)
                draw_page.mouse.up()

                after_pan = draw_page.evaluate("""() => ({
                    draft: sessionStorage.getItem('f1_draw_draft'),
                    canvasData: document.getElementById('drawCanvas').toDataURL(),
                    statusClass: document.getElementById('drawStatusPill').className,
                })""")
                assert after_pan["draft"] == pan_state["draft"], "Panning in Posun mode must not alter track points"
                assert after_pan["canvasData"] != pan_state["canvasData"], "Panning in Posun mode should move the rendered canvas"
                assert "is-valid" in after_pan["statusClass"], "Preset track should remain valid after panning"

                # Two-finger pinch during Posun mode cancels single-finger pan and adjusts zoom cleanly
                pinch_result = draw_page.evaluate("""() => {
                    const canvas = document.getElementById('drawCanvas');
                    const rect = canvas.getBoundingClientRect();
                    const cx = rect.left + rect.width * 0.5;
                    const cy = rect.top + rect.height * 0.5;
                    const fire = (type, pointerId, clientX, clientY) => {
                        canvas.dispatchEvent(new PointerEvent(type, {
                            bubbles: true,
                            cancelable: true,
                            pointerId,
                            pointerType: 'touch',
                            isPrimary: pointerId === 1,
                            clientX,
                            clientY,
                        }));
                    };
                    // Start single-finger pan, then add second finger and spread apart
                    fire('pointerdown', 1, cx - 25, cy);
                    fire('pointerdown', 2, cx + 25, cy);
                    fire('pointermove', 1, cx - 50, cy);
                    fire('pointermove', 2, cx + 50, cy);
                    const zoomedLabel = document.getElementById('resetZoomBtn').textContent.trim();
                    fire('pointerup', 2, cx + 50, cy);
                    fire('pointerup', 1, cx - 50, cy);
                    return {
                        zoomedLabel,
                        draft: sessionStorage.getItem('f1_draw_draft'),
                    };
                }""")
                zoom_val = float(pinch_result["zoomedLabel"].replace("×", "").replace(",", "."))
                assert zoom_val > 1.55, f"Expected two-finger pinch in Posun mode to zoom > 1.5x, got {pinch_result['zoomedLabel']}"
                assert pinch_result["draft"] == pan_state["draft"], "Two-finger pinch in Posun mode must not alter track points"

                # Step zoom down via '-' to 1.0x while in Posun mode -> clamps pan & switches back to Kreslit
                for _ in range(6):
                    if draw_page.evaluate("() => document.getElementById('zoomOutBtn').disabled"):
                        break
                    draw_page.click("#zoomOutBtn")
                reset_state = draw_page.evaluate("""() => ({
                    label: document.getElementById('resetZoomBtn').textContent.trim(),
                    resetDisabled: document.getElementById('resetZoomBtn').disabled,
                    modeText: document.getElementById('drawPanModeBtn').textContent.trim(),
                    ariaPressed: document.getElementById('drawPanModeBtn').getAttribute('aria-pressed'),
                })""")
                assert reset_state["label"] == "1,0×"
                assert reset_state["resetDisabled"] is True
                assert reset_state["modeText"] == "Kreslit"
                assert reset_state["ariaPressed"] == "false"

                # Re-opening #drawScreen resets interaction mode to Kreslit
                draw_page.click("#drawPanModeBtn")
                assert draw_page.get_attribute("#drawPanModeBtn", "aria-pressed") == "true"
                draw_page.click("#cancelDrawBtn")
                draw_page.wait_for_selector("#lobbyScreen.active", timeout=5000)
                draw_page.click("#openDrawBtn")
                draw_page.wait_for_selector("#drawScreen.active", timeout=5000)
                assert draw_page.get_attribute("#drawPanModeBtn", "aria-pressed") == "false"
                assert draw_page.text_content("#drawPanModeBtn").strip() == "Kreslit"
                print("PASS drawScreen Posun pan, two-finger pinch, 1.0x auto-reset, and reopen reset")

                # 4. Verify #drawScreen portrait reflow and #orientationHint keyboard focus restoration
                draw_validation_states = [
                    ("is-neutral", "Nakresli smyčku nebo vyber okruh"),
                    ("is-neutral", "Pusť pro uzavření smyčky"),
                    ("is-neutral", "Kreslení · 1 250 m"),
                    ("is-invalid", "Trať kříží sama sebe"),
                    ("is-invalid", "Překryv silnice (< 96)"),
                    ("is-invalid", "Příliš málo bodů (nakresli delší smyčku)"),
                    ("is-invalid", "Příliš mnoho bodů (max. 5000)"),
                    ("is-invalid", "Příliš krátká (min. 700 m)"),
                    ("is-invalid", "Příliš krátká (412 / 700 m)"),
                    ("is-valid", "Trať OK · 3 450 m"),
                ]

                for vw, vh in [(320, 568), (375, 667)]:
                    host_page.set_viewport_size({"width": vw, "height": vh})
                    host_page.evaluate("""() => {
                        const hint = document.getElementById('orientationHint');
                        hint.classList.remove('dismissed');
                        const zoomBtn = document.getElementById('resetZoomBtn');
                        zoomBtn.textContent = '1,0×';
                        zoomBtn.disabled = true;
                    }""")
                    host_page.wait_for_selector("#orientationHint", state="visible", timeout=5000)

                    # Check orientation hint text reflow and 44x44 touch target
                    hint_metrics = host_page.evaluate("""() => {
                        const span = document.querySelector('.orientation-hint-main span');
                        const closeBtn = document.getElementById('dismissHintBtn');
                        const cRect = closeBtn.getBoundingClientRect();
                        return {
                            scrollWidth: span.scrollWidth,
                            clientWidth: span.clientWidth,
                            closeW: cRect.width,
                            closeH: cRect.height,
                        };
                    }""")
                    assert hint_metrics["scrollWidth"] <= hint_metrics["clientWidth"] + 1, (
                        f".orientation-hint-main span overflowed at {vw}x{vh}: "
                        f"{hint_metrics['scrollWidth']} > {hint_metrics['clientWidth']}"
                    )
                    assert hint_metrics["closeW"] >= 44 and hint_metrics["closeH"] >= 44, (
                        f"#dismissHintBtn touch target too small at {vw}x{vh}: "
                        f"{hint_metrics['closeW']}x{hint_metrics['closeH']}"
                    )

                    # Check all Czech validation states under both default (1,0×) and zoomed (2,0×) states
                    for zoom_label, zoom_disabled in [("1,0×", True), ("2,0×", False)]:
                        for cls, text in draw_validation_states:
                            pill_metrics = host_page.evaluate(
                                """({ cls, text, zoomLabel, zoomDisabled }) => {
                                    const pill = document.getElementById('drawStatusPill');
                                    const label = document.getElementById('drawStatusText');
                                    const zoomBtn = document.getElementById('resetZoomBtn');
                                    pill.classList.remove('is-valid', 'is-invalid', 'is-neutral');
                                    pill.classList.add(cls);
                                    label.textContent = text;
                                    zoomBtn.textContent = zoomLabel;
                                    zoomBtn.disabled = zoomDisabled;
                                    const pRect = pill.getBoundingClientRect();
                                    const zRect = zoomBtn.getBoundingClientRect();
                                    const overlap = !(
                                        pRect.right <= zRect.left + 0.5 ||
                                        zRect.right <= pRect.left + 0.5 ||
                                        pRect.bottom <= zRect.top + 0.5 ||
                                        zRect.bottom <= pRect.top + 0.5
                                    );
                                    return {
                                        pillScrollW: pill.scrollWidth,
                                        pillClientW: pill.clientWidth,
                                        textScrollW: label.scrollWidth,
                                        textClientW: label.clientWidth,
                                        zoomW: zRect.width,
                                        zoomH: zRect.height,
                                        overlap,
                                    };
                                }""",
                                {"cls": cls, "text": text, "zoomLabel": zoom_label, "zoomDisabled": zoom_disabled},
                            )
                            assert pill_metrics["pillScrollW"] <= pill_metrics["pillClientW"] + 1, (
                                f"#drawStatusPill overflowed at {vw}x{vh} ({zoom_label}, {text!r}): "
                                f"{pill_metrics['pillScrollW']} > {pill_metrics['pillClientW']}"
                            )
                            assert pill_metrics["textScrollW"] <= pill_metrics["textClientW"] + 1, (
                                f"#drawStatusText overflowed at {vw}x{vh} ({zoom_label}, {text!r}): "
                                f"{pill_metrics['textScrollW']} > {pill_metrics['textClientW']}"
                            )
                            assert pill_metrics["zoomW"] >= 44 and pill_metrics["zoomH"] >= 44, (
                                f"#resetZoomBtn touch target too small at {vw}x{vh} ({zoom_label}): "
                                f"{pill_metrics['zoomW']}x{pill_metrics['zoomH']}"
                            )
                            assert not pill_metrics["overlap"], (
                                f"#drawStatusPill overlapped #resetZoomBtn at {vw}x{vh} ({zoom_label}, {text!r})"
                            )

                    # Restore default empty state for screenshot and keyboard dismiss checks
                    host_page.evaluate("""() => {
                        const pill = document.getElementById('drawStatusPill');
                        const label = document.getElementById('drawStatusText');
                        const zoomBtn = document.getElementById('resetZoomBtn');
                        pill.classList.remove('is-valid', 'is-invalid', 'is-neutral');
                        pill.classList.add('is-neutral');
                        label.textContent = 'Nakresli smyčku nebo vyber okruh';
                        zoomBtn.textContent = '1,0×';
                        zoomBtn.disabled = true;
                    }""")
                    if screenshot_dir:
                        host_page.screenshot(path=os.path.join(screenshot_dir, f"draw-portrait-{vw}x{vh}.png"))

                    # Test keyboard dismissal with both Enter and Space
                    for key in ("Enter", "Space"):
                        host_page.evaluate("""() => {
                            const hint = document.getElementById('orientationHint');
                            hint.classList.remove('dismissed');
                            document.getElementById('resetZoomBtn').disabled = true;
                            document.getElementById('dismissHintBtn').focus();
                        }""")
                        host_page.keyboard.press(key)
                        focus_result = host_page.evaluate("""() => {
                            const hint = document.getElementById('orientationHint');
                            const draw = document.getElementById('drawScreen');
                            const active = document.activeElement;
                            return {
                                hintHidden: getComputedStyle(hint).display === 'none',
                                activeTag: active ? active.tagName : null,
                                activeId: active ? active.id : null,
                                activeDisabled: Boolean(active && active.disabled),
                                insideDraw: Boolean(active && draw.contains(active) && active !== document.body),
                            };
                        }""")
                        assert focus_result["hintHidden"], (
                            f"#orientationHint stayed visible after pressing {key} at {vw}x{vh}"
                        )
                        assert focus_result["insideDraw"] and not focus_result["activeDisabled"], (
                            f"Focus lost after dismissing #orientationHint via {key} at {vw}x{vh}: {focus_result}"
                        )

                    print(
                        f"PASS drawScreen portrait {vw}x{vh}: zero overflow across {len(draw_validation_states)} "
                        f"states, focus transferred on Enter/Space"
                    )

                host_ctx.close()

                # 3. Verify #raceScreen HUD layout across portrait and landscape mobile viewports
                verify_race_hud(browser, base_url, screenshot_dir)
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
