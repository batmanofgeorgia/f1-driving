#!/usr/bin/env python3
"""Playwright benchmark and regression verification for foggy weather rendering."""

import argparse
import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent


def get_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for_server(port: int, timeout: float = 10.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError(f"Server did not start on port {port} within {timeout}s")


def main() -> int:
    parser = argparse.ArgumentParser(description="Benchmark foggy weather overlay in headless Chromium")
    parser.add_argument("--frames", type=int, default=120, help="Steady-state frames to measure")
    parser.add_argument("--screenshot", type=str, default="", help="Optional path to save foggy race screenshot")
    parser.add_argument("--max-overlay-ms", type=float, default=16.67, help="Maximum allowed avg overlay ms/frame")
    args = parser.parse_args()

    port = get_free_port()
    env = os.environ.copy()
    env["PORT"] = str(port)
    server = subprocess.Popen(
        ["node", "server.js"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    try:
        wait_for_server(port)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--no-sandbox"])
            context = browser.new_context(viewport={"width": 1280, "height": 720})
            page = context.new_page()

            # Instrument CanvasRenderingContext2D before app scripts run
            page.add_init_script(
                """
                (() => {
                  window.__fogBench = {
                    fogGradCalls: 0,
                    totalGradCalls: 0,
                    raceDrawImageCalls: 0,
                    raceDrawImageMs: 0,
                    active: false
                  };
                  const origGrad = CanvasRenderingContext2D.prototype.createRadialGradient;
                  CanvasRenderingContext2D.prototype.createRadialGradient = function(x0, y0, r0, x1, y1, r1) {
                    if (window.__fogBench.active) {
                      window.__fogBench.totalGradCalls++;
                      // Car rear rain/fog light has radius 11px; fog clouds/vignettes are > 50px
                      if (r1 > 50) window.__fogBench.fogGradCalls++;
                    }
                    return origGrad.apply(this, arguments);
                  };
                  const origDraw = CanvasRenderingContext2D.prototype.drawImage;
                  CanvasRenderingContext2D.prototype.drawImage = function(...a) {
                    if (window.__fogBench.active && this.canvas && this.canvas.id === 'raceCanvas') {
                      const t0 = performance.now();
                      const res = origDraw.apply(this, a);
                      window.__fogBench.raceDrawImageMs += performance.now() - t0;
                      window.__fogBench.raceDrawImageCalls++;
                      return res;
                    }
                    return origDraw.apply(this, a);
                  };
                })();
                """
            )

            page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
            page.fill("#playerNameInput", "FogBench")
            page.click("#joinBtn")
            page.wait_for_selector("#lobbyScreen.active", timeout=10000)

            # Switch to Settings tab, select foggy weather, then pick Monza preset track and start race
            page.click('.tab-btn[data-tab="settings"]')
            page.click('.weather-btn[data-weather="foggy"]')
            page.click("#openDrawBtn")
            page.wait_for_selector("#drawScreen.active", timeout=10000)
            page.click('.preset-track-btn[data-preset="monza"]')
            page.click("#saveTrackBtn")
            page.wait_for_selector("#lobbyScreen.active", timeout=10000)
            page.wait_for_selector("#startRaceBtn:not([disabled])", timeout=10000)
            page.click("#startRaceBtn")
            page.wait_for_selector("#raceScreen.active", timeout=10000)

            # Warm up (lets initial track bake and initial fog layer bake complete)
            page.wait_for_timeout(1200)

            if args.screenshot:
                page.screenshot(path=args.screenshot)

            # Measure steady-state foggy frames at 1280x720
            steady = page.evaluate(
                """(frameCount) => new Promise((resolve) => {
                  const b = window.__fogBench;
                  b.fogGradCalls = 0;
                  b.totalGradCalls = 0;
                  b.raceDrawImageCalls = 0;
                  b.raceDrawImageMs = 0;
                  b.active = true;
                  const frameDeltas = [];
                  let last = performance.now();
                  let count = 0;
                  function step(now) {
                    if (count > 0) frameDeltas.push(now - last);
                    last = now;
                    count++;
                    if (count <= frameCount) {
                      requestAnimationFrame(step);
                    } else {
                      b.active = false;
                      const avgDelta = frameDeltas.reduce((s, v) => s + v, 0) / frameDeltas.length;
                      resolve({
                        frames: frameCount,
                        fogGradCalls: b.fogGradCalls,
                        totalGradCalls: b.totalGradCalls,
                        avgRaceDrawImageMs: b.raceDrawImageMs / frameCount,
                        avgRaceDrawImageCallsPerFrame: b.raceDrawImageCalls / frameCount,
                        avgFrameDeltaMs: avgDelta
                      });
                    }
                  }
                  requestAnimationFrame(step);
                })""",
                args.frames,
            )

            # Resize to 800x600: expect one cache rebuild, then 0 fog gradient calls in steady state
            page.set_viewport_size({"width": 800, "height": 600})
            page.wait_for_timeout(300)
            post_resize = page.evaluate(
                """() => new Promise((resolve) => {
                  const b = window.__fogBench;
                  b.fogGradCalls = 0;
                  b.totalGradCalls = 0;
                  b.raceDrawImageCalls = 0;
                  b.raceDrawImageMs = 0;
                  b.active = true;
                  let count = 0;
                  function step() {
                    count++;
                    if (count <= 60) requestAnimationFrame(step);
                    else {
                      b.active = false;
                      resolve({
                        frames: 60,
                        fogGradCalls: b.fogGradCalls,
                        totalGradCalls: b.totalGradCalls,
                        avgRaceDrawImageMs: b.raceDrawImageMs / 60
                      });
                    }
                  }
                  requestAnimationFrame(step);
                })"""
            )

            browser.close()

        report = {
            "viewport": "1280x720",
            "steadyState": {
                "frames": steady["frames"],
                "fogRadialGradientCalls": steady["fogGradCalls"],
                "totalRadialGradientCalls": steady["totalGradCalls"],
                "avgRaceDrawImageMs": round(steady["avgRaceDrawImageMs"], 3),
                "avgRaceDrawImageCallsPerFrame": round(steady["avgRaceDrawImageCallsPerFrame"], 2),
                "avgFrameDeltaMs": round(steady["avgFrameDeltaMs"], 2),
            },
            "postResize800x600": {
                "frames": post_resize["frames"],
                "fogRadialGradientCalls": post_resize["fogGradCalls"],
                "totalRadialGradientCalls": post_resize["totalGradCalls"],
                "avgRaceDrawImageMs": round(post_resize["avgRaceDrawImageMs"], 3),
            },
        }
        print(json.dumps(report, indent=2))

        if steady["fogGradCalls"] != 0:
            print(f"FAIL: Expected 0 steady-state fog createRadialGradient calls, got {steady['fogGradCalls']}", file=sys.stderr)
            return 1
        if post_resize["fogGradCalls"] != 0:
            print(f"FAIL: Expected 0 post-resize fog createRadialGradient calls, got {post_resize['fogGradCalls']}", file=sys.stderr)
            return 1
        if steady["avgRaceDrawImageMs"] >= args.max_overlay_ms:
            print(
                f"FAIL: avgRaceDrawImageMs={steady['avgRaceDrawImageMs']:.2f}ms exceeded budget {args.max_overlay_ms}ms",
                file=sys.stderr,
            )
            return 1
        return 0
    finally:
        server.terminate()
        try:
            server.wait(timeout=3)
        except subprocess.TimeoutExpired:
            server.kill()


if __name__ == "__main__":
    sys.exit(main())
