#!/usr/bin/env node
// Fake cua-driver CLI + stdio MCP server (protocol 2025-06-18) for hermetic plugin testing.
import readline from "node:readline";

const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write("cua-driver 0.76.7-fake\n");
  process.exit(0);
}

if (args[0] === "status") {
  process.stdout.write("daemon running (pid 4242, socket /tmp/cua-driver-fake.sock)\n");
  process.exit(0);
}

if (args[0] !== "mcp") {
  process.stderr.write(`unexpected args: ${args.join(" ")}\n`);
  process.exit(2);
}

// Mirror real `cua-driver mcp`: reject serve-only flags like --glide-ms / --dwell-ms
for (const flag of args.slice(1)) {
  if (flag === "--glide-ms" || flag === "--dwell-ms") {
    process.stderr.write(`unexpected argument '${flag}' for cua-driver mcp\n`);
    process.exit(2);
  }
}

// Minimal 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

// Minimal valid JPEG header carrying SOF0 dimensions 1280x720 for testing JPEG save + dimension parsing
const TINY_JPEG_BASE64 = Buffer.from([
  0xff, 0xd8, // SOI
  0xff, 0xc0, // SOF0
  0x00, 0x0b, // length = 11
  0x08, // precision
  0x02, 0xd0, // height = 720
  0x05, 0x00, // width = 1280
  0x01, 0x01, 0x11, 0x00,
  0xff, 0xd9, // EOI
]).toString("base64");

function fakeImageBlock(format = "png") {
  return format === "jpeg"
    ? { type: "image", mimeType: "image/jpeg", data: TINY_JPEG_BASE64 }
    : { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 };
}

const sessions = new Map();
const endedSessions = new Set();
let pendingPermissionGates = 1; // Simulate real macOS daemon startup race on the very first call

function ensureSession(name = "implicit") {
  if (!sessions.has(name)) {
    sessions.set(name, {
      session: name,
      enabled: true,
      position: { x: 200, y: 150 },
      theme: { theme_id: "cua.default", reduced_motion: "auto" },
      motion: { style: "signature_arc", timing: "steady", effects: {} },
      badge: { show_session_label: true },
    });
  }
  return sessions.get(name);
}

function assertBackgroundTarget(params) {
  if (params.delivery_mode !== "background") {
    return { isError: true, content: [{ type: "text", text: `expected delivery_mode="background", got ${String(params.delivery_mode)}` }] };
  }
  if (!params.target || params.target.kind !== "window" || !params.target.pid || !params.target.window_id) {
    return { isError: true, content: [{ type: "text", text: "expected window target with pid and window_id" }] };
  }
  return null;
}

function handleToolCall(name, params = {}) {
  if (pendingPermissionGates > 0) {
    pendingPermissionGates--;
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "permissions_pending: macOS Accessibility or Screen Recording permission is still pending; no action started, retry after the permission gate completes",
        },
      ],
    };
  }
  if (name !== "start_session" && name !== "end_session" && params.session && endedSessions.has(params.session)) {
    return {
      isError: true,
      content: [{ type: "text", text: `session '${params.session}' has ended; call start_session with session '${params.session}' to start it again` }],
    };
  }
  switch (name) {
    case "list_windows": {
      const windows = [
        { pid: 1234, window_id: 5678, app_name: "DemoGame", title: "Playtest Window", bounds: { x: 0, y: 0, width: 1280, height: 720 } },
        { pid: 2222, window_id: 9999, app_name: "Notes", title: "Scratch", bounds: { x: 100, y: 100, width: 600, height: 400 } },
      ].filter((w) => !params.pid || w.pid === params.pid);
      return {
        structuredContent: { windows },
        content: [{ type: "text", text: JSON.stringify({ windows }) }],
      };
    }

    case "get_window_state": {
      const out = {
        snapshot_id: "s0000002a",
        pid: params.pid,
        window_id: params.window_id,
        display_only: Boolean(params.display_only),
        max_dimension: params.max_dimension ?? null,
        max_image_dimension: params.max_image_dimension ?? null,
        screenshot_format: params.screenshot_format ?? null,
        screenshot_quality: params.screenshot_quality ?? null,
        ...(params.include_screenshot !== false ? { screenshot_width: 1280, screenshot_height: 720 } : {}),
        tree_markdown: "[14] button \"Start\" (s0000002a:14)\n[15] textfield \"Player\" (s0000002a:15)",
      };
      const content = [{ type: "text", text: JSON.stringify(out) }];
      if (params.include_screenshot !== false) {
        content.push(fakeImageBlock(params.screenshot_format ?? "png"));
      }
      return { structuredContent: out, content };
    }

    case "zoom": {
      const out = { pid: params.pid, window_id: params.window_id, session: params.session ?? null, region: { x1: params.x1, y1: params.y1, x2: params.x2, y2: params.y2 } };
      return {
        structuredContent: out,
        content: [
          { type: "text", text: JSON.stringify(out) },
          { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 },
        ],
      };
    }

    case "click": {
      const err = assertBackgroundTarget(params);
      if (err) return err;
      const out = {
        clicked: true,
        delivery_mode: params.delivery_mode,
        target: params.target,
        element_token: params.element_token ?? null,
        x: params.x ?? null,
        y: params.y ?? null,
        button: params.button ?? "left",
        count: params.count ?? 1,
        from_zoom: Boolean(params.from_zoom),
        post_action_wait: params.post_action_wait ?? null,
      };
      return { structuredContent: out, content: [{ type: "text", text: JSON.stringify(out) }] };
    }

    case "drag": {
      const err = assertBackgroundTarget(params);
      if (err) return err;
      const out = {
        dragged: true,
        delivery_mode: params.delivery_mode,
        target: params.target,
        from_x: params.from_x,
        from_y: params.from_y,
        to_x: params.to_x,
        to_y: params.to_y,
      };
      return { structuredContent: out, content: [{ type: "text", text: JSON.stringify(out) }] };
    }

    case "scroll": {
      const err = assertBackgroundTarget(params);
      if (err) return err;
      const out = {
        scrolled: true,
        delivery_mode: params.delivery_mode,
        target: params.target,
        direction: params.direction,
        amount: params.amount ?? 3,
      };
      return { structuredContent: out, content: [{ type: "text", text: JSON.stringify(out) }] };
    }

    case "type_text": {
      const err = assertBackgroundTarget(params);
      if (err) return err;
      const out = { typed: true, delivery_mode: params.delivery_mode, target: params.target, text: params.text };
      return { structuredContent: out, content: [{ type: "text", text: JSON.stringify(out) }] };
    }

    case "set_value": {
      const out = { set: true, pid: params.pid, element_token: params.element_token, value: params.value };
      return { structuredContent: out, content: [{ type: "text", text: JSON.stringify(out) }] };
    }

    case "press_key": {
      const err = assertBackgroundTarget(params);
      if (err) return err;
      const out = { pressed: true, delivery_mode: params.delivery_mode, target: params.target, key: params.key, modifiers: params.modifiers ?? [] };
      return { structuredContent: out, content: [{ type: "text", text: JSON.stringify(out) }] };
    }

    case "hotkey": {
      const err = assertBackgroundTarget(params);
      if (err) return err;
      const out = { hotkey: true, delivery_mode: params.delivery_mode, target: params.target, keys: params.keys };
      return { structuredContent: out, content: [{ type: "text", text: JSON.stringify(out) }] };
    }

    case "run_steps": {
      if (params.delivery_mode !== "background" || params.foreground_fallback !== false) {
        return { isError: true, content: [{ type: "text", text: "run_steps must enforce background + foreground_fallback=false" }] };
      }
      const out = {
        ok: true,
        pid: params.pid,
        window_id: params.window_id,
        delivery_mode: params.delivery_mode,
        foreground_fallback: params.foreground_fallback,
        observe: params.observe ?? null,
        ...(params.observe?.include_screenshot
          ? { observation: { ok: true, state: { screenshot_width: 1280, screenshot_height: 720 } } }
          : {}),
        steps: (params.steps ?? []).map((s) => ({ tool: s.tool, args: s.args ?? {}, ok: true })),
      };
      const content = [{ type: "text", text: JSON.stringify(out) }];
      if (params.observe?.include_screenshot) {
        content.push(fakeImageBlock(params.observe.screenshot_format ?? "png"));
      }
      return { structuredContent: out, content };
    }

    case "verify_state": {
      const out = { status: "satisfied", pid: params.pid, window_id: params.window_id, checked: (params.expect ?? []).length };
      const content = [{ type: "text", text: JSON.stringify(out) }];
      if (params.include_screenshot) {
        content.push({ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 });
      }
      return { structuredContent: out, content };
    }

    case "start_session": {
      if (params.session) endedSessions.delete(params.session);
      const s = ensureSession(params.session);
      if (params.cursor_theme) s.theme = { ...s.theme, ...params.cursor_theme };
      if (params.cursor_motion) s.motion = { ...s.motion, ...params.cursor_motion };
      if (params.cursor_badge) s.badge = { ...s.badge, ...params.cursor_badge };
      return { structuredContent: s, content: [{ type: "text", text: JSON.stringify(s) }] };
    }

    case "end_session": {
      const key = params.session ?? "implicit";
      sessions.delete(key);
      if (params.session) endedSessions.add(params.session);
      const out = { session: key, ended: true };
      return { structuredContent: out, content: [{ type: "text", text: JSON.stringify(out) }] };
    }

    case "set_agent_cursor_enabled": {
      const s = ensureSession(params.session);
      s.enabled = Boolean(params.enabled);
      return { structuredContent: s, content: [{ type: "text", text: JSON.stringify(s) }] };
    }

    default:
      return { isError: true, content: [{ type: "text", text: `unknown or disallowed tool: ${name}` }] };
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === "notifications/initialized" || message.method === "notifications/cancelled") {
    return;
  }
  if (message.method === "initialize") {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "cua-driver-fake", version: "0.76.7" },
        },
      })}\n`,
    );
    return;
  }
  if (message.method === "tools/call") {
    const result = handleToolCall(message.params?.name, message.params?.arguments);
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
    return;
  }
  process.stdout.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `Unsupported method: ${message.method}` },
    })}\n`,
  );
});
