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


def verify_draw_zoom_pan(browser, screenshot_dir: str | None = None):
    for vw, vh in [(375, 667), (1280, 800)]:
        port = pick_free_port()
        base_url = f"http://127.0.0.1:{port}/"
        proc = start_server(port)
        try:
            ctx = browser.new_context(viewport={"width": vw, "height": vh})
            page = ctx.new_page()
            page.goto(base_url, wait_until="networkidle")
            page.fill("#playerNameInput", "ZoomTester")
            page.click("#joinBtn")
            page.wait_for_selector("#lobbyScreen.active", timeout=5000)
            page.click("#openDrawBtn")
            page.wait_for_selector("#drawScreen.active", timeout=5000)
            page.click('.preset-track-btn[data-preset="monza"]')
            page.wait_for_timeout(100)

            # 1. Verify initial 1,0x state, >= 44px touch targets, non-overlapping HUD, hidden pan pad
            init = page.evaluate("""() => {
                const wrap = document.querySelector('.draw-canvas-wrap').getBoundingClientRect();
                const pill = document.getElementById('drawStatusPill').getBoundingClientRect();
                const group = document.querySelector('.draw-zoom-group').getBoundingClientRect();
                const zoomBtns = ['zoomOutBtn', 'resetZoomBtn', 'zoomInBtn'].map(id => {
                    const el = document.getElementById(id);
                    const r = el.getBoundingClientRect();
                    return { id, w: r.width, h: r.height, disabled: el.disabled, text: el.textContent.trim() };
                });
                const panPad = document.getElementById('drawPanPad');
                const canvas = document.getElementById('drawCanvas');
                return {
                    wrap, pill, group, zoomBtns,
                    panHidden: panPad.hidden,
                    panDisplay: getComputedStyle(panPad).display,
                    zoom: parseFloat(canvas.dataset.zoom || '1'),
                };
            }""")
            assert init["panHidden"] and init["panDisplay"] == "none", (
                f"Expected #drawPanPad hidden at 1,0x on {vw}x{vh}"
            )
            assert init["pill"]["right"] <= init["group"]["left"] + 0.5, (
                f"HUD pills overlap at 1,0x on {vw}x{vh}: pill.right={init['pill']['right']} > group.left={init['group']['left']}"
            )
            assert init["group"]["right"] <= init["wrap"]["right"] + 0.5, (
                f"Zoom group overflows canvas wrap on {vw}x{vh}"
            )
            for b in init["zoomBtns"]:
                assert b["w"] >= 43.5 and b["h"] >= 43.5, (
                    f"#{b['id']} target size {b['w']}x{b['h']} < 44px on {vw}x{vh}"
                )
            assert init["zoomBtns"][0]["disabled"] is True, "#zoomOutBtn should be disabled at 1,0x"
            assert init["zoomBtns"][1]["disabled"] is True, "#resetZoomBtn should be disabled at 1,0x"
            assert init["zoomBtns"][2]["disabled"] is False, "#zoomInBtn should be enabled at 1,0x"

            # 2. Single-pointer click zoom-in -> 1,5x, pan pad visible with >= 44px buttons, HUD non-overlapping
            page.click("#zoomInBtn")
            zoomed = page.evaluate("""() => {
                const wrap = document.querySelector('.draw-canvas-wrap').getBoundingClientRect();
                const hud = document.querySelector('.draw-canvas-hud').getBoundingClientRect();
                const pill = document.getElementById('drawStatusPill').getBoundingClientRect();
                const group = document.querySelector('.draw-zoom-group').getBoundingClientRect();
                const panPad = document.getElementById('drawPanPad');
                const panRect = panPad.getBoundingClientRect();
                const panBtns = ['panUpBtn', 'panLeftBtn', 'panRightBtn', 'panDownBtn'].map(id => {
                    const el = document.getElementById(id);
                    const r = el.getBoundingClientRect();
                    return { id, w: r.width, h: r.height, disabled: el.disabled };
                });
                const canvas = document.getElementById('drawCanvas');
                return {
                    wrap, hud, pill, group, panRect, panBtns,
                    panHidden: panPad.hidden,
                    resetText: document.getElementById('resetZoomBtn').textContent.trim(),
                    zoomOutDisabled: document.getElementById('zoomOutBtn').disabled,
                    resetDisabled: document.getElementById('resetZoomBtn').disabled,
                    zoom: parseFloat(canvas.dataset.zoom || '1'),
                };
            }""")
            assert abs(zoomed["zoom"] - 1.5) < 0.05, f"Expected zoom 1.5 after #zoomInBtn, got {zoomed['zoom']}"
            assert "1,5×" in zoomed["resetText"], f"Expected 1,5× label, got {zoomed['resetText']}"
            assert not zoomed["zoomOutDisabled"] and not zoomed["resetDisabled"]
            assert not zoomed["panHidden"], f"Expected #drawPanPad visible when zoomed on {vw}x{vh}"
            assert zoomed["pill"]["right"] <= zoomed["group"]["left"] + 0.5, (
                f"HUD pills overlap when zoomed on {vw}x{vh}: pill.right={zoomed['pill']['right']} > group.left={zoomed['group']['left']}"
            )
            assert zoomed["group"]["right"] <= zoomed["wrap"]["right"] + 0.5, (
                f"Zoom group overflows wrap when zoomed on {vw}x{vh}"
            )
            assert zoomed["panRect"]["top"] >= zoomed["hud"]["bottom"] - 0.5, (
                f"Pan pad overlaps top HUD on {vw}x{vh}: pan.top={zoomed['panRect']['top']} < hud.bottom={zoomed['hud']['bottom']}"
            )
            for b in zoomed["panBtns"]:
                assert b["w"] >= 43.5 and b["h"] >= 43.5 and not b["disabled"], (
                    f"#{b['id']} invalid target/state when zoomed on {vw}x{vh}: {b}"
                )

            # 3. Single-pointer pan button clicks shift panX and panY
            page.click("#panRightBtn")
            page.click("#panDownBtn")
            panned = page.evaluate("""() => {
                const c = document.getElementById('drawCanvas');
                return { panX: parseFloat(c.dataset.panX || '0'), panY: parseFloat(c.dataset.panY || '0') };
            }""")
            assert panned["panX"] < -1, f"Expected #panRightBtn to shift panX negative, got {panned['panX']}"
            assert panned["panY"] < -1, f"Expected #panDownBtn to shift panY negative, got {panned['panY']}"

            if screenshot_dir:
                page.screenshot(path=os.path.join(screenshot_dir, f"draw-zoom-{vw}x{vh}.png"))

            # 4. Single-pointer zoom-out and reset clicks
            page.click("#zoomOutBtn")
            after_out = page.evaluate("""() => ({
                zoom: parseFloat(document.getElementById('drawCanvas').dataset.zoom || '1'),
                panHidden: document.getElementById('drawPanPad').hidden,
            })""")
            assert abs(after_out["zoom"] - 1.0) < 0.05 and after_out["panHidden"], (
                f"Expected #zoomOutBtn to return to 1,0x and hide pan pad, got {after_out}"
            )

            # 5. Keyboard shortcuts (+, =, Arrow keys, -, _, 0) & focus restoration
            page.keyboard.press("+")
            page.keyboard.press("=")
            kb_zoom = page.evaluate("() => parseFloat(document.getElementById('drawCanvas').dataset.zoom || '1')")
            assert abs(kb_zoom - 2.0) < 0.05, f"Expected zoom 2.0 after '+' and '=', got {kb_zoom}"

            page.keyboard.press("ArrowLeft")
            page.keyboard.press("ArrowUp")
            kb_pan = page.evaluate("""() => {
                const c = document.getElementById('drawCanvas');
                return { panX: parseFloat(c.dataset.panX || '0'), panY: parseFloat(c.dataset.panY || '0') };
            }""")
            assert kb_pan["panX"] > 5 and kb_pan["panY"] > 5, (
                f"Expected ArrowLeft/ArrowUp to shift pan positive, got {kb_pan}"
            )

            # Focus a pan button and press '0' -> pan pad hides and focus moves to #zoomInBtn
            page.focus("#panUpBtn")
            page.keyboard.press("0")
            after_reset = page.evaluate("""() => ({
                zoom: parseFloat(document.getElementById('drawCanvas').dataset.zoom || '1'),
                panX: parseFloat(document.getElementById('drawCanvas').dataset.panX || '0'),
                panY: parseFloat(document.getElementById('drawCanvas').dataset.panY || '0'),
                panHidden: document.getElementById('drawPanPad').hidden,
                activeId: document.activeElement ? document.activeElement.id : '',
            })""")
            assert abs(after_reset["zoom"] - 1.0) < 0.05 and after_reset["panHidden"], (
                f"Expected '0' shortcut to reset zoom and hide pan pad, got {after_reset}"
            )
            assert after_reset["panX"] == 0 and after_reset["panY"] == 0, (
                f"Expected '0' shortcut to reset pan to 0, got {after_reset}"
            )
            assert after_reset["activeId"] == "zoomInBtn", (
                f"Expected focus to move to #zoomInBtn when pan pad hides, got #{after_reset['activeId']}"
            )

            # Test '-' and '_' zoom-out keyboard shortcuts + #resetZoomBtn click
            page.keyboard.press("+")
            page.keyboard.press("+")
            page.keyboard.press("-")
            mid_zoom = page.evaluate("() => parseFloat(document.getElementById('drawCanvas').dataset.zoom || '1')")
            assert abs(mid_zoom - 1.5) < 0.05, f"Expected zoom 1.5 after +, +, -, got {mid_zoom}"
            page.click("#resetZoomBtn")
            end_zoom = page.evaluate("() => parseFloat(document.getElementById('drawCanvas').dataset.zoom || '1')")
            assert abs(end_zoom - 1.0) < 0.05, f"Expected #resetZoomBtn click to reset to 1.0, got {end_zoom}"

            print(f"PASS drawScreen zoom/pan {vw}x{vh}: targets>=44px, clicks, keyboard & focus OK")
            ctx.close()
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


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

                # 3. Verify #drawScreen portrait reflow and #orientationHint keyboard focus restoration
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
                host_page.click("#openDrawBtn")
                host_page.wait_for_selector("#drawScreen.active", timeout=5000)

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

                    # Check all Czech validation states under both default (1,0×) and zoomed (2,0× · Reset) states
                    for zoom_label, zoom_disabled in [("1,0×", True), ("2,0× · Reset", False)]:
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
                                    return {
                                        pillScrollW: pill.scrollWidth,
                                        pillClientW: pill.clientWidth,
                                        textScrollW: label.scrollWidth,
                                        textClientW: label.clientWidth,
                                        zoomW: zRect.width,
                                        zoomH: zRect.height,
                                        overlap: pRect.right > zRect.left + 0.5,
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

                # 4. Verify #drawScreen single-pointer & keyboard zoom/pan controls at 375x667 and 1280x800
                verify_draw_zoom_pan(browser, screenshot_dir)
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
