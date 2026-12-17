import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync, gzipSync } from "node:zlib";

import entries, {
  ALLOWED_MCP_TOOLS,
  assertNonDisruptiveHotkey,
  buildWindowTarget,
  callDriverTool,
  DEFAULT_IMAGE_DIMENSION,
  DEFAULT_SCREENSHOT_FORMAT,
  normalizeHotkeySignature,
  readImageDimensions,
  sanitizeBatchSteps,
} from "../entries.mjs";
import { CUA_VERSION, FAST_CURSOR_MOTION, invalidateMcpServer, isManagedOutdated, RELEASE_ASSETS, unpackRelease, untar, unzip } from "../runtime.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_BIN = path.join(ROOT, "test", "fake-cua-driver.mjs");

const entryByName = (name) => {
  const found = entries.find((item) => item.name === name);
  assert.ok(found, `Expected entry "${name}" to exist`);
  return found;
};

/** Minimal stdio MCP harness matching OhMyGame's host.mcp + host.save behavior. */
function createStdioMcpHost({ inProject = true } = {}) {
  const child = spawn(process.execPath, [FAKE_BIN, "mcp"], { stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const saved = [];
  let whichCalls = 0;
  let nextId = 0;

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) waiter.reject(new Error(msg.error.message));
    else waiter.resolve(msg.result);
  });

  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const ready = (async () => {
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  })();

  const host = {
    project: inProject ? "/tmp/fake-omg-project" : undefined,
    async save(filename, bytes) {
      const fullPath = `/tmp/fake-omg-project/.ohmygame/media/plugins/cua-driver/${filename}`;
      saved.push({ filename, bytes });
      return fullPath;
    },
    async which(program) {
      if (program === "cua-driver") {
        whichCalls++;
        return FAKE_BIN;
      }
      return null;
    },
    async run(program, args) {
      assert.equal(program, "cua-driver");
      return new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, [FAKE_BIN, ...args], { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
        proc.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
        proc.on("error", reject);
        proc.on("close", (exitCode) => resolve({ exitCode, stdout, stderr, output: stdout + stderr }));
      });
    },
    async mcp(server, method, params) {
      assert.equal(server.program, "cua-driver");
      assert.equal(server.args[0], "mcp");
      assert.equal(server.env?.CUA_DRIVER_RS_TELEMETRY_ENABLED, "0");
      assert.equal(server.env?.CUA_LOG, "error");
      await ready;
      return rpc(method, params);
    },
  };

  return {
    host,
    saved,
    get whichCalls() {
      return whichCalls;
    },
    close() {
      rl.close();
      child.kill();
    },
  };
}

test("manifest, skill, panel, and agent vs panel-only entry split conform to OhMyGame contract", () => {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, "omg-plugin.json"), "utf8"));
  assert.equal(manifest.name, "cua-driver");
  assert.match(manifest.name, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
  assert.ok(existsSync(path.join(ROOT, manifest.entries)));
  assert.ok(existsSync(path.join(ROOT, manifest.icon)));
  assert.ok(existsSync(path.join(ROOT, manifest.pages[0].file)));
  assert.ok(existsSync(path.join(ROOT, manifest.skills, "cua-background-agent", "SKILL.md")));

  const agentEntries = entries.filter((e) => e.agents !== false).map((e) => e.name);
  const uiOnlyEntries = entries.filter((e) => e.agents === false).map((e) => e.name);

  assert.deepEqual(agentEntries, [
    "status",
    "prepare",
    "windows",
    "observe",
    "zoom",
    "click",
    "drag",
    "scroll",
    "type",
    "set_value",
    "key",
    "hotkey",
    "batch",
    "verify",
    "session",
  ]);
  assert.deepEqual(uiOnlyEntries, ["cursor_visible"]);

  // Agent-visible `session` must stay minimal (no cursor decoration params).
  assert.deepEqual(Object.keys(entryByName("session").input.properties).sort(), ["action", "session"]);

  for (const forbidden of [
    "get_desktop_state",
    "bring_to_front",
    "launch_app",
    "set_window_frame",
    "invoke_menu",
    "clipboard_read",
    "clipboard_write",
    "run_script",
    "move_cursor",
    "parse_visual_regions",
  ]) {
    assert.ok(!ALLOWED_MCP_TOOLS.includes(forbidden), `Forbidden tool ${forbidden} must not be allowed`);
  }
});

test("non-intrusive guardrails block foreground, desktop takeover, disallowed tools, and disruptive hotkeys", async () => {
  const dummyHost = { mcp: async () => ({}) };

  await assert.rejects(() => callDriverTool(dummyHost, "get_desktop_state", {}), /blocked/);
  await assert.rejects(() => callDriverTool(dummyHost, "clipboard_write", { text: "oops" }), /blocked/);
  await assert.rejects(() => callDriverTool(dummyHost, "bring_to_front", { pid: 1 }), /blocked/);
  await assert.rejects(
    () => callDriverTool(dummyHost, "click", { target: { kind: "window", pid: 1, window_id: 2 }, delivery_mode: "foreground" }),
    /foreground delivery is disabled/,
  );
  await assert.rejects(
    () => callDriverTool(dummyHost, "click", { target: { kind: "desktop", display_id: "primary" }, delivery_mode: "background" }),
    /desktop-wide takeover is disabled/,
  );
  await assert.rejects(
    () => callDriverTool(dummyHost, "run_steps", { steps: [], foreground_fallback: true }),
    /foreground_fallback is disabled/,
  );

  assert.deepEqual(buildWindowTarget({ pid: 10, window_id: 20 }), { kind: "window", pid: 10, window_id: 20 });
  assert.throws(() => buildWindowTarget({ pid: 0, window_id: 20 }), /positive integer/);

  assert.equal(normalizeHotkeySignature(["Command", "Shift", "Tab"]), "cmd+shift+tab");
  assert.throws(() => assertNonDisruptiveHotkey(["command", "tab"]), /blocked/);
  assert.throws(() => assertNonDisruptiveHotkey(["alt", "f4"]), /blocked/);
  assert.throws(() => assertNonDisruptiveHotkey(["cmd", "l"]), /blocked/);
  assert.throws(() => assertNonDisruptiveHotkey(["cmd", "3"]), /blocked/);
  assert.throws(() => assertNonDisruptiveHotkey(["command", "space"]), /blocked/);
  assert.doesNotThrow(() => assertNonDisruptiveHotkey(["cmd", "a"]));
  assert.doesNotThrow(() => assertNonDisruptiveHotkey(["ctrl", "z"]));

  assert.throws(() => sanitizeBatchSteps([{ tool: "launch_app", args: {} }]), /not allowed/);
  assert.throws(
    () => sanitizeBatchSteps([{ tool: "click", args: { x: 10, y: 10, delivery_mode: "foreground" } }]),
    /foreground delivery/,
  );
  assert.throws(
    () => sanitizeBatchSteps([{ tool: "click", args: { target: { kind: "desktop", display_id: "primary" } } }]),
    /desktop-wide takeover/,
  );
  assert.throws(
    () => sanitizeBatchSteps([{ tool: "hotkey", args: { keys: ["command", "q"] } }]),
    /blocked/,
  );
  assert.throws(
    () => sanitizeBatchSteps([{ tool: "press_key", args: { key: "tab", modifiers: ["command"] } }]),
    /blocked/,
  );
  assert.throws(
    () => sanitizeBatchSteps([{ tool: "move_cursor", args: { x: 10, y: 10, scope: "desktop" } }]),
    /desktop-wide takeover/,
  );
  const sanitized = sanitizeBatchSteps([
    { tool: "move_cursor", args: { x: 100, y: 200 } },
    { tool: "click", args: { x: 100, y: 200 } },
    { tool: "click", args: { x: 100, y: 200, post_action_wait: "default" } },
  ]);
  assert.equal(sanitized[0].args.scope, "window");
  assert.equal(sanitized[0].args.delivery_mode, "background");
  assert.equal("post_action_wait" in sanitized[0].args, false);
  assert.equal(sanitized[1].args.post_action_wait, "none");
  assert.equal(sanitized[2].args.post_action_wait, "default");

  // PNG and JPEG dimension extraction
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  assert.deepEqual(readImageDimensions(png1x1), { width: 1, height: 1 });
  const jpeg1280x720 = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
  assert.deepEqual(readImageDimensions(jpeg1280x720), { width: 1280, height: 720 });
});

test("status handles missing binary and untrusted omg plugin check mode gracefully", async () => {
  const statusEntry = entryByName("status");

  const missing = await statusEntry.run({}, { which: async () => null });
  assert.equal(missing.data.found, false);
  assert.equal(missing.data.canAutoPrepare, true);
  assert.equal(missing.data.targetVersion, CUA_VERSION);
  assert.equal(missing.data.mode, "background-only");

  const untrusted = await statusEntry.run(
    {},
    {
      which: async () => FAKE_BIN,
      run: async () => {
        throw new Error("host.run is disabled during omg plugin check for an uninstalled folder; link with omg plugin dev first.");
      },
    },
  );
  assert.equal(untrusted.data.found, true);
  assert.equal(untrusted.data.checkOnly, true);
});

/** Helper to build a minimal valid ustar .tar buffer for testing untar/unpackRelease. */
function makeTar(items) {
  const blocks = [];
  for (const { name, content, mode = 0o755 } of items) {
    const body = Buffer.from(content);
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, "utf8");
    header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, 8, "utf8");
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
    header.write("0", 156, 1, "utf8");
    header.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
    blocks.push(header, body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

/** Helper to build a minimal valid DEFLATE .zip buffer for testing unzip/unpackRelease. */
function makeZip(items) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, content } of items) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.from(content);
    const comp = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("pure-Node untar, unzip, SHA-256 verification, and auto-prepare work cleanly", async () => {
  // 1. Verify tar.gz unpack (macOS CuaDriver.app filtering + SHA-256 check)
  const tgz = gzipSync(
    makeTar([
      { name: "pkg/CuaDriver.app/Contents/MacOS/cua-driver", content: "#!/bin/sh\necho ok\n", mode: 0o755 },
      { name: "pkg/cua-driver", content: "duplicate-bare-binary", mode: 0o755 },
    ]),
  );
  const tgzSha = createHash("sha256").update(tgz).digest("hex");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cua-unpack-test-"));
  try {
    assert.equal(untar(makeTar([{ name: "a.txt", content: "hi" }])).length, 1);

    // Mismatched checksum must reject
    await assert.rejects(
      () => unpackRelease(tgz, { file: "test.tar.gz", sha256: "0".repeat(64), format: "tgz" }, path.join(tmpDir, "bad")),
      /checksum mismatch/,
    );

    const macDest = path.join(tmpDir, "mac");
    await unpackRelease(
      tgz,
      { file: "test.tar.gz", sha256: tgzSha, format: "tgz", stripPrefix: "pkg/", keepPrefix: "CuaDriver.app/" },
      macDest,
    );
    assert.ok(existsSync(path.join(macDest, "CuaDriver.app/Contents/MacOS/cua-driver")));
    assert.ok(!existsSync(path.join(macDest, "cua-driver")), "duplicate bare binary should be skipped on macOS");
    assert.equal(readFileSync(path.join(macDest, "cua-version.txt"), "utf8").trim(), CUA_VERSION);

    // Verify Option B pinned-version outdated detection (managed vs system installs)
    const managedData = path.join(tmpDir, "managed-data");
    const managedRuntime = path.join(managedData, "runtime");
    const managedExe = path.join(managedRuntime, "cua-driver");
    await mkdir(managedRuntime, { recursive: true });
    await writeFile(path.join(managedRuntime, "cua-version.txt"), "0.75.0\n");
    assert.equal(await isManagedOutdated({ data: managedData }, managedExe), true);
    assert.equal(await isManagedOutdated({ data: managedData }, "/usr/local/bin/cua-driver"), false);

    // Status surfaces updateAvailable=true for outdated managed runtime
    const outdatedStatus = await entryByName("status").run(
      {},
      {
        data: managedData,
        which: async () => managedExe,
        run: async () => ({ exitCode: 0, stdout: "cua-driver 0.75.0\n", stderr: "", output: "cua-driver 0.75.0\n" }),
      },
    );
    assert.equal(outdatedStatus.data.updateAvailable, true);
    assert.equal(outdatedStatus.data.targetVersion, CUA_VERSION);

    // Once synced to CUA_VERSION, isManagedOutdated is false and prepare skips download
    await writeFile(path.join(managedRuntime, "cua-version.txt"), `${CUA_VERSION}\n`);
    assert.equal(await isManagedOutdated({ data: managedData }, managedExe), false);
    const noopPrepare = await entryByName("prepare").run({}, { data: managedData, which: async () => managedExe });
    assert.equal(noopPrepare.data.downloaded, false);
    assert.equal(noopPrepare.data.upgraded, false);

    // 2. Verify zip unpack (Windows DEFLATE)
    const zip = makeZip([{ name: "cua-driver.exe", content: "MZ-fake-pe" }]);
    const zipSha = createHash("sha256").update(zip).digest("hex");
    assert.equal(unzip(zip)[0].name, "cua-driver.exe");
    const winDest = path.join(tmpDir, "win");
    await unpackRelease(zip, { file: "test.zip", sha256: zipSha, format: "zip" }, winDest);
    assert.equal(readFileSync(path.join(winDest, "cua-driver.exe"), "utf8"), "MZ-fake-pe");

    // 3. Verify all 6 platform assets have valid 64-hex SHA-256 pins
    for (const [key, asset] of Object.entries(RELEASE_ASSETS)) {
      assert.match(asset.sha256, /^[0-9a-f]{64}$/, `Invalid sha256 for ${key}`);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("end-to-end autonomous background loop over stdio MCP", async () => {
  invalidateMcpServer();
  const harness = createStdioMcpHost({ inProject: true });
  try {
    const { host, saved } = harness;

    const st = await entryByName("status").run({}, host);
    assert.equal(st.data.found, true);
    assert.equal(st.data.mode, "background-only");
    const whichBeforeMcp = harness.whichCalls;

    const wins = await entryByName("windows").run({ on_screen_only: true }, host);
    assert.equal(wins.data.windows.length, 2);
    const { pid, window_id } = wins.data.windows[0];

    const started = await entryByName("session").run({ action: "start", session: "bg-run" }, host);
    assert.equal(started.data.session, "bg-run");
    assert.equal(started.data.motion.glide_duration_ms, FAST_CURSOR_MOTION.glide_duration_ms);
    assert.equal(started.data.motion.dwell_after_click_ms, 0);

    const vis = await entryByName("cursor_visible").run({ session: "bg-run", enabled: false }, host);
    assert.equal(vis.data.enabled, false);

    // observe & zoom save via host.save and return project-relative screenshotFile (no base64 bloat)
    const obs = await entryByName("observe").run({ pid, window_id, session: "bg-run", query: "Start" }, host);
    assert.equal(obs.data.snapshot_id, "s0000002a");
    assert.equal(obs.data.max_image_dimension, DEFAULT_IMAGE_DIMENSION);
    assert.equal(obs.data.screenshot_format, DEFAULT_SCREENSHOT_FORMAT);
    assert.equal(obs.data.screenshotWidth, 1280);
    assert.equal(obs.data.screenshotHeight, 720);
    assert.match(obs.text, /Coordinate space: 1280x720 px/);
    assert.match(obs.data.screenshotFile, /^\.ohmygame\/media\/plugins\/cua-driver\/window-1234-5678-\d+\.jpg$/);
    assert.equal("imageDataUrl" in obs.data, false);

    const zoomed = await entryByName("zoom").run({ pid, window_id, session: "bg-run", x1: 10, y1: 10, x2: 120, y2: 80 }, host);
    assert.equal(zoomed.data.session, "bg-run");
    assert.match(zoomed.data.screenshotFile, /^\.ohmygame\/media\/plugins\/cua-driver\/zoom-1234-5678-\d+\.png$/);

    const clickedToken = await entryByName("click").run({ pid, window_id, element_token: "s0000002a:14", session: "bg-run" }, host);
    assert.equal(clickedToken.data.delivery_mode, "background");
    assert.equal(clickedToken.data.element_token, "s0000002a:14");
    assert.equal(clickedToken.data.post_action_wait, "none");

    const clickedZoom = await entryByName("click").run({ pid, window_id, x: 50, y: 40, from_zoom: true, post_action_wait: "default", session: "bg-run" }, host);
    assert.equal(clickedZoom.data.from_zoom, true);
    assert.equal(clickedZoom.data.post_action_wait, "default");

    const dragged = await entryByName("drag").run({ pid, window_id, from_x: 100, from_y: 120, to_x: 340, to_y: 260, session: "bg-run" }, host);
    assert.equal(dragged.data.delivery_mode, "background");

    const scrolled = await entryByName("scroll").run({ pid, window_id, x: 200, y: 200, direction: "down", amount: 4, session: "bg-run" }, host);
    assert.equal(scrolled.data.delivery_mode, "background");

    const typed = await entryByName("type").run({ pid, window_id, text: "Ada", session: "bg-run" }, host);
    assert.equal(typed.data.delivery_mode, "background");

    const setVal = await entryByName("set_value").run({ pid, element_token: "s0000002a:15", value: "Lovelace", session: "bg-run" }, host);
    assert.equal(setVal.data.value, "Lovelace");

    const pressed = await entryByName("key").run({ pid, window_id, key: "return", session: "bg-run" }, host);
    assert.equal(pressed.data.delivery_mode, "background");

    const hk = await entryByName("hotkey").run({ pid, window_id, keys: ["cmd", "a"], session: "bg-run" }, host);
    assert.equal(hk.data.delivery_mode, "background");

    const batched = await entryByName("batch").run(
      {
        pid,
        window_id,
        session: "bg-run",
        steps: [
          { tool: "move_cursor", args: { x: 300, y: 200 } },
          { tool: "set_value", args: { element_token: "s0000002a:15", value: "Player1" } },
          { tool: "click", args: { element_token: "s0000002a:14" } },
        ],
        observe: { since: "latest", include_screenshot: true },
      },
      host,
    );
    assert.equal(batched.data.ok, true);
    assert.equal(batched.data.foreground_fallback, false);
    assert.equal(batched.data.observe.max_image_dimension, DEFAULT_IMAGE_DIMENSION);
    assert.equal(batched.data.observe.screenshot_format, DEFAULT_SCREENSHOT_FORMAT);
    assert.equal(batched.data.steps[0].args.scope, "window");
    assert.equal("post_action_wait" in batched.data.steps[0].args, false);
    assert.equal(batched.data.steps[2].args.post_action_wait, "none");
    assert.equal(batched.data.screenshotWidth, 1280);
    assert.equal(batched.data.screenshotHeight, 720);
    assert.match(batched.data.screenshotFile, /^\.ohmygame\/media\/plugins\/cua-driver\/batch-1234-5678-\d+\.jpg$/);

    const verified = await entryByName("verify").run(
      {
        pid,
        window_id,
        session: "bg-run",
        expect: [{ element: { selector: { label_contains: "Start" }, exists: true } }],
        include_screenshot: true,
      },
      host,
    );
    assert.equal(verified.data.status, "satisfied");
    assert.equal(saved.length, 4);

    const ended = await entryByName("session").run({ action: "end", session: "bg-run" }, host);
    assert.equal(ended.data.ended, true);

    // Calling observe on an ended session transparently auto-revives it instead of throwing session_ended
    const revivedObs = await entryByName("observe").run({ pid, window_id, session: "bg-run", include_screenshot: false }, host);
    assert.equal(revivedObs.data.snapshot_id, "s0000002a");

    // MCP server handle must be cached across all 14+ calls (only 1 host.which after status)
    assert.equal(harness.whichCalls - whichBeforeMcp, 1);
  } finally {
    invalidateMcpServer();
    harness.close();
  }
});
