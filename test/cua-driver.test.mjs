import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import entries, {
  ALLOWED_MCP_TOOLS,
  assertNonDisruptiveHotkey,
  buildWindowTarget,
  callDriverTool,
  normalizeHotkeySignature,
  sanitizeBatchSteps,
} from "../entries.mjs";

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
      return program === "cua-driver" ? FAKE_BIN : null;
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
      assert.deepEqual(server.args, ["mcp"]);
      await ready;
      return rpc(method, params);
    },
  };

  return {
    host,
    saved,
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
  assert.deepEqual(uiOnlyEntries, ["cursor_state", "cursor_configure"]);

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
});

test("status handles missing binary and untrusted omg plugin check mode gracefully", async () => {
  const statusEntry = entryByName("status");

  const missing = await statusEntry.run({}, { which: async () => null });
  assert.equal(missing.data.found, false);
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

test("end-to-end autonomous background loop over stdio MCP", async () => {
  const harness = createStdioMcpHost({ inProject: true });
  try {
    const { host, saved } = harness;

    const st = await entryByName("status").run({}, host);
    assert.equal(st.data.found, true);
    assert.equal(st.data.mode, "background-only");

    const wins = await entryByName("windows").run({ on_screen_only: true }, host);
    assert.equal(wins.data.windows.length, 2);
    const { pid, window_id } = wins.data.windows[0];

    const started = await entryByName("session").run({ action: "start", session: "bg-run" }, host);
    assert.equal(started.data.session, "bg-run");

    const cfg = await entryByName("cursor_configure").run(
      { session: "bg-run", enabled: true, show_session_label: false, style: "magnetic", effects: { ripple: "on" }, theme_id: "cua.default" },
      host,
    );
    assert.equal(cfg.data.theme.theme_id, "cua.default");
    const cState = await entryByName("cursor_state").run({ session: "bg-run" }, host);
    assert.equal(cState.data.badge.show_session_label, false);

    // observe & zoom save via host.save and return project-relative screenshotFile (no base64 bloat)
    const obs = await entryByName("observe").run({ pid, window_id, session: "bg-run", query: "Start" }, host);
    assert.equal(obs.data.snapshot_id, "s0000002a");
    assert.match(obs.data.screenshotFile, /^\.ohmygame\/media\/plugins\/cua-driver\/window-1234-5678-\d+\.png$/);
    assert.equal("imageDataUrl" in obs.data, false);

    const zoomed = await entryByName("zoom").run({ pid, window_id, x1: 10, y1: 10, x2: 120, y2: 80 }, host);
    assert.match(zoomed.data.screenshotFile, /^\.ohmygame\/media\/plugins\/cua-driver\/zoom-1234-5678-\d+\.png$/);

    const clickedToken = await entryByName("click").run({ pid, window_id, element_token: "s0000002a:14", session: "bg-run" }, host);
    assert.equal(clickedToken.data.delivery_mode, "background");
    assert.equal(clickedToken.data.element_token, "s0000002a:14");

    const clickedZoom = await entryByName("click").run({ pid, window_id, x: 50, y: 40, from_zoom: true, session: "bg-run" }, host);
    assert.equal(clickedZoom.data.from_zoom, true);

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
          { tool: "set_value", args: { element_token: "s0000002a:15", value: "Player1" } },
          { tool: "click", args: { element_token: "s0000002a:14" } },
        ],
        observe: { since: "latest", include_screenshot: true },
      },
      host,
    );
    assert.equal(batched.data.ok, true);
    assert.equal(batched.data.foreground_fallback, false);
    assert.match(batched.data.screenshotFile, /^\.ohmygame\/media\/plugins\/cua-driver\/batch-1234-5678-\d+\.png$/);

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
  } finally {
    harness.close();
  }
});
