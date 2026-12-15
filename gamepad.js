/* FB-GAMEPAD: controller -> synthetic keyboard/mouse bridge for the Frickbears 3 web port.
 *
 * Design goals:
 *  - reuse the exact event semantics of the existing touch layer (window.__fbGamepadBridge)
 *  - work both from the browser Gamepad API and from a native Android WebView host
 *    that forwards InputDevice events via window.__fbGamepad.fromNative(state)
 *  - keep the whole mapping in one editable object below
 */
(function () {
  "use strict";

  var bridge = window.__fbGamepadBridge;
  if (!bridge) { console.warn("[fb-gamepad] index.html bridge missing"); return; }

  var GP = window.__fbGamepad = {
    enabled: true,
    connected: false,
    mode: "browser",            // "browser" | "native"
    debug: /[?&]gpdebug=1/.test(location.search),
    config: {
      // 8BitDo pads in Nintendo/Switch Bluetooth mode swap A<->B and X<->Y
      // relative to the Xbox layout the web port expects. ?swap=1 flips them.
      swapABXY: /[?&]swap=1/.test(location.search),
      deadzone: 0.18,
      cursorSpeed: 900,         // px / second at full stick
      lookSpeed: 1400,          // fb_touch_dx/dy units / second at full stick
      clickHoldMs: 45,
      radialThreshold: 0.55,
      radialReset: 0.30,
      // Where LT + A drops the decoy (in canvas fractions). Tune after seeing the vent layout.
      ventPoint: [0.62, 0.52],
      // Virtual key names are the ones understood by index.html's KEYS table.
      normal: {
        up: "W", down: "S", left: "A", right: "D",
        a: "SPACE", b: "ESC", x: "Z", y: "X",
        lt: null, rt: "SHIFT", lb: null, rb: null,
        back: "BACK", start: "ENTER"
      },
      // Held left trigger: D-pad drives the camera tabs, face buttons become quick clicks.
      shift: {
        up: "Q", down: "E", left: "R", right: "SPACE",
        a: null, b: null, x: null, y: null,
        lt: null, rt: "SHIFT", lb: null, rb: null,
        back: "BACK", start: "ENTER"
      }
    }
  };

  var RADIAL_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8"];
  var held = {};                 // virtual key -> true while we hold it
  var lastRadial = -1;
  var mouseBtn = [false, false]; // [left, right] held state
  var cursor = null;
  var lastFrame = 0;
  var nativeState = null;
  var nativeStamp = 0;
  var debugEl = null;

  // ?gpperf=1 logs the WebGL renderer and real rAF fps to logcat every 2 s.
  var perfOn = /[?&]gpperf=1/.test(location.search), perfFrames = 0, perfLast = 0;
  if (perfOn) {
    try {
      var cv0 = document.getElementById("canvas");
      var gl = cv0 && (cv0.getContext("webgl2") || cv0.getContext("webgl"));
      var ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
      console.log("[fb-perf] renderer=" + (ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : (gl ? "unknown" : "no gl")) +
        " vendor=" + (ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : "?"));
    } catch (e) { console.log("[fb-perf] gl probe failed: " + e); }
  }

  function canvas() { return document.getElementById("canvas"); }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function dead(v, dz) { return Math.abs(v) < dz ? 0 : v; }

  function ensureCursor() {
    var cv = canvas();
    if (!cv) return false;
    if (!cursor) {
      var r = cv.getBoundingClientRect();
      cursor = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      bridge.setCursor(cursor.x, cursor.y);
    }
    return true;
  }

  function setKey(name, down) {
    if (!name) return;
    if (down && !held[name]) { held[name] = true; bridge.key(name, true); }
    else if (!down && held[name]) { delete held[name]; bridge.key(name, false); }
  }

  function setKeys(want) {
    Object.keys(held).forEach(function (n) { if (!want[n]) setKey(n, false); });
    Object.keys(want).forEach(function (n) { if (want[n]) setKey(n, true); });
  }

  function moveMouse(dx, dy) {
    if (!ensureCursor()) return;
    var cv = canvas(), r = cv.getBoundingClientRect();
    var nx = clamp(cursor.x + dx, r.left + 2, r.right - 2);
    var ny = clamp(cursor.y + dy, r.top + 2, r.bottom - 2);
    if (nx === cursor.x && ny === cursor.y) return;
    cursor.x = nx; cursor.y = ny;
    bridge.setCursor(nx, ny);
    bridge.mouseAt("mousemove", nx, ny, 0);
  }

  function setMouse(button, down) {
    if (!ensureCursor()) return;
    if (mouseBtn[button] === down) return;
    mouseBtn[button] = down;
    bridge.mouseAt(down ? "mousedown" : "mouseup", cursor.x, cursor.y, button === 0 ? 0 : 2);
  }

  function quickClick(button) {
    if (!ensureCursor()) return;
    var b = button === 0 ? 0 : 2;
    var t = GP.config.clickHoldMs;
    bridge.mouseAt("mousedown", cursor.x, cursor.y, b);
    setTimeout(function () { bridge.mouseAt("mouseup", cursor.x, cursor.y, b); }, t);
  }

  function tap(name) { if (name) bridge.tap(name); }

  function clickStartOverlay() {
    var s = document.getElementById("fbStart");
    if (s && s.click) { try { s.click(); } catch (e) {} }
  }

  function radial(lx, ly, shift) {
    var m = Math.sqrt(lx * lx + ly * ly), idx = -1;
    if (m > GP.config.radialThreshold) {
      // up = 0, then clockwise. Right stick does the fine aiming, so this is a quick picker.
      var a = Math.atan2(lx, -ly);
      if (a < 0) a += 2 * Math.PI;
      idx = Math.round(a / (Math.PI / 4)) % 8;
    } else if (m < GP.config.radialReset) {
      lastRadial = -1;
    }
    if (idx >= 0 && idx !== lastRadial) {
      lastRadial = idx;
      // In shift mode the stick picks tabs instead of camera numbers.
      tap(shift ? (idx % 2 ? "E" : "Q") : RADIAL_KEYS[idx]);
    }
  }

  function ventClick(shift, ly) {
    var active = !!(shift && ly > 0.55);
    if (active === ventClick._down) return;
    ventClick._down = active;
    if (!active) return;
    var cv = canvas();
    if (!cv) return;
    var r = cv.getBoundingClientRect();
    var x = r.left + r.width * GP.config.ventPoint[0], y = r.top + r.height * GP.config.ventPoint[1];
    cursor = { x: x, y: y };
    bridge.setCursor(x, y);
    bridge.mouseAt("mousemove", x, y, 0);
    quickClick(0);
  }
  ventClick._down = false;

  function apply(state, dt) {
    if (!GP.enabled || !ensureCursor()) return;
    var cfg = GP.config;
    var p = state.buttons || {};
    var shift = !!p.lt || state.lt > 0.35;
    var map = shift ? cfg.shift : cfg.normal;

    var dpad = {
      up: !!p.up, down: !!p.down, left: !!p.left, right: !!p.right
    };
    var want = {};
    ["up", "down", "left", "right", "a", "b", "x", "y", "rt", "back", "start"].forEach(function (k) {
      if (map[k] && (dpad[k] !== undefined ? dpad[k] : !!p[k])) want[map[k]] = true;
    });
    setKeys(want);

    setMouse(0, !!p.lb);
    setMouse(1, !!p.rb);

    var rx = dead(state.rx, cfg.deadzone), ry = dead(state.ry, cfg.deadzone);
    if (rx || ry) {
      moveMouse(rx * cfg.cursorSpeed * dt, ry * cfg.cursorSpeed * dt);
      // freeroam look: mod_fs / runner read and zero __fbTouch.dx/.dy each frame.
      // __fbTouch.on is kept true by setGamepadActive(true) on connection.
      bridge.look(rx * cfg.lookSpeed * dt, ry * cfg.lookSpeed * dt);
    }

    var lx = dead(state.lx, cfg.deadzone), ly = dead(state.ly, cfg.deadzone);
    radial(lx, ly, shift);
    ventClick(shift, ly);

    if (p.a && !apply._prevA) {
      clickStartOverlay();
      if (shift) { quickClick(0); }     // LT + A = quick click (marionette music, vents, ...)
    }
    if (p.b && !apply._prevB && shift) { quickClick(1); }
    apply._prevA = !!p.a; apply._prevB = !!p.b;

    if (GP.debug) drawDebug(state, shift);
  }
  apply._prevA = false; apply._prevB = false;

  function blank() {
    return { lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0,
      buttons: { a: false, b: false, x: false, y: false, lb: false, rb: false,
        lt: false, rt: false, back: false, start: false,
        up: false, down: false, left: false, right: false } };
  }

  function fromGamepad(gp) {
    var s = blank();
    if (!gp) return s;
    var ax = gp.axes || [], bt = gp.buttons || [];
    function bv(i) { return !!(bt[i] && (bt[i].pressed || bt[i].value > 0.5)); }
    s.lx = ax[0] || 0; s.ly = ax[1] || 0;
    s.rx = ax[2] || 0; s.ry = ax[3] || 0;
    s.lt = (bt[6] && bt[6].value) || 0; s.rt = (bt[7] && bt[7].value) || 0;
    var b = s.buttons;
    var a = bv(0), bb = bv(1), xx = bv(2), yy = bv(3);
    if (GP.config.swapABXY) { b.a = bb; b.b = a; b.x = yy; b.y = xx; }
    else { b.a = a; b.b = bb; b.x = xx; b.y = yy; }
    b.lb = bv(4); b.rb = bv(5); b.lt = bv(6); b.rt = bv(7);
    b.back = bv(8); b.start = bv(9);
    b.up = bv(12); b.down = bv(13); b.left = bv(14); b.right = bv(15);
    // Some Android pads expose the D-pad as a hat axis instead of buttons.
    if (!b.up && !b.down && !b.left && !b.right && typeof ax[9] === "number") {
      var h = ax[9];
      b.up = h < -0.5; b.right = h > 0.5 && h < 2;
      b.down = h > 2 && h < 4; b.left = h > 4;
    }
    return s;
  }

  function drawDebug(state, shift) {
    if (!debugEl) {
      debugEl = document.createElement("div");
      debugEl.style.cssText = "position:fixed;left:6px;top:6px;z-index:99999;pointer-events:none;" +
        "font:11px monospace;color:#0f0;background:#000a;padding:4px 6px;border:1px solid #0f0;white-space:pre";
      document.body.appendChild(debugEl);
    }
    var b = state.buttons;
    debugEl.textContent = "FB GAMEPAD [" + GP.mode + "] " + (GP.connected ? "ON" : "waiting") +
      (GP.config.swapABXY ? "  SWAP" : "") + (state.device ? "  " + state.device : "") +
      "\nSHIFT " + (shift ? "LT" : "--") + "  DP " + (b.up ? "^" : " ") + (b.down ? "v" : " ") +
      (b.left ? "<" : " ") + (b.right ? ">" : " ") +
      "\nLS " + state.lx.toFixed(2) + "," + state.ly.toFixed(2) +
      "  RS " + state.rx.toFixed(2) + "," + state.ry.toFixed(2) +
      "\nA " + (b.a ? "1" : "0") + " B " + (b.b ? "1" : "0") + " X " + (b.x ? "1" : "0") +
      " Y " + (b.y ? "1" : "0") + " LB " + (b.lb ? "1" : "0") + " RB " + (b.rb ? "1" : "0") +
      "\ncursor " + Math.round(cursor.x) + "," + Math.round(cursor.y);
  }

  // Public entry point used by the Android WebView host.
  GP.fromNative = function (state) {
    if (!state) return;
    GP.mode = "native";
    nativeStamp = Date.now();
    nativeState = state;
    if (GP.config.swapABXY && state.buttons) {
      var b = state.buttons, a = b.a, bb = b.b, xx = b.x, yy = b.y;
      b.a = bb; b.b = a; b.x = yy; b.y = xx;
    }
    if (!GP.connected) { GP.connected = true; bridge.setGamepadActive(true); }
    var now = performance.now();
    var dt = lastFrame ? Math.min((now - lastFrame) / 1000, 0.05) : 1 / 60;
    lastFrame = now;
    apply(state, dt);
  };

  GP.disconnectNative = function () {
    GP.mode = "browser"; nativeState = null;
    if (GP.connected) {
      GP.connected = false;
      setKeys({}); setMouse(0, false); setMouse(1, false);
      bridge.setGamepadActive(false);
    }
  };
  GP.setSwap = function (v) { GP.config.swapABXY = !!v; };

  function loop(now) {
    requestAnimationFrame(loop);
    if (perfOn) {
      perfFrames++;
      if (now - perfLast > 2000) {
        console.log("[fb-perf] raf_fps=" + (perfFrames * 1000 / (now - perfLast)).toFixed(1) +
          " dt=" + (lastFrame ? ((now - lastFrame) | 0) + "ms" : "?") + " mode=" + GP.mode);
        perfFrames = 0; perfLast = now;
      }
    }
    if (!GP.enabled) { lastFrame = now; return; }
    if (GP.mode === "native") {
      if (nativeStamp && Date.now() - nativeStamp > 1200) { nativeStamp = 0; GP.disconnectNative(); }
      lastFrame = now;
      return;
    }
    var dt = lastFrame ? Math.min((now - lastFrame) / 1000, 0.05) : 1 / 60;
    lastFrame = now;
    var pads = [];
    try { pads = navigator.getGamepads ? navigator.getGamepads() : []; } catch (e) {}
    var gp = null;
    for (var i = 0; i < pads.length; i++) {
      if (pads[i] && pads[i].connected) { gp = pads[i]; break; }
    }
    if (!gp) {
      if (GP.connected) {
        GP.connected = false;
        setKeys({}); setMouse(0, false); setMouse(1, false);
        bridge.setGamepadActive(false);
      }
      return;
    }
    if (!GP.connected) { GP.connected = true; bridge.setGamepadActive(true); }
    apply(fromGamepad(gp), dt);
  }

  requestAnimationFrame(loop);
})();
