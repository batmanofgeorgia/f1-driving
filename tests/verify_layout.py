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
