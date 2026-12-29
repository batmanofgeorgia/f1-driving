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
VIEWPORTS = [(360, 640), (390, 844), (667, 375), (844, 390)]
RACE_HUD_VIEWPORTS = [(360, 640), (390, 844), (414, 896), (640, 360), (667, 375), (844, 390)]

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
                const group = document.querySelector('.draw-zoom-bar').getBoundingClientRect();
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
            assert init["pill"]["bottom"] <= init["group"]["top"] + 0.5, (
                f"Status pill overlaps zoom bar at 1,0x on {vw}x{vh}: pill.bottom={init['pill']['bottom']} > bar.top={init['group']['top']}"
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
                const group = document.querySelector('.draw-zoom-bar').getBoundingClientRect();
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
            assert zoomed["pill"]["bottom"] <= zoomed["group"]["top"] + 0.5, (
                f"Status pill overlaps zoom bar when zoomed on {vw}x{vh}: pill.bottom={zoomed['pill']['bottom']} > bar.top={zoomed['group']['top']}"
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

            const menuBtn = document.getElementById('raceMenuBtn');
            const menuPopover = document.getElementById('raceMenuPopover');
            if (menuBtn && menuPopover) {
                menuPopover.hidden = false;
                menuBtn.setAttribute('aria-expanded', 'true');
            }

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
                ['1. HostPlayer (ty)', 'K2', '#ef4444'],
                ['2. [BOT] Verstappen', 'K2', '#3b82f6'],
                ['3. [BOT] Hamilton', 'K1', '#22c55e'],
                ['4. [BOT] Leclerc', 'DOJEL', '#eab308'],
                ['5. [BOT] Norris', 'VYŘAZEN', '#a855f7'],
                ['6. [BOT] Piastri', 'VYBOUCHL', '#06b6d4'],
                ['7. [BOT] Russell', 'K1', '#f97316'],
                ['8. [BOT] Alonso', 'K1', '#ec4899'],
            ];
            for (const [name, status, color] of entries) {
                const li = document.createElement('li');
                li.className = 'lb-row';
                const dot = document.createElement('span');
                dot.className = 'lb-dot';
                dot.style.backgroundColor = color;
                const nameEl = document.createElement('span');
                nameEl.className = 'lb-name';
                nameEl.textContent = name;
                const statusEl = document.createElement('span');
                statusEl.className = 'lb-status';
                statusEl.textContent = status;
                li.append(dot, nameEl, statusEl);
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
    hud_buttons = ("raceMenuBtn", "soundToggleBtn", "autoGasBtn", "hapticsToggleBtn", "handLayoutBtn", "hudExitBtn")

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
                const lbEl = document.getElementById('leaderboard');
                const lbRect = lbEl.getBoundingClientRect();
                const lbRows = Array.from(lbEl.querySelectorAll('.lb-row')).map(row => {
                    const nameEl = row.querySelector('.lb-name');
                    const statusEl = row.querySelector('.lb-status');
                    const nR = nameEl ? nameEl.getBoundingClientRect() : null;
                    const sR = statusEl ? statusEl.getBoundingClientRect() : null;
                    return {
                        hasName: Boolean(nameEl),
                        hasStatus: Boolean(statusEl),
                        nameOverflowStyle: nameEl ? getComputedStyle(nameEl).textOverflow : '',
                        nameRight: nR ? nR.right : 0,
                        statusLeft: sR ? sR.left : 0,
                        statusRight: sR ? sR.right : 0,
                        statusScrollW: statusEl ? statusEl.scrollWidth : 0,
                        statusClientW: statusEl ? statusEl.clientWidth : 0,
                        statusText: statusEl ? statusEl.textContent : '',
                        lbLeft: lbRect.left,
                        lbRight: lbRect.right,
                    };
                });
                const hudItems = Array.from(hudBar.children).map(el => {
                    const r = el.getBoundingClientRect();
                    return { id: el.id || el.className, top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
                });
                return {
                    vw: window.innerWidth,
                    vh: window.innerHeight,
                    hudTopZ: parseInt(getComputedStyle(hudTop).zIndex, 10),
                    hudTopPointerEvents: getComputedStyle(hudTop).pointerEvents,
                    steeringZoneZ: parseInt(getComputedStyle(steeringZone).zIndex, 10),
                    lbRows,
                    hudSepCount: hudBar.querySelectorAll('.hud-sep').length,
                    hudBarScrollWidth: hudBar.scrollWidth,
                    hudBarClientWidth: hudBar.clientWidth,
                    hudItems,
                    rects: {
                        hudTop: rectOf(hudTop),
                        hudBar: rectOf(hudBar),
                        leaderboard: rectOf(document.getElementById('leaderboard')),
                        minimapCanvas: rectOf(document.getElementById('minimapCanvas')),
                        startLights: rectOf(document.getElementById('startLights')),
                        steeringZone: rectOf(steeringZone),
                        raceMenuBtn: rectOf(document.getElementById('raceMenuBtn')),
                        soundToggleBtn: rectOf(document.getElementById('soundToggleBtn')),
                        autoGasBtn: rectOf(document.getElementById('autoGasBtn')),
                        hapticsToggleBtn: rectOf(document.getElementById('hapticsToggleBtn')),
                        handLayoutBtn: rectOf(document.getElementById('handLayoutBtn')),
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
            assert metrics["hudSepCount"] == 0, (
                f".hud-bar must contain zero .hud-sep elements, found {metrics['hudSepCount']}"
            )

            rects = metrics["rects"]
            if vw <= 600 and vh > vw:
                assert rects["hudBar"]["height"] < 30.0, (
                    f"Portrait .hud-bar wrapped to height={rects['hudBar']['height']:.1f}px (>= 30px) "
                    f"at {vw}x{vh} [{state_name}]: items={metrics['hudItems']}"
                )
                assert len(metrics["hudItems"]) == 4, (
                    f"Expected 4 telemetry items in .hud-bar, got {len(metrics['hudItems'])}"
                )
                top_spread = max(it["top"] for it in metrics["hudItems"]) - min(it["top"] for it in metrics["hudItems"])
                assert top_spread <= 3.0, (
                    f"Portrait .hud-bar items are not on a single row (top spread={top_spread:.1f}px) "
                    f"at {vw}x{vh} [{state_name}]: {metrics['hudItems']}"
                )
                assert metrics["hudBarScrollWidth"] <= metrics["hudBarClientWidth"] + 1, (
                    f"Portrait .hud-bar overflowed horizontally ({metrics['hudBarScrollWidth']} > {metrics['hudBarClientWidth']}) "
                    f"at {vw}x{vh} [{state_name}]"
                )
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

            assert len(metrics["lbRows"]) == 8, f"Expected 8 leaderboard rows at {vw}x{vh}, got {len(metrics['lbRows'])}"
            for idx, row in enumerate(metrics["lbRows"]):
                assert row["hasName"] and row["hasStatus"], (
                    f"Leaderboard row {idx} missing .lb-name or .lb-status at {vw}x{vh}"
                )
                assert row["nameOverflowStyle"] == "ellipsis", (
                    f"Leaderboard row {idx} .lb-name text-overflow={row['nameOverflowStyle']!r} != 'ellipsis' at {vw}x{vh}"
                )
                assert row["statusScrollW"] <= row["statusClientW"] + 0.5, (
                    f"Leaderboard row {idx} .lb-status ({row['statusText']!r}) clipped at {vw}x{vh}: "
                    f"scrollW={row['statusScrollW']} > clientW={row['statusClientW']}"
                )
                assert row["statusRight"] <= row["lbRight"] + 0.5 and row["statusLeft"] >= row["lbLeft"] - 0.5, (
                    f"Leaderboard row {idx} .lb-status ({row['statusText']!r}) outside #leaderboard at {vw}x{vh}: "
                    f"[{row['statusLeft']:.1f}, {row['statusRight']:.1f}] vs [{row['lbLeft']:.1f}, {row['lbRight']:.1f}]"
                )
                assert row["nameRight"] <= row["statusLeft"] + 0.5, (
                    f"Leaderboard row {idx} .lb-name overlaps .lb-status at {vw}x{vh}: "
                    f"{row['nameRight']:.1f} > {row['statusLeft']:.1f}"
                )

            if screenshot_dir and state_name == "exit_confirm" and (vw, vh) in ((360, 640), (390, 844), (640, 360), (844, 390)):
                page.screenshot(path=os.path.join(screenshot_dir, f"race-hud-{vw}x{vh}.png"))

            print(
                f"PASS raceScreen HUD {vw}x{vh} [{state_name}]: "
                f"hudTop.bottom={rects['hudTop']['bottom']:.1f}, "
                f"startLights.top={rects['startLights']['top']:.1f}, "
                f"steeringZone.top={rects['steeringZone']['top']:.1f}"
            )

        if vw <= 600 and vh > vw:
            setup_race_hud(page, True, False)
            for pos_text in ("P8/8", "Sólo"):
                long_metrics = page.evaluate(
                    """(posText) => {
                        document.getElementById('hudPos').textContent = posText;
                        document.getElementById('hudLap').textContent = 'Kolo 10/10';
                        document.getElementById('hudLapTime').textContent = '1:59.9';
                        document.getElementById('hudSpeed').textContent = '200 km/h';
                        const hudBar = document.querySelector('.hud-bar');
                        const barRect = hudBar.getBoundingClientRect();
                        const mapRect = document.getElementById('minimapCanvas').getBoundingClientRect();
                        const items = Array.from(hudBar.children).map(el => {
                            const r = el.getBoundingClientRect();
                            return { id: el.id || el.className, top: r.top, bottom: r.bottom, right: r.right };
                        });
                        return {
                            sepCount: hudBar.querySelectorAll('.hud-sep').length,
                            bar: { left: barRect.left, top: barRect.top, right: barRect.right, bottom: barRect.bottom, width: barRect.width, height: barRect.height },
                            minimap: { left: mapRect.left, top: mapRect.top, right: mapRect.right, bottom: mapRect.bottom },
                            scrollWidth: hudBar.scrollWidth,
                            clientWidth: hudBar.clientWidth,
                            items,
                        };
                    }""",
                    pos_text,
                )
                assert long_metrics["sepCount"] == 0, f"Found .hud-sep elements: {long_metrics['sepCount']}"
                assert long_metrics["bar"]["height"] < 30.0, (
                    f"Portrait .hud-bar wrapped with long values ({pos_text}) at {vw}x{vh}: "
                    f"height={long_metrics['bar']['height']:.1f}px, items={long_metrics['items']}"
                )
                ox, oy = rect_overlap(long_metrics["bar"], long_metrics["minimap"])
                assert ox == 0.0 or oy == 0.0, (
                    f"Portrait .hud-bar overlaps #minimapCanvas with long values ({pos_text}) at {vw}x{vh}: "
                    f"{long_metrics['bar']} vs {long_metrics['minimap']}"
                )
                assert long_metrics["scrollWidth"] <= long_metrics["clientWidth"] + 1, (
                    f"Portrait .hud-bar overflowed with long values ({pos_text}) at {vw}x{vh}: "
                    f"{long_metrics['scrollWidth']} > {long_metrics['clientWidth']}"
                )
            print(f"PASS raceScreen HUD portrait long-values {vw}x{vh}: single-row, zero .hud-sep, no minimap overlap")

        ctx.close()


def verify_audio_unlock_pill(browser, base_url: str, screenshot_dir: str | None = None):
    cases = [
        (360, 640, True),
        (390, 844, True),
        (640, 360, False),
        (844, 390, False),
    ]
    for vw, vh, is_portrait in cases:
        ctx = browser.new_context(viewport={"width": vw, "height": vh})
        page = ctx.new_page()
        page.goto(base_url, wait_until="networkidle")

        setup_race_hud(page, False, False)
        # Close menu popover & reset classes so #raceScreen is in normal active race state
        baseline = page.evaluate("""() => {
            const race = document.getElementById('raceScreen');
            race.classList.remove('race-menu-open', 'spectator-mode', 'controls-swapped');
            document.body.dataset.hand = 'left';
            document.getElementById('raceMenuPopover').hidden = true;
            document.getElementById('raceMenuBtn').setAttribute('aria-expanded', 'false');
            document.getElementById('spectatorPill').hidden = true;
            const pill = document.getElementById('audioUnlockPill');
            pill.hidden = true;
            window.dispatchEvent(new Event('resize'));
            const sz = document.getElementById('steeringZone').getBoundingClientRect();
            return {
                steeringZoneTopVar: race.style.getPropertyValue('--steering-zone-top'),
                szTop: sz.top,
                szHeight: sz.height,
            };
        }""")

        for hand in ("left", "right"):
            metrics = page.evaluate("""(hand) => {
                const rectOf = (el) => {
                    const r = el.getBoundingClientRect();
                    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
                };
                const race = document.getElementById('raceScreen');
                document.body.dataset.hand = hand;
                race.classList.toggle('controls-swapped', hand === 'right');
                race.classList.remove('race-menu-open', 'spectator-mode');
                document.getElementById('raceMenuPopover').hidden = true;
                document.getElementById('spectatorPill').hidden = true;
                const pill = document.getElementById('audioUnlockPill');
                pill.hidden = false;
                window.dispatchEvent(new Event('resize'));
                const sz = rectOf(document.getElementById('steeringZone'));
                return {
                    vw: window.innerWidth,
                    vh: window.innerHeight,
                    inHudAlerts: Boolean(document.querySelector('.hud-alerts #audioUnlockPill')),
                    parentId: pill.parentElement ? pill.parentElement.id : '',
                    pillZ: parseInt(getComputedStyle(pill).zIndex, 10),
                    pillDisplay: getComputedStyle(pill).display,
                    steeringZoneTopVar: race.style.getPropertyValue('--steering-zone-top'),
                    szTop: sz.top,
                    szHeight: sz.height,
                    rects: {
                        pill: rectOf(pill),
                        gas: rectOf(document.getElementById('gasPedal')),
                        wheel: rectOf(document.getElementById('steeringWheel')),
                        menuBtn: rectOf(document.getElementById('raceMenuBtn')),
                        leaderboard: rectOf(document.getElementById('leaderboard')),
                        hudBar: rectOf(document.querySelector('.hud-bar')),
                    },
                };
            }""", hand)

            assert not metrics["inHudAlerts"], f"#audioUnlockPill must not be inside .hud-alerts at {vw}x{vh} ({hand})"
            assert metrics["parentId"] == "raceScreen", f"#audioUnlockPill must be a direct child of #raceScreen, got #{metrics['parentId']}"
            assert metrics["pillDisplay"] != "none", f"#audioUnlockPill should be visible at {vw}x{vh} ({hand})"
            assert metrics["pillZ"] >= 35, f"#audioUnlockPill z-index={metrics['pillZ']} < 35 at {vw}x{vh} ({hand})"

            assert metrics["steeringZoneTopVar"] == baseline["steeringZoneTopVar"], (
                f"--steering-zone-top changed when #audioUnlockPill became visible at {vw}x{vh} ({hand}): "
                f"{baseline['steeringZoneTopVar']!r} -> {metrics['steeringZoneTopVar']!r}"
            )
            assert abs(metrics["szTop"] - baseline["szTop"]) <= 0.5 and abs(metrics["szHeight"] - baseline["szHeight"]) <= 0.5, (
                f"#steeringZone geometry changed when #audioUnlockPill became visible at {vw}x{vh} ({hand}): "
                f"baseline=({baseline['szTop']:.1f}, {baseline['szHeight']:.1f}) vs ({metrics['szTop']:.1f}, {metrics['szHeight']:.1f})"
            )

            pill = metrics["rects"]["pill"]
            gas = metrics["rects"]["gas"]
            menu = metrics["rects"]["menuBtn"]
            assert pill["width"] >= 44.0 and pill["height"] >= 44.0, (
                f"#audioUnlockPill touch target too small ({pill['width']:.1f}x{pill['height']:.1f}) at {vw}x{vh} ({hand})"
            )
            assert pill["left"] >= 0 and pill["top"] >= 0 and pill["right"] <= metrics["vw"] and pill["bottom"] <= metrics["vh"], (
                f"#audioUnlockPill out of viewport at {vw}x{vh} ({hand}): {pill}"
            )
            assert pill["top"] >= metrics["vh"] * (2.0 / 3.0) - 0.5, (
                f"#audioUnlockPill not in bottom third at {vw}x{vh} ({hand}): top={pill['top']:.1f} < {metrics['vh'] * 2 / 3:.1f}"
            )

            for other_name in ("gas", "wheel", "menuBtn", "leaderboard", "hudBar"):
                ox, oy = rect_overlap(pill, metrics["rects"][other_name])
                assert ox == 0.0 or oy == 0.0, (
                    f"#audioUnlockPill overlaps #{other_name} ({ox:.1f}x{oy:.1f}px) at {vw}x{vh} ({hand}): "
                    f"{pill} vs {metrics['rects'][other_name]}"
                )

            if is_portrait:
                gap_to_gas = gas["top"] - pill["bottom"]
                assert 8.0 <= gap_to_gas <= 12.0, (
                    f"Portrait #audioUnlockPill gap above #gasPedal={gap_to_gas:.1f}px outside [8, 12] at {vw}x{vh} ({hand})"
                )
                if hand == "left":
                    assert abs(pill["right"] - gas["right"]) <= 1.5, (
                        f"Portrait left-hand #audioUnlockPill right ({pill['right']:.1f}) != #gasPedal right ({gas['right']:.1f}) at {vw}x{vh}"
                    )
                else:
                    assert abs(pill["left"] - gas["left"]) <= 1.5, (
                        f"Portrait right-hand #audioUnlockPill left ({pill['left']:.1f}) != #gasPedal left ({gas['left']:.1f}) at {vw}x{vh}"
                    )
            else:
                pill_cx = (pill["left"] + pill["right"]) / 2.0
                assert abs(pill_cx - metrics["vw"] / 2.0) <= 2.0, (
                    f"Landscape #audioUnlockPill not centered (cx={pill_cx:.1f} vs {metrics['vw'] / 2:.1f}) at {vw}x{vh} ({hand})"
                )
                assert pill["bottom"] <= menu["top"] + 0.5, (
                    f"Landscape #audioUnlockPill bottom ({pill['bottom']:.1f}) below #raceMenuBtn top ({menu['top']:.1f}) at {vw}x{vh} ({hand})"
                )

            if screenshot_dir:
                if (vw, vh) == (390, 844) and hand == "left":
                    page.screenshot(path=os.path.join(screenshot_dir, "audio-pill-portrait-390x844.png"))
                elif (vw, vh) == (390, 844) and hand == "right":
                    page.screenshot(path=os.path.join(screenshot_dir, "audio-pill-portrait-right-390x844.png"))
                elif (vw, vh) == (844, 390) and hand == "left":
                    page.screenshot(path=os.path.join(screenshot_dir, "audio-pill-landscape-844x390.png"))

            print(
                f"PASS audioUnlockPill {vw}x{vh} [{hand}]: top={pill['top']:.1f}/{metrics['vh']}, "
                f"size={pill['width']:.0f}x{pill['height']:.0f}, szHeight={metrics['szHeight']:.1f}"
            )

        # Menu open hides #audioUnlockPill
        menu_open_display = page.evaluate("""() => {
            const race = document.getElementById('raceScreen');
            race.classList.add('race-menu-open');
            document.getElementById('raceMenuPopover').hidden = false;
            return getComputedStyle(document.getElementById('audioUnlockPill')).display;
        }""")
        assert menu_open_display == "none", (
            f"#audioUnlockPill must be hidden when #raceScreen.race-menu-open is active at {vw}x{vh}, got {menu_open_display!r}"
        )

        # Spectator mode raises #audioUnlockPill cleanly above #spectatorPill
        spec = page.evaluate("""() => {
            const race = document.getElementById('raceScreen');
            race.classList.remove('race-menu-open');
            document.getElementById('raceMenuPopover').hidden = true;
            race.classList.add('spectator-mode');
            const specPill = document.getElementById('spectatorPill');
            specPill.hidden = false;
            const pill = document.getElementById('audioUnlockPill');
            pill.hidden = false;
            const p = pill.getBoundingClientRect();
            const s = specPill.getBoundingClientRect();
            return {
                display: getComputedStyle(pill).display,
                pill: { left: p.left, top: p.top, right: p.right, bottom: p.bottom, width: p.width, height: p.height },
                spec: { left: s.left, top: s.top, right: s.right, bottom: s.bottom, width: s.width, height: s.height },
            };
        }""")
        assert spec["display"] != "none", f"#audioUnlockPill should remain visible in spectator-mode at {vw}x{vh}"
        ox, oy = rect_overlap(spec["pill"], spec["spec"])
        assert ox == 0.0 or oy == 0.0, (
            f"#audioUnlockPill overlaps #spectatorPill in spectator-mode at {vw}x{vh}: {spec['pill']} vs {spec['spec']}"
        )
        assert spec["pill"]["bottom"] <= spec["spec"]["top"] + 0.5, (
            f"#audioUnlockPill should sit above #spectatorPill at {vw}x{vh}: "
            f"pill.bottom={spec['pill']['bottom']:.1f} > spec.top={spec['spec']['top']:.1f}"
        )
        if screenshot_dir and (vw, vh) == (390, 844):
            page.screenshot(path=os.path.join(screenshot_dir, "audio-pill-spectator-390x844.png"))
        print(f"PASS audioUnlockPill {vw}x{vh} [menu-open & spectator-mode]")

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
                        const hero = card.querySelector('.hero-img');
                        const nameInput = document.getElementById('playerNameInput');
                        const joinBtn = document.getElementById('joinBtn');
                        const cRect = card.getBoundingClientRect();
                        const tRect = title.getBoundingClientRect();
                        const hRect = hero.getBoundingClientRect();
                        const iRect = nameInput.getBoundingClientRect();
                        const bRect = joinBtn.getBoundingClientRect();
                        return {
                            scrollTop: screen.scrollTop,
                            cardTop: cRect.top,
                            cardBottom: cRect.bottom,
                            titleTop: tRect.top,
                            heroWidth: hRect.width,
                            heroHeight: hRect.height,
                            inputTop: iRect.top,
                            inputBottom: iRect.bottom,
                            inputHeight: iRect.height,
                            inputFontSize: parseFloat(getComputedStyle(nameInput).fontSize),
                            btnTop: bRect.top,
                            btnBottom: bRect.bottom,
                            btnHeight: bRect.height,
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
                    assert join_metrics["inputFontSize"] >= 16.0, (
                        f"#playerNameInput font-size={join_metrics['inputFontSize']} < 16px at {vw}x{vh}"
                    )
                    assert join_metrics["inputHeight"] >= 44.0, (
                        f"#playerNameInput height={join_metrics['inputHeight']} < 44px at {vw}x{vh}"
                    )
                    if vw == 390 and vh == 844:
                        join_btn_metrics = page.evaluate("""() => {
                            const rect = document.getElementById('joinBtn').getBoundingClientRect();
                            return { top: rect.top, bottom: rect.bottom, cy: (rect.top + rect.bottom) / 2, h: rect.height, w: rect.width, vh: window.innerHeight };
                        }""")
                        assert join_btn_metrics["cy"] >= 380, (
                            f"#joinBtn cy={join_btn_metrics['cy']} < 380 on 390x844 portrait"
                        )
                        assert join_btn_metrics["vh"] - join_btn_metrics["bottom"] <= 28, (
                            f"#joinBtn not anchored near bottom edge on 390x844 (bottom={join_btn_metrics['bottom']}, vh={join_btn_metrics['vh']})"
                        )
                        assert join_btn_metrics["h"] >= 44 and join_btn_metrics["w"] >= 44
                        if screenshot_dir:
                            page.screenshot(path=os.path.join(screenshot_dir, "join-390x844.png"))
                    if (vw, vh) in ((667, 375), (844, 390)):
                        assert join_metrics["inputTop"] >= 0 and join_metrics["inputBottom"] <= join_metrics["vh"], (
                            f"#playerNameInput not above the fold at {vw}x{vh}: "
                            f"top={join_metrics['inputTop']:.1f}, bottom={join_metrics['inputBottom']:.1f}, vh={join_metrics['vh']}"
                        )
                        assert join_metrics["btnTop"] >= 0 and join_metrics["btnBottom"] <= join_metrics["vh"], (
                            f"#joinBtn not above the fold at {vw}x{vh}: "
                            f"top={join_metrics['btnTop']:.1f}, bottom={join_metrics['btnBottom']:.1f}, vh={join_metrics['vh']}"
                        )
                        assert join_metrics["heroHeight"] <= 111.0, (
                            f".hero-img height={join_metrics['heroHeight']:.1f} > 110px cap at {vw}x{vh}"
                        )
                        if screenshot_dir:
                            page.screenshot(path=os.path.join(screenshot_dir, f"join-{vw}x{vh}.png"))
                        # Edge case: optional join banners/auth controls shown in landscape must scroll without clipping card top
                        overflow_metrics = page.evaluate("""() => {
                            const screen = document.getElementById('joinScreen');
                            const card = screen.querySelector('.card');
                            const title = card.querySelector('h1');
                            const pill = document.getElementById('lobbyStatusPill');
                            const err = document.getElementById('joinError');
                            const auth = document.getElementById('authStatusRow');
                            const googleBtn = document.getElementById('googleLoginBtn');
                            pill.hidden = false;
                            pill.textContent = 'Lobby otevřeno · 2/8 hráčů';
                            err.style.display = 'block';
                            err.textContent = 'Ukázková chybová zpráva';
                            auth.style.display = 'flex';
                            googleBtn.style.display = 'inline-flex';
                            screen.scrollTop = 0;
                            const cRect = card.getBoundingClientRect();
                            const tRect = title.getBoundingClientRect();
                            screen.scrollTop = screen.scrollHeight;
                            const btnBottomAtEnd = document.getElementById('joinBtn').getBoundingClientRect().bottom;
                            screen.scrollTop = 0;
                            return {
                                cardTop: cRect.top,
                                titleTop: tRect.top,
                                btnBottomAtEnd,
                                vh: window.innerHeight,
                            };
                        }""")
                        assert overflow_metrics["cardTop"] >= 0, (
                            f"#joinScreen cardTop={overflow_metrics['cardTop']} < 0 with optional banners at {vw}x{vh}"
                        )
                        assert overflow_metrics["titleTop"] >= 0, (
                            f"#joinScreen titleTop={overflow_metrics['titleTop']} < 0 with optional banners at {vw}x{vh}"
                        )
                        assert overflow_metrics["btnBottomAtEnd"] <= overflow_metrics["vh"] + 1, (
                            f"#joinBtn unreachable after scrolling with optional banners at {vw}x{vh}: "
                            f"{overflow_metrics['btnBottomAtEnd']} > {overflow_metrics['vh']}"
                        )
                    print(
                        f"PASS joinScreen {vw}x{vh}: cardTop={join_metrics['cardTop']:.1f}, "
                        f"titleTop={join_metrics['titleTop']:.1f}, "
                        f"input={join_metrics['inputFontSize']:.0f}px/{join_metrics['inputHeight']:.1f}px, "
                        f"joinBtnBottom={join_metrics['btnBottom']:.1f}/{join_metrics['vh']}"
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

                    # Check short #finishScreen (1 racer) anchors #backToLobbyBtn to bottom on 390x844 portrait
                    if (vw, vh) == (390, 844):
                        populate_finish_screen(page, 1)
                        short_fin = page.evaluate("""() => {
                            const btn = document.getElementById('backToLobbyBtn').getBoundingClientRect();
                            return { top: btn.top, bottom: btn.bottom, cy: (btn.top + btn.bottom) / 2, h: btn.height, w: btn.width, vh: window.innerHeight };
                        }""")
                        assert short_fin["cy"] >= 380, (
                            f"#backToLobbyBtn cy={short_fin['cy']} < 380 on 390x844 portrait"
                        )
                        assert short_fin["vh"] - short_fin["bottom"] <= 28, (
                            f"#backToLobbyBtn not anchored near bottom edge on 390x844 (bottom={short_fin['bottom']}, vh={short_fin['vh']})"
                        )
                        assert short_fin["h"] >= 44 and short_fin["w"] >= 44
                        if screenshot_dir:
                            page.screenshot(path=os.path.join(screenshot_dir, "finish-1-390x844.png"))
                        print(
                            f"PASS finishScreen(1) bottom-anchored 390x844: "
                            f"cy={short_fin['cy']:.1f}, bottom={short_fin['bottom']:.1f}"
                        )

                    # Check #favTrackName text input sizing (>= 16px font-size, >= 44px height)
                    fav_input_metrics = page.evaluate("""() => {
                        document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
                        const lobby = document.getElementById('lobbyScreen');
                        lobby.classList.add('active');
                        const tabTracks = document.getElementById('tabTracks');
                        const cloudSection = document.getElementById('cloudTracksSection');
                        tabTracks.hidden = false;
                        tabTracks.classList.add('active');
                        cloudSection.hidden = false;
                        cloudSection.style.display = 'flex';
                        const input = document.getElementById('favTrackName');
                        const r = input.getBoundingClientRect();
                        return {
                            fontSize: parseFloat(getComputedStyle(input).fontSize),
                            height: r.height,
                            width: r.width,
                        };
                    }""")
                    assert fav_input_metrics["fontSize"] >= 16.0, (
                        f"#favTrackName font-size={fav_input_metrics['fontSize']} < 16px at {vw}x{vh}"
                    )
                    assert fav_input_metrics["height"] >= 44.0, (
                        f"#favTrackName height={fav_input_metrics['height']} < 44px at {vw}x{vh}"
                    )
                    print(
                        f"PASS #favTrackName {vw}x{vh}: fontSize={fav_input_metrics['fontSize']:.0f}px, "
                        f"height={fav_input_metrics['height']:.1f}px"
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

                # 3. Verify 390x844 portrait thumb-reach & non-overlap across lobby, draw, and race screens
                p_page = host_page
                p_page.set_viewport_size({"width": 390, "height": 844})
                p_page.wait_for_timeout(150)
                p_page.wait_for_selector("#lobbyScreen.active", timeout=5000)
                p_page.wait_for_selector("#hostLobbyControls", state="visible", timeout=5000)

                # 3a. Lobby controls thumb reach & >= 44px touch targets
                lobby_controls = p_page.evaluate("""() => {
                    const ids = ['tabBtnRace', 'tabBtnSettings', 'tabBtnTracks', 'inviteBtn', 'qrBtn', 'openDrawBtn', 'startRaceBtn'];
                    return ids
                        .map(id => document.getElementById(id))
                        .filter(el => el && !el.hidden && getComputedStyle(el).display !== 'none')
                        .map(el => {
                            const r = el.getBoundingClientRect();
                            return { id: el.id, w: r.width, h: r.height, top: r.top, bottom: r.bottom, cy: (r.top + r.bottom) / 2 };
                        });
                }""")
                for ctrl in lobby_controls:
                    assert ctrl["cy"] >= 380, f"Lobby #{ctrl['id']} cy={ctrl['cy']:.1f} < 380 on 390x844"
                    assert ctrl["w"] >= 44 and ctrl["h"] >= 44, (
                        f"Lobby #{ctrl['id']} size {ctrl['w']:.1f}x{ctrl['h']:.1f} < 44x44"
                    )
                if screenshot_dir:
                    p_page.screenshot(path=os.path.join(screenshot_dir, "lobby-host-390x844.png"))
                print(
                    "PASS lobbyScreen thumb-reach 390x844: "
                    + ", ".join(f"{c['id']}={c['cy']:.0f}px" for c in lobby_controls)
                )

                # 3b. Verify #drawScreen bottom zoom/pan bar, presets toolbar, passive top status pill & interactions at 390x844
                draw_page = host_page
                draw_page.click("#openDrawBtn")
                draw_page.wait_for_selector("#drawScreen.active", timeout=5000)

                draw_layout = draw_page.evaluate("""() => {
                    const hud = document.querySelector('.draw-canvas-hud');
                    const statusPill = document.getElementById('drawStatusPill');
                    const statusText = document.getElementById('drawStatusText');
                    const wrapR = document.querySelector('.draw-canvas-wrap').getBoundingClientRect();
                    const pillR = statusPill.getBoundingClientRect();
                    const zoomBar = document.querySelector('.draw-zoom-bar');
                    const controls = document.querySelector('.draw-controls');
                    const presetRow = document.querySelector('.preset-row');
                    const presets = Array.from(document.querySelectorAll('.preset-track-btn')).map(b => {
                        const r = b.getBoundingClientRect();
                        return {
                            label: b.textContent.trim(),
                            left: r.left,
                            right: r.right,
                            top: r.top,
                            bottom: r.bottom,
                            w: r.width,
                            h: r.height,
                            cy: (r.top + r.bottom) / 2,
                        };
                    });
                    const drawControls = Array.from(document.querySelectorAll('.draw-controls .btn')).map(b => {
                        const r = b.getBoundingClientRect();
                        return { id: b.id, w: r.width, h: r.height, cy: (r.top + r.bottom) / 2 };
                    });
                    const ids = ['zoomOutBtn', 'resetZoomBtn', 'zoomInBtn', 'drawPanModeBtn', 'reverseTrackBtn'];
                    const buttons = {};
                    for (const id of ids) {
                        const el = document.getElementById(id);
                        const r = el.getBoundingClientRect();
                        buttons[id] = {
                            width: r.width,
                            height: r.height,
                            left: r.left,
                            right: r.right,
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
                        viewportW: window.innerWidth,
                        resetInHud: Boolean(hud && hud.querySelector('#resetZoomBtn')),
                        statusTruncated: statusText.scrollWidth > statusText.clientWidth + 1,
                        statusPillOverflow: statusPill.scrollWidth > statusPill.clientWidth + 1,
                        pillTopOffset: pillR.top - wrapR.top,
                        pillPointerEvents: getComputedStyle(statusPill).pointerEvents,
                        zoomBarBottom: zRect.bottom,
                        controlsTop: cRect.top,
                        presetRowOverflow: presetRow.scrollWidth > presetRow.clientWidth + 1,
                        buttons,
                        presets,
                        drawControls,
                    };
                }""")
                assert not draw_layout["resetInHud"], "#resetZoomBtn must be removed from .draw-canvas-hud"
                assert not draw_layout["statusTruncated"] and not draw_layout["statusPillOverflow"], (
                    f"#drawStatusPill should not truncate full status text: {draw_layout}"
                )
                assert 0 <= draw_layout["pillTopOffset"] <= 24, (
                    f".draw-status-pill not at top of .draw-canvas-wrap (offset={draw_layout['pillTopOffset']})"
                )
                assert draw_layout["pillPointerEvents"] == "none", (
                    f".draw-status-pill should be passive pointer-events:none, got {draw_layout['pillPointerEvents']}"
                )
                assert draw_layout["zoomBarBottom"] <= draw_layout["controlsTop"] + 1, (
                    f".draw-zoom-bar should sit above .draw-controls "
                    f"({draw_layout['zoomBarBottom']} > {draw_layout['controlsTop']})"
                )
                assert not draw_layout["presetRowOverflow"], (
                    ".preset-row should fit all four presets without horizontal overflow at 390x844"
                )
                assert len(draw_layout["presets"]) == 4, f"Expected 4 preset buttons, got {len(draw_layout['presets'])}"
                for btn_id, metrics in draw_layout["buttons"].items():
                    assert metrics["width"] >= 44 and metrics["height"] >= 44, (
                        f"#{btn_id} below 44x44 hit target: {metrics['width']:.1f}x{metrics['height']:.1f}"
                    )
                    assert metrics["cy"] > 380, (
                        f"#{btn_id} cy={metrics['cy']:.1f} is above 380px thumb threshold"
                    )
                for pr in draw_layout["presets"]:
                    assert pr["cy"] >= 380 and pr["w"] >= 44 and pr["h"] >= 44, f"Preset invalid: {pr}"
                    assert pr["left"] >= 0 and pr["right"] <= draw_layout["viewportW"] + 1, (
                        f"Preset {pr['label']!r} clips outside 390x844 viewport: {pr}"
                    )
                    assert abs(pr["top"] - draw_layout["presets"][0]["top"]) <= 2, (
                        f"Preset {pr['label']!r} wrapped onto a second row at 390x844: {draw_layout['presets']}"
                    )
                for dc in draw_layout["drawControls"]:
                    assert dc["cy"] >= 380 and dc["w"] >= 44 and dc["h"] >= 44, f"Draw control invalid: {dc}"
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

                # Verify portrait 360x640 preset row fits all four F1 presets without horizontal overflow
                draw_page.set_viewport_size({"width": 360, "height": 640})
                draw_page.wait_for_timeout(100)
                portrait_360 = draw_page.evaluate("""() => {
                    const presetRow = document.querySelector('.preset-row');
                    const presets = Array.from(document.querySelectorAll('.preset-track-btn')).map(b => {
                        const r = b.getBoundingClientRect();
                        return {
                            label: b.textContent.trim(),
                            left: r.left,
                            right: r.right,
                            top: r.top,
                            w: r.width,
                            h: r.height,
                        };
                    });
                    return {
                        viewportW: window.innerWidth,
                        presetRowOverflow: presetRow.scrollWidth > presetRow.clientWidth + 1,
                        presets,
                    };
                }""")
                assert not portrait_360["presetRowOverflow"], (
                    ".preset-row should fit all four presets without horizontal overflow at 360x640"
                )
                assert len(portrait_360["presets"]) == 4
                for pr in portrait_360["presets"]:
                    assert pr["w"] >= 44 and pr["h"] >= 44, f"Preset below 44x44 at 360x640: {pr}"
                    assert pr["left"] >= 0 and pr["right"] <= portrait_360["viewportW"] + 1, (
                        f"Preset {pr['label']!r} clips outside 360x640 viewport: {pr}"
                    )
                    assert abs(pr["top"] - portrait_360["presets"][0]["top"]) <= 2, (
                        f"Preset {pr['label']!r} wrapped onto a second row at 360x640: {portrait_360['presets']}"
                    )
                if screenshot_dir:
                    draw_page.screenshot(path=os.path.join(screenshot_dir, "draw-editor-360x640.png"))
                print("PASS drawScreen portrait 360x640: all 4 presets fit on one row without overflow")

                # Verify landscape zoom bar groups zoom controls on row 1 and mode/points/direction on row 2
                # across 844x390, 640x360 (with and without #drawError), and 568x320 in left- and right-handed layouts
                landscape_cases = [
                    (844, 390, "left", False),
                    (844, 390, "right", False),
                    (640, 360, "left", False),
                    (640, 360, "right", False),
                    (640, 360, "left", True),
                    (640, 360, "right", True),
                    (568, 320, "left", False),
                    (568, 320, "right", False),
                ]
                prev_hand = draw_page.evaluate("() => document.body.getAttribute('data-hand') || 'left'")
                try:
                    for vw, vh, hand, with_error in landscape_cases:
                        draw_page.set_viewport_size({"width": vw, "height": vh})
                        draw_page.evaluate(
                            """({ hand, withError }) => {
                                const btn = document.querySelector(`#tabSettings .hand-layout-btn[data-hand-layout="${hand}"]`);
                                if (btn) btn.click();
                                const err = document.getElementById('drawError');
                                if (err) {
                                    if (withError) {
                                        err.textContent = 'Nejprve nakresli platnou trať.';
                                        err.style.display = 'block';
                                    } else {
                                        err.textContent = '';
                                        err.style.display = 'none';
                                    }
                                }
                            }""",
                            {"hand": hand, "withError": with_error},
                        )
                        draw_page.wait_for_timeout(100)
                        case_label = f"{vw}x{vh} hand={hand}" + (" +drawError" if with_error else "")
                        lm = draw_page.evaluate("""() => {
                            const main = document.querySelector('.draw-main');
                            const rail = document.querySelector('.draw-side-rail');
                            const bar = document.querySelector('.draw-side-rail .draw-zoom-bar');
                            const mainRect = main.getBoundingClientRect();
                            const railRect = rail.getBoundingClientRect();
                            const barRect = bar.getBoundingClientRect();
                            const ids = [
                                'zoomOutBtn', 'resetZoomBtn', 'zoomInBtn',
                                'drawPanModeBtn', 'drawPointsModeBtn', 'reverseTrackBtn',
                            ];
                            const buttons = {};
                            for (const id of ids) {
                                const el = document.getElementById(id);
                                const r = el.getBoundingClientRect();
                                buttons[id] = {
                                    left: r.left,
                                    right: r.right,
                                    top: r.top,
                                    bottom: r.bottom,
                                    w: r.width,
                                    h: r.height,
                                    overflowX: el.scrollWidth > el.clientWidth + 1,
                                };
                            }
                            const bottomIds = ['cancelDrawBtn', 'saveTrackBtn'];
                            const bottomButtons = {};
                            for (const id of bottomIds) {
                                const el = document.getElementById(id);
                                const r = el.getBoundingClientRect();
                                bottomButtons[id] = {
                                    left: r.left,
                                    right: r.right,
                                    top: r.top,
                                    bottom: r.bottom,
                                    w: r.width,
                                    h: r.height,
                                };
                            }
                            return {
                                barOverflowX: bar.scrollWidth > bar.clientWidth + 1,
                                railOverflowX: rail.scrollWidth > rail.clientWidth + 1,
                                railOverflowY: rail.scrollHeight > rail.clientHeight + 1,
                                railScrollHeight: rail.scrollHeight,
                                railClientHeight: rail.clientHeight,
                                railLeft: railRect.left,
                                railRight: railRect.right,
                                railBottom: railRect.bottom,
                                mainLeft: mainRect.left,
                                mainRight: mainRect.right,
                                barRight: barRect.right,
                                viewportW: window.innerWidth,
                                viewportH: window.innerHeight,
                                buttons,
                                bottomButtons,
                            };
                        }""")
                        if hand == "right":
                            assert lm["railRight"] <= lm["mainLeft"] + 1, (
                                f"Expected .draw-side-rail on the left in right-handed mode at {case_label}"
                            )
                        else:
                            assert lm["mainRight"] <= lm["railLeft"] + 1, (
                                f"Expected .draw-side-rail on the right in left-handed mode at {case_label}"
                            )
                        assert not lm["barOverflowX"], f".draw-zoom-bar overflowed horizontally at {case_label}"
                        assert not lm["railOverflowX"], f".draw-side-rail overflowed horizontally at {case_label}"
                        assert not lm["railOverflowY"], (
                            f".draw-side-rail overflowed vertically at {case_label}: "
                            f"scrollHeight={lm['railScrollHeight']} > clientHeight={lm['railClientHeight']}"
                        )
                        assert lm["barRight"] <= lm["viewportW"] + 1
                        lb = lm["buttons"]
                        for btn_id, m in lb.items():
                            assert m["w"] >= 44 and m["h"] >= 44, (
                                f"Landscape #{btn_id} below 44x44 at {case_label}: {m['w']:.1f}x{m['h']:.1f}"
                            )
                            assert not m["overflowX"], (
                                f"Landscape #{btn_id} text overflowed horizontally at {case_label}: {m}"
                            )
                            assert m["left"] >= -1 and m["right"] <= lm["viewportW"] + 1, (
                                f"Landscape #{btn_id} clips outside viewport at {case_label}: {m}"
                            )
                        assert abs(lb["zoomOutBtn"]["top"] - lb["resetZoomBtn"]["top"]) <= 2, (
                            f"Expected #zoomOutBtn and #resetZoomBtn on row 1 at {case_label}: {lb}"
                        )
                        assert abs(lb["zoomOutBtn"]["top"] - lb["zoomInBtn"]["top"]) <= 2, (
                            f"Expected #zoomOutBtn, #resetZoomBtn, and #zoomInBtn on row 1 at {case_label}: {lb}"
                        )
                        assert lb["drawPanModeBtn"]["top"] >= lb["zoomOutBtn"]["bottom"] - 1, (
                            f"Expected #drawPanModeBtn on row 2 below zoom controls at {case_label}: {lb}"
                        )
                        assert abs(lb["drawPanModeBtn"]["top"] - lb["drawPointsModeBtn"]["top"]) <= 2, (
                            f"Expected #drawPanModeBtn and #drawPointsModeBtn to share row 2 at {case_label}: {lb}"
                        )
                        assert abs(lb["drawPanModeBtn"]["top"] - lb["reverseTrackBtn"]["top"]) <= 2, (
                            f"Expected #drawPanModeBtn and #reverseTrackBtn to share row 2 at {case_label}: {lb}"
                        )
                        for btn_id, m in lm["bottomButtons"].items():
                            assert m["w"] >= 44 and m["h"] >= 44, (
                                f"Landscape #{btn_id} below 44x44 at {case_label}: {m['w']:.1f}x{m['h']:.1f}"
                            )
                            assert m["bottom"] <= lm["railBottom"] + 1 and m["bottom"] <= lm["viewportH"] + 1, (
                                f"Landscape #{btn_id} clipped at bottom at {case_label}: "
                                f"bottom={m['bottom']:.1f}, railBottom={lm['railBottom']:.1f}, vh={lm['viewportH']}"
                            )
                        if screenshot_dir and hand == "left" and not with_error and vw == 844:
                            draw_page.screenshot(path=os.path.join(screenshot_dir, "draw-editor-844x390.png"))
                finally:
                    draw_page.evaluate(
                        """(prevHand) => {
                            const btn = document.querySelector(`#tabSettings .hand-layout-btn[data-hand-layout="${prevHand}"]`);
                            if (btn) btn.click();
                            const err = document.getElementById('drawError');
                            if (err) {
                                err.textContent = '';
                                err.style.display = 'none';
                            }
                        }""",
                        prev_hand,
                    )
                print(
                    "PASS drawScreen landscape (844x390, 640x360 +/- error, 568x320, left/right hand): "
                    "3-column toolbar, zero overflow, zero bottom-button clipping"
                )

                # Restore 390x844 for subsequent zoom stepping and pan tests
                draw_page.set_viewport_size({"width": 390, "height": 844})
                draw_page.wait_for_timeout(100)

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

                # Verify #drawScreen portrait reflow and #orientationHint keyboard focus restoration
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

                # Restore 390x844, load Monza preset, save track, and start race to inspect #raceScreen
                p_page.set_viewport_size({"width": 390, "height": 844})
                p_page.wait_for_timeout(150)
                p_page.click('.preset-track-btn[data-preset="monza"]')
                p_page.wait_for_selector("#saveTrackBtn:not([disabled])", timeout=5000)
                p_page.click("#saveTrackBtn")
                p_page.wait_for_selector("#lobbyScreen.active", timeout=5000)
                p_page.wait_for_selector("#startRaceBtn:not([disabled])", timeout=5000)
                p_page.click("#startRaceBtn")
                p_page.wait_for_selector("#raceScreen.active", timeout=5000)
                p_page.wait_for_timeout(300)

                # 3c. Race HUD non-overlap and closed Ovládání pill placement
                race_closed = p_page.evaluate("""() => {
                    const rect = id => {
                        const r = document.getElementById(id).getBoundingClientRect();
                        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height, cy: (r.top + r.bottom) / 2 };
                    };
                    const hudBar = document.querySelector('.hud-bar').getBoundingClientRect();
                    const lb = rect('leaderboard');
                    const wheel = rect('steeringWheel');
                    const gas = rect('gasPedal');
                    const menuBtn = rect('raceMenuBtn');
                    const popover = document.getElementById('raceMenuPopover');
                    const overlaps = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
                    return {
                        hudBar: { left: hudBar.left, right: hudBar.right, top: hudBar.top, bottom: hudBar.bottom, h: hudBar.height },
                        lb,
                        hudOverlapsLb: overlaps(hudBar, lb),
                        hudRightVsLbLeft: lb.left - hudBar.right,
                        menuBtn,
                        menuOverlapsWheel: overlaps(menuBtn, wheel),
                        menuOverlapsGas: overlaps(menuBtn, gas),
                        popoverHidden: popover.hidden,
                        hudBarHasButtons: document.querySelectorAll('.hud-bar button').length,
                    };
                }""")
                assert race_closed["hudBarHasButtons"] == 0, ".hud-bar must not contain action buttons"
                assert not race_closed["hudOverlapsLb"], (
                    f".hud-bar overlaps #leaderboard (hud={race_closed['hudBar']}, lb={race_closed['lb']})"
                )
                assert race_closed["hudRightVsLbLeft"] >= 0, (
                    f".hud-bar extends horizontally past #leaderboard left edge (gap={race_closed['hudRightVsLbLeft']})"
                )
                assert race_closed["menuBtn"]["cy"] >= 380, f"#raceMenuBtn cy={race_closed['menuBtn']['cy']:.1f} < 380"
                assert race_closed["menuBtn"]["w"] >= 44 and race_closed["menuBtn"]["h"] >= 44
                assert not race_closed["menuOverlapsWheel"], "#raceMenuBtn overlaps #steeringWheel"
                assert not race_closed["menuOverlapsGas"], "#raceMenuBtn overlaps #gasPedal"
                assert race_closed["popoverHidden"], "#raceMenuPopover should be hidden initially"
                if screenshot_dir:
                    p_page.screenshot(path=os.path.join(screenshot_dir, "race-closed-390x844.png"))
                print(
                    f"PASS raceScreen(closed) 390x844: hudGapToLb={race_closed['hudRightVsLbLeft']:.1f}px, "
                    f"menuCy={race_closed['menuBtn']['cy']:.0f}px"
                )

                # 3d. Open Ovládání popover, check 44px buttons, aria-pressed, two-tap exit, outside tap & Escape
                p_page.click("#raceMenuBtn")
                race_open = p_page.evaluate("""() => {
                    const ids = ['soundToggleBtn', 'autoGasBtn', 'hapticsToggleBtn', 'handLayoutBtn', 'hudExitBtn'];
                    const popR = document.getElementById('raceMenuPopover').getBoundingClientRect();
                    const wheelR = document.getElementById('steeringWheel').getBoundingClientRect();
                    const gasR = document.getElementById('gasPedal').getBoundingClientRect();
                    const overlaps = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
                    return {
                        expanded: document.getElementById('raceMenuBtn').getAttribute('aria-expanded'),
                        popoverHidden: document.getElementById('raceMenuPopover').hidden,
                        popOverlapsWheel: overlaps(popR, wheelR),
                        popOverlapsGas: overlaps(popR, gasR),
                        buttons: ids.map(id => {
                            const el = document.getElementById(id);
                            const r = el.getBoundingClientRect();
                            return { id, w: r.width, h: r.height, cy: (r.top + r.bottom) / 2, text: el.textContent.trim(), pressed: el.getAttribute('aria-pressed') };
                        }),
                    };
                }""")
                assert race_open["expanded"] == "true" and not race_open["popoverHidden"]
                assert not race_open["popOverlapsWheel"], "Open #raceMenuPopover overlaps #steeringWheel"
                assert not race_open["popOverlapsGas"], "Open #raceMenuPopover overlaps #gasPedal"
                for b in race_open["buttons"]:
                    assert b["w"] >= 44 and b["h"] >= 44, f"#{b['id']} size {b['w']}x{b['h']} < 44x44"
                    assert b["cy"] >= 380, f"#{b['id']} cy={b['cy']:.1f} < 380"
                if screenshot_dir:
                    p_page.screenshot(path=os.path.join(screenshot_dir, "race-open-390x844.png"))

                # Toggle sound & auto-gas aria-pressed, arm exit confirmation
                p_page.click("#soundToggleBtn")
                assert p_page.get_attribute("#soundToggleBtn", "aria-pressed") == "false"
                p_page.click("#autoGasBtn")
                assert p_page.get_attribute("#autoGasBtn", "aria-pressed") == "true"
                p_page.click("#hudExitBtn")
                assert p_page.text_content("#hudExitBtn").strip() == "Potvrdit?"

                # Outside tap closes popover and resets exit confirmation
                p_page.mouse.click(20, 200)
                assert p_page.evaluate("() => document.getElementById('raceMenuPopover').hidden") is True
                assert p_page.text_content("#hudExitBtn").strip() == "Lobby"

                # Re-open and close with Escape
                p_page.click("#raceMenuBtn")
                assert p_page.evaluate("() => document.getElementById('raceMenuPopover').hidden") is False
                p_page.keyboard.press("Escape")
                assert p_page.evaluate("() => document.getElementById('raceMenuPopover').hidden") is True
                print("PASS raceScreen(open/close/escape/aria/confirm) 390x844")

                # 3e. Landscape 844x390 race screen check
                p_page.set_viewport_size({"width": 844, "height": 390})
                p_page.wait_for_timeout(150)
                p_page.click("#raceMenuBtn")
                if screenshot_dir:
                    p_page.screenshot(path=os.path.join(screenshot_dir, "race-open-844x390.png"))
                p_page.keyboard.press("Escape")
                host_ctx.close()

                # 3. Verify #raceScreen HUD layout across portrait and landscape mobile viewports
                verify_race_hud(browser, base_url, screenshot_dir)

                # 3b. Verify #audioUnlockPill bottom thumb-zone layout, handedness, menu-open, and spectator-mode
                verify_audio_unlock_pill(browser, base_url, screenshot_dir)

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
