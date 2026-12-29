/* Adapted from opensky-desktop/opensky, revision 9e1479525d61d6fc1b81cd9f379a148a3efa35464b1458b24f37e9fd789cdf1e.
MIT License

Copyright (c) 2026 Saad Kamal and Opensky contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
'use strict';

// Bind once in Electron. Never pass model input through a command shell.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const mac = process.platform === "darwin";
const win = process.platform === "win32";
const linux = process.platform === "linux";
const keys = {
  enter: [36, 13],
  tab: [48, 9],
  space: [49, 32],
  backspace: [51, 8],
  delete: [117, 46],
  left: [123, 37],
  right: [124, 39],
  down: [125, 40],
  up: [126, 38],
  home: [115, 36],
  end: [119, 35],
  pageup: [116, 33],
  pagedown: [121, 34],
  primary: [55, 17],
  ctrl: [59, 17],
  shift: [56, 16],
  alt: [58, 18],
  meta: [55, 91],
  f1: [122, 112],
  f2: [120, 113],
  f3: [99, 114],
  f5: [96, 116],
  f6: [97, 117],
  f7: [98, 118],
  f8: [100, 119],
  f9: [101, 120],
  f10: [109, 121],
  f11: [103, 122],
  f12: [111, 123],
  "-": [27, 189],
  "=": [24, 187],
  ",": [43, 188],
  ".": [47, 190],
  "/": [44, 191],
  "[": [33, 219],
  "]": [30, 221],
};
[
  0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32,
  9, 13, 7, 16, 6,
].forEach((code, i) => (keys[String.fromCharCode(97 + i)] = [code, 65 + i]));
[29, 18, 19, 20, 21, 23, 22, 26, 28, 25].forEach(
  (code, i) => (keys[i] = [code, 48 + i]),
);

const X11_KEYS = {
  enter: "Return", tab: "Tab", space: "space", backspace: "BackSpace", delete: "Delete",
  left: "Left", right: "Right", down: "Down", up: "Up", home: "Home", end: "End",
  pageup: "Page_Up", pagedown: "Page_Down", primary: "ctrl", ctrl: "ctrl",
  shift: "shift", alt: "alt", meta: "Super_L",
  f1: "F1", f2: "F2", f3: "F3", f5: "F5", f6: "F6", f7: "F7", f8: "F8", f9: "F9", f10: "F10", f11: "F11", f12: "F12",
  "-": "minus", "=": "equal", ",": "comma", ".": "period", "/": "slash", "[": "bracketleft", "]": "bracketright",
};
const DOTOOL_KEYS = {
  enter: "enter", tab: "tab", space: "space", backspace: "backspace", delete: "delete",
  left: "left", right: "right", down: "down", up: "up", home: "home", end: "end",
  pageup: "pageup", pagedown: "pagedown", primary: "ctrl", ctrl: "ctrl",
  shift: "shift", alt: "alt", meta: "super",
  f1: "f1", f2: "f2", f3: "f3", f5: "f5", f6: "f6", f7: "f7", f8: "f8", f9: "f9", f10: "f10", f11: "f11", f12: "f12",
  "-": "minus", "=": "equal", ",": "comma", ".": "dot", "/": "slash", "[": "leftbrace", "]": "rightbrace",
};

function findBinary(name) {
  const dirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* Keep scanning PATH. */ }
  }
  return null;
}

function quartz() {
  const ffi = require('koffi');
  const lib = ffi.load(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
  const point = ffi.struct("EterXPoint", { x: "double", y: "double" });
  const mouse = lib.func("CGEventCreateMouseEvent", "void *", [
    "void *",
    "int",
    point,
    "int",
  ]);
  const eventCreate = lib.func("void *CGEventCreate(void *)");
  const eventLocation = lib.func("CGEventGetLocation", point, ["void *"]);
  const wheel = lib.func(
    "void *CGEventCreateScrollWheelEvent(void *, int, uint32_t, ...)",
  );
  const keyboard = lib.func(
    "void *CGEventCreateKeyboardEvent(void *, uint16_t, bool)",
  );
  const unicode = lib.func(
    "void CGEventKeyboardSetUnicodeString(void *, unsigned long, const void *)",
  );
  const flags = lib.func("void CGEventSetFlags(void *, uint64_t)");
  const field = lib.func(
    "void CGEventSetIntegerValueField(void *, int, int64_t)",
  );
  const post = lib.func("void CGEventPost(int, void *)");
  const release = lib.func("void CFRelease(void *)");
  const events = lib.func("uint32_t CGEventSourceCounterForEventType(int, uint32_t)");
  const keyDown = lib.func("bool CGEventSourceKeyState(int, uint16_t)");
  const buttonDown = lib.func("bool CGEventSourceButtonState(int, uint32_t)");
  // Query the foreground app without reading its window text or contents.
  const objc = ffi.load("/usr/lib/libobjc.A.dylib");
  const getClass = objc.func("void *objc_getClass(const char *)");
  const selector = objc.func("void *sel_registerName(const char *)");
  const send = objc.func("void *objc_msgSend(void *, void *)");
  const pid = objc.func("int objc_msgSend(void *, void *)");
  const workspace = send(getClass("NSWorkspace"), selector("sharedWorkspace"));
  const frontmost = selector("frontmostApplication");
  const identifier = selector("processIdentifier");
  const emit = (e) => {
    if (!e) throw Error("macOS could not create an input event.");
    try { post(0, e); }
    finally { release(e); }
  };
  const emitKey = (code, mask = 0) => {
    for (const down of [true, false]) {
      const e = keyboard(null, code, down);
      if (!e) throw Error("macOS could not create a key event.");
      flags(e, mask);
      emit(e);
    }
  };
  return {
    backend: "quartz",
    supportsCoords: "logical",
    busy: () => [0, 1, 2].some(button => buttonDown(1, button))
      || [36, 54, 55, 56, 58, 59, 60, 61, 62].some(code => keyDown(1, code)),
    focusId() {
      const app = send(workspace, frontmost);
      return app ? pid(app, identifier) : 0;
    },
    cursor() {
      const e = eventCreate(null);
      if (!e) return null;
      try {
        const p = eventLocation(e);
        return { x: p.x, y: p.y };
      } finally { release(e); }
    },
    activity: () => [1, 3, 5, 10, 22].map(type => events(1, type)).join("."),
    hasTakeover: (prev, curr) => prev !== undefined && curr !== prev,
    drag: (p, phase) => emit(mouse(null, { down: 1, move: 6, up: 2 }[phase], p, 0)),
    move: (p) => emit(mouse(null, 5, p, 0)),
    click(p, button, count) {
      const right = button === "right";
      for (let i = 1; i <= count; i++)
        for (const type of right ? [3, 4] : [1, 2]) {
          const e = mouse(null, type, p, +right);
          if (!e) throw Error("macOS could not create a click.");
          field(e, 1, i);
          emit(e);
        }
    },
    scroll: (dy) => emit(wheel(null, 1, 1, "int", -dy)),
    key(code, down, mask) {
      const e = keyboard(null, code, down);
      if (!e) throw Error("macOS could not create a key event.");
      flags(e, mask);
      emit(e);
    },
    type(value) {
      // Send Return/Tab as hardware keycodes so native and Chromium fields respond reliably.
      const normalized = value.replace(/\r\n?/g, "\n");
      const parts = normalized.split(/([\n\t])/);
      for (const part of parts) {
        if (!part) continue;
        if (part === "\n") { emitKey(36, 0); continue; }
        if (part === "\t") { emitKey(48, 0); continue; }
        for (const chunk of part.match(/.{1,12}/gu) || []) {
          for (const down of [true, false]) {
            const e = keyboard(null, 0, down);
            if (!e) throw Error("macOS could not create a key event.");
            flags(e, 0);
            unicode(e, chunk.length, Buffer.from(chunk, "utf16le"));
            emit(e);
          }
        }
      }
    },
  };
}

function windows() {
  const ffi = require('koffi');
  const lib = ffi.load("user32.dll");
  const move = lib.func("int SetCursorPos(int, int)");
  const getCursor = lib.func("int GetCursorPos(void *)");
  const held = lib.func("int16_t GetAsyncKeyState(int)");
  const focusId = lib.func("uintptr_t GetForegroundWindow()");
  const lastInput = lib.func("int GetLastInputInfo(void *)");
  const send = lib.func("uint32_t SendInput(uint32_t, const void *, int)");
  const extended = new Set([33, 34, 35, 36, 37, 38, 39, 40, 45, 46, 91, 92, 111]);
  // x64 and arm64 INPUT have a 32-byte union aligned at byte 8.
  function dispatch(buffer, count = 1) {
    if (send(count, buffer, 40) !== count) {
      throw Error("Windows blocked input. Check the window's privileges and unlock your desktop.");
    }
  }
  function writeKey(buffer, offset, code, down, unicode = false) {
    buffer.writeUInt32LE(1, offset);
    buffer.writeUInt16LE(code, offset + (unicode ? 10 : 8));
    buffer.writeUInt32LE((unicode ? 4 : extended.has(code) ? 1 : 0) | (down ? 0 : 2), offset + 12);
  }
  function mouse(flags, data = 0) {
    const buffer = Buffer.alloc(40);
    buffer.writeInt32LE(data, 16);
    buffer.writeUInt32LE(flags, 20);
    dispatch(buffer, 1);
  }
  function key(code, down, unicode = false) {
    const buffer = Buffer.alloc(40);
    writeKey(buffer, 0, code, down, unicode);
    dispatch(buffer, 1);
  }
  return {
    backend: "win32",
    supportsCoords: "physical",
    focusId,
    cursor() {
      const point = Buffer.alloc(8);
      if (!getCursor(point)) return null;
      return { x: point.readInt32LE(0), y: point.readInt32LE(4) };
    },
    activity() {
      const input = Buffer.alloc(8);
      input.writeUInt32LE(input.length);
      if (!lastInput(input)) throw Error("Windows could not confirm desktop input state.");
      return input.readUInt32LE(4);
    },
    hasTakeover: (prev, curr) => prev !== undefined && curr !== prev,
    busy: () => [1, 2, 13, 16, 17, 18, 91, 92].some(k => held(k) < 0),
    move(p) {
      if (!move(p.x, p.y)) throw Error("Windows could not move the pointer.");
    },
    drag(p, phase) {
      if (phase === "move") this.move(p);
      else mouse(phase === "down" ? 2 : 4);
    },
    click(p, button, count) {
      const flag = button === "right" ? 8 : 2;
      const buffer = Buffer.alloc(40 * count * 2);
      for (let i = 0; i < count; i++) {
        buffer.writeUInt32LE(flag, i * 80 + 20);
        buffer.writeUInt32LE(flag * 2, i * 80 + 60);
      }
      dispatch(buffer, count * 2);
    },
    scroll: (dy) => mouse(2048, -dy * 120),
    key: (code, down) => key(code, down),
    type(value) {
      const normalized = value.replace(/\r\n?/g, "\n");
      if (!normalized.length) return;
      const buffer = Buffer.alloc(40 * normalized.length * 2);
      let count = 0;
      for (let i = 0; i < normalized.length; i++) {
        const ch = normalized.charCodeAt(i);
        const isEnter = ch === 10;
        const isTab = ch === 9;
        const code = isEnter ? 13 : isTab ? 9 : ch;
        const unicode = !isEnter && !isTab;
        writeKey(buffer, count * 40, code, true, unicode);
        count++;
        writeKey(buffer, count * 40, code, false, unicode);
        count++;
      }
      dispatch(buffer, count);
    },
  };
}

function linuxX11(xdotool, xprintidle) {
  const run = (args, stdin) => execFileSync(xdotool, args, {
    input: stdin, timeout: 15_000, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  const mapKey = (k) => Object.hasOwn(X11_KEYS, k) ? X11_KEYS[k] : k;
  return {
    backend: "xdotool",
    supportsCoords: "physical",
    busy: () => false,
    focusId() {
      try {
        const id = run(["getactivewindow"]);
        return id || null;
      } catch { return null; }
    },
    cursor() {
      try {
        const out = run(["getmouselocation", "--shell"]);
        const x = out.match(/^X=(-?\d+)/m);
        const y = out.match(/^Y=(-?\d+)/m);
        return x && y ? { x: Number(x[1]), y: Number(y[1]) } : null;
      } catch { return null; }
    },
    activity() {
      if (!xprintidle) return null;
      try {
        const idleMs = Number(execFileSync(xprintidle, [], { timeout: 2500, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim());
        return Number.isFinite(idleMs) ? { idleMs, at: Date.now() } : null;
      } catch { return null; }
    },
    hasTakeover(prev, curr) {
      if (!prev || !curr) return false;
      const expected = prev.idleMs + Math.max(0, curr.at - prev.at);
      return expected - curr.idleMs > 180;
    },
    move(p) {
      // --sync can block on a stationary pointer. The task verifies its
      // position after motion before sending a click.
      run(["mousemove", String(Math.round(p.x)), String(Math.round(p.y))]);
    },
    drag(p, phase) {
      if (phase === "move") this.move(p);
      else run([phase === "down" ? "mousedown" : "mouseup", "1"]);
    },
    click(p, button, count) {
      const btn = button === "right" ? "3" : "1";
      const args = count > 1 ? ["click", "--repeat", String(count), "--delay", "70", btn] : ["click", btn];
      run(args);
    },
    scroll(dy) {
      const btn = dy < 0 ? "4" : "5";
      run(["click", "--repeat", String(Math.abs(dy)), "--delay", "25", btn]);
    },
    pressChord(chord) {
      run(["key", "--clearmodifiers", chord.map(mapKey).join("+")]);
    },
    type(value) {
      const normalized = value.replace(/\r\n?/g, "\n");
      const parts = normalized.split(/([\n\t])/);
      for (const part of parts) {
        if (!part) continue;
        if (part === "\n") run(["key", "--clearmodifiers", "Return"]);
        else if (part === "\t") run(["key", "--clearmodifiers", "Tab"]);
        // Pass text over stdin (--file -) so it never appears in process argv or a shell.
        else run(["type", "--clearmodifiers", "--delay", "1", "--file", "-"], part);
      }
    },
  };
}

function linuxDotool(dotool) {
  const send = (script) => execFileSync(dotool, [], {
    input: script + "\n", timeout: 15_000, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  });
  const mapKey = (k) => Object.hasOwn(DOTOOL_KEYS, k) ? DOTOOL_KEYS[k] : k;
  const norm = (p) => {
    const x = Math.min(1, Math.max(0, Number(p.x) || 0));
    const y = Math.min(1, Math.max(0, Number(p.y) || 0));
    return `${x.toFixed(6)} ${y.toFixed(6)}`;
  };
  return {
    backend: "dotool",
    supportsCoords: "normalized",
    busy: () => false,
    focusId: () => null,
    cursor: () => null,
    activity: () => null,
    hasTakeover: () => false,
    move: (p) => send(`mouseto ${norm(p)}`),
    drag(p, phase) {
      if (phase === "move") send(`mouseto ${norm(p)}`);
      else send(phase === "down" ? "buttondown left" : "buttonup left");
    },
    click(p, button, count) {
      const btn = button === "right" ? "right" : "left";
      send(Array.from({ length: count }, () => `click ${btn}`).join("\n"));
    },
    scroll: (dy) => send(`wheel ${-dy}`),
    pressChord(chord) {
      send(`key ${chord.map(mapKey).join("+")}`);
    },
    type(value) {
      const normalized = value.replace(/\r\n?/g, "\n");
      const lines = [];
      for (const part of normalized.split(/([\n\t])/)) {
        if (!part) continue;
        if (part === "\n") lines.push("key enter");
        else if (part === "\t") lines.push("key tab");
        else lines.push(`type ${part}`);
      }
      if (lines.length) send(lines.join("\n"));
    },
  };
}

function linuxDriver() {
  const isWayland = process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY);
  const hasX11 = Boolean(process.env.DISPLAY);
  const xdotool = hasX11 ? findBinary("xdotool") : null;
  const xprintidle = hasX11 ? findBinary("xprintidle") : null;
  const dotool = findBinary("dotool");
  if (!isWayland && xdotool) return linuxX11(xdotool, xprintidle);
  if (dotool) {
    try { fs.accessSync("/dev/uinput", fs.constants.W_OK); }
    catch {
      if (xdotool) return linuxX11(xdotool, xprintidle);
      throw Error("dotool needs write access to /dev/uinput (add your user to the input group or install udev rules), or use X11/XWayland with xdotool.");
    }
    return linuxDotool(dotool);
  }
  if (xdotool) return linuxX11(xdotool, xprintidle);
  if (isWayland) {
    throw Error("On Linux Wayland, install dotool (with /dev/uinput access) or run under X11/XWayland with xdotool. Cua Driver remains available.");
  }
  throw Error("Install xdotool (X11) or dotool (Wayland/X11) to enable EterX built-in control on Linux.");
}

if (!mac && !win && !linux) throw Error("Native input requires Windows, macOS, or Linux.");
const driver = mac ? quartz() : win ? windows() : linuxDriver();
driver.press = (value) => {
  const aliases = { control: "ctrl", cmd: "primary", command: "primary", win: "meta",
    windows: "meta", option: "alt", return: "enter", arrowup: "up", arrowdown: "down",
    arrowleft: "left", arrowright: "right" };
  const chord = value.toLowerCase().split("+").map(k => k.trim()).map(k => Object.hasOwn(aliases, k) ? aliases[k] : k);
  const modifiers = {
    primary: 1 << 20,
    meta: 1 << 20,
    shift: 1 << 17,
    ctrl: 1 << 18,
    alt: 1 << 19,
  };
  if (
    chord.length > 5 || new Set(chord).size !== chord.length ||
    chord.some(
      (k, i) =>
        !Object.hasOwn(keys, k) ||
        (i < chord.length - 1 && !Object.hasOwn(modifiers, k)),
    ) ||
    new Set(chord.map(k => keys[k][mac ? 0 : 1])).size !== chord.length
  )
    throw Error("Unsupported shortcut");
  if (typeof driver.pressChord === "function") {
    driver.pressChord(chord);
    return;
  }
  let mask = 0;
  const held = [];
  try {
    for (const k of chord) {
      mask |= modifiers[k] || 0;
      driver.key(keys[k][mac ? 0 : 1], true, mask);
      held.unshift(k);
    }
  } finally {
    let releaseError;
    for (const k of held) {
      mask &= ~(modifiers[k] || 0);
      try { driver.key(keys[k][mac ? 0 : 1], false, mask); }
      catch (error) { releaseError ||= error; }
    }
    if (releaseError) throw releaseError;
  }
};
module.exports = driver;
