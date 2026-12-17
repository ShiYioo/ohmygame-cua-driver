// Cua Driver — Non-Intrusive Background Agent plugin for OhMyGame.
//
// Autonomous background loop without interrupting the user's focus, real mouse,
// keyboard, or clipboard:
//   Discover (windows) -> Observe (observe / zoom)
//   -> Background Act (click / drag / scroll / type / set_value / key / hotkey)
//   -> Batch & Verify (batch / verify) -> Session cleanup (session)
//
// Human-facing floating Agent Cursor toggle (`cursor_visible`) is marked
// `agents: false` so it powers the OhMyGame panel without adding noise to the
// agent's MCP tool list.

import { CUA_VERSION, FAST_CURSOR_MOTION, invalidateMcpServer, isManagedExecutable, isManagedOutdated, prepareRuntime, readManagedVersion, resolveMcpServer } from "./runtime.mjs";

export const ALLOWED_MCP_TOOLS = Object.freeze([
  "list_windows",
  "get_window_state",
  "zoom",
  "click",
  "drag",
  "scroll",
  "type_text",
  "set_value",
  "press_key",
  "hotkey",
  "run_steps",
  "verify_state",
  "start_session",
  "end_session",
  "set_agent_cursor_enabled",
]);

export const ALLOWED_BATCH_STEP_TOOLS = Object.freeze([
  "click",
  "double_click",
  "right_click",
  "move_cursor",
  "drag",
  "scroll",
  "type_text",
  "set_value",
  "press_key",
  "hotkey",
]);

const ALLOWED_TOOL_SET = new Set(ALLOWED_MCP_TOOLS);
const ALLOWED_BATCH_STEP_SET = new Set(ALLOWED_BATCH_STEP_TOOLS);

const BG = "background";
export const DEFAULT_IMAGE_DIMENSION = 1280;
export const DEFAULT_SCREENSHOT_FORMAT = "jpeg";
const SCREENSHOT_FORMATS = ["jpeg", "png"];
const POST_ACTION_WAITS = ["none", "default"];
const MOUSE_BUTTONS = ["left", "right", "middle"];
const CLICK_ACTIONS = ["press", "show_menu", "pick", "confirm", "cancel", "open", "show_alternate_ui", "show_default_ui"];
const SCROLL_DIRECTIONS = ["up", "down", "left", "right"];
const SCROLL_UNITS = ["line", "page"];
const TREE_FORMATS = ["markdown", "elements", "both"];

const AUTO_PREPARE_HINT =
  `Cua Driver ${CUA_VERSION} hasn't been downloaded yet. It downloads automatically on first use, ` +
  `or click "Prepare" in the Background Agent panel (CLI: omg cua-driver prepare).`;

const MEDIA_REL_PREFIX = ".ohmygame/media/plugins/cua-driver";

const MODIFIER_ALIASES = {
  command: "cmd",
  meta: "cmd",
  super: "cmd",
  win: "cmd",
  control: "ctrl",
  option: "alt",
};

const DISRUPTIVE_HOTKEY_SIGNATURES = new Set([
  // App / window / space switching & system launchers
  "cmd+tab", "cmd+shift+tab", "alt+tab", "alt+shift+tab",
  "cmd+space", "ctrl+space", "alt+space",
  "cmd+`", "cmd+~",
  "ctrl+left", "ctrl+right", "ctrl+up", "ctrl+down",
  // Quit / hide / minimize
  "cmd+q", "alt+f4", "cmd+h", "alt+cmd+h", "cmd+m", "alt+cmd+m",
  // Focus-pulling shortcuts & visible tab switching
  "cmd+l", "ctrl+l", "cmd+shift+g",
  "ctrl+tab", "ctrl+shift+tab",
  "cmd+[", "cmd+]", "cmd+shift+[", "cmd+shift+]",
  ...Array.from({ length: 9 }, (_, i) => [`cmd+${i + 1}`, `ctrl+${i + 1}`]).flat(),
]);

const WINDOW_PROPS = {
  pid: { type: "integer", minimum: 1, description: "Target application PID (from omg cua-driver windows)" },
  window_id: { type: "integer", minimum: 1, description: "Target window ID (from omg cua-driver windows)" },
};

const TOKEN_PROP = {
  type: "string",
  pattern: "^s[0-9a-f]{8}:[0-9]+$",
  description: 'Snapshot-bound element token from observe (e.g. "s0000002a:14")',
};

const SESSION_PROP = {
  type: "string",
  minLength: 1,
  maxLength: 120,
  description: "Public session label shared across observe, actions, verify, and floating agent cursor",
};

const OPTIONAL_POINT_PROPS = {
  x: { type: "number", description: "Optional window-local screenshot pixel X (pair with y)" },
  y: { type: "number", description: "Optional window-local screenshot pixel Y (pair with x)" },
};

const POST_ACTION_WAIT_PROP = {
  type: "string",
  enum: POST_ACTION_WAITS,
  default: "none",
  description: '"none" (default, fast) skips the 300ms dialog/menu wait; pass "default" when opening a native menu or dialog',
};

/** Canonicalizes a key chord (`["Command", "Shift", "Tab"]` -> `"cmd+shift+tab"`). */
export function normalizeHotkeySignature(keys) {
  if (!Array.isArray(keys) || keys.length < 2) return "";
  const parts = keys.map((raw) => {
    const k = String(raw).trim().toLowerCase();
    return MODIFIER_ALIASES[k] ?? k;
  });
  return [...[...new Set(parts.slice(0, -1))].sort(), parts.at(-1)].join("+");
}

/** Rejects shortcuts known to steal focus, switch apps/tabs/spaces, or disrupt the user. */
export function assertNonDisruptiveHotkey(keys) {
  const sig = normalizeHotkeySignature(keys);
  if (!sig) throw new Error("hotkey requires at least one modifier and one key.");
  if (DISRUPTIVE_HOTKEY_SIGNATURES.has(sig)) {
    throw new Error(`Hotkey "${sig}" is blocked in non-intrusive background mode because it can steal focus or disrupt the user.`);
  }
}

/** Strictly builds a window-scoped target; never permits desktop takeover. */
export function buildWindowTarget(input = {}) {
  if (!Number.isInteger(input.pid) || input.pid < 1 || !Number.isInteger(input.window_id) || input.window_id < 1) {
    throw new Error('Background mode requires positive integer "pid" and "window_id" (discover them via omg cua-driver windows).');
  }
  return { kind: "window", pid: input.pid, window_id: input.window_id };
}

function assertBackgroundArgs(args, where) {
  if (args.delivery_mode !== undefined && args.delivery_mode !== BG) {
    throw new Error(`${where}: foreground delivery is disabled; only delivery_mode="background" is allowed.`);
  }
  if (args.foreground_fallback === true) {
    throw new Error(`${where}: foreground_fallback is disabled so the user is never interrupted.`);
  }
  if (args.scope === "desktop" || args.target?.kind === "desktop") {
    throw new Error(`${where}: desktop-wide takeover is disabled; target a specific window (pid + window_id).`);
  }
}

function optionalPoint(input) {
  if ((input.x !== undefined) !== (input.y !== undefined)) {
    throw new Error('Pass both "x" and "y" together, or omit both.');
  }
  return typeof input.x === "number" && typeof input.y === "number" ? { x: input.x, y: input.y } : {};
}

function normalizeSession(session) {
  const trimmed = session == null ? "" : String(session).trim();
  return trimmed || undefined;
}

/** Validates and hard-locks `batch` (`run_steps`) steps to background-only execution. */
export function sanitizeBatchSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > 64) {
    throw new Error("batch requires 1..64 steps.");
  }
  return steps.map((step, index) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      throw new Error(`batch step[${index}] must be an object.`);
    }
    if (typeof step.tool !== "string" || !ALLOWED_BATCH_STEP_SET.has(step.tool)) {
      throw new Error(`batch step[${index}] tool "${String(step.tool)}" is not allowed (allowed: ${ALLOWED_BATCH_STEP_TOOLS.join(", ")}).`);
    }
    const args = step.args && typeof step.args === "object" && !Array.isArray(step.args) ? { ...step.args } : {};
    assertBackgroundArgs(args, `batch step[${index}]`);
    if (step.tool === "hotkey") assertNonDisruptiveHotkey(args.keys);
    if (step.tool === "press_key" && args.modifiers?.length) assertNonDisruptiveHotkey([...args.modifiers, args.key]);
    if (step.tool !== "set_value") args.delivery_mode = BG;
    if (step.tool === "move_cursor") args.scope = "window";
    else args.post_action_wait ??= "none";
    return {
      tool: step.tool,
      args,
      ...(step.wait_for !== undefined ? { wait_for: step.wait_for } : {}),
      ...(step.expect !== undefined ? { expect: step.expect } : {}),
      ...(step.timeout_ms !== undefined ? { timeout_ms: step.timeout_ms } : {}),
    };
  });
}

/** Parses an MCP `tools/call` response into `{ text, structured, images }`. */
export function parseMcpResult(toolName, result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const text = content
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n")
    .trim();

  if (result?.isError) throw new Error(`cua-driver ${toolName} failed: ${text || "unknown error"}`);

  let structured = result?.structuredContent;
  if (structured === undefined && text) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") structured = parsed;
    } catch {}
  }

  const images = content
    .filter((item) => item?.type === "image" && typeof item.data === "string" && item.data.length > 0)
    .map((item) => ({ data: item.data, mimeType: typeof item.mimeType === "string" ? item.mimeType : "image/png" }));

  return { text, structured, images };
}

/** Invokes an allowlisted non-intrusive tool on `cua-driver mcp` via `host.mcp`, auto-preparing and auto-reviving ended sessions. */
export async function callDriverTool(host, toolName, args = {}) {
  if (!ALLOWED_TOOL_SET.has(toolName)) {
    throw new Error(`Tool "${toolName}" is blocked: only non-intrusive background tools are allowed.`);
  }
  assertBackgroundArgs(args, toolName);
  const server = await resolveMcpServer(host);
  const cleanArgs = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));

  const invoke = async () => {
    try {
      const raw = await host.mcp(server, "tools/call", { name: toolName, arguments: cleanArgs });
      return parseMcpResult(toolName, raw);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      if (/MCP server stopped|didn't start|ENOENT|ECONNREFUSED|not listening/i.test(msg)) {
        invalidateMcpServer();
      }
      throw cause;
    }
  };

  try {
    return await invoke();
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    const isLifecycle = toolName === "start_session" || toolName === "end_session";
    if (!isLifecycle && cleanArgs.session && /session ['"].*['"] has ended|session_ended/i.test(msg)) {
      const revived = await host.mcp(server, "tools/call", {
        name: "start_session",
        arguments: { session: cleanArgs.session, cursor_motion: FAST_CURSOR_MOTION },
      });
      parseMcpResult("start_session", revived);
      return await invoke();
    }
    throw cause;
  }
}

/** Extracts `{ width, height }` from a PNG or JPEG buffer without external dependencies. */
export function readImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 11) return undefined;
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue;
      if (i + 1 >= buf.length) break;
      const len = buf.readUInt16BE(i);
      if (len < 2 || i + len > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (len >= 7) return { width: buf.readUInt16BE(i + 5), height: buf.readUInt16BE(i + 3) };
        break;
      }
      i += len;
    }
  }
  return undefined;
}

/** Saves returned screenshots via `host.save` (auto-added to entry `files` by OhMyGame) without bloating `data` with base64. */
async function withSavedScreenshots(host, prefix, parsed, fallbackText, fallbackData) {
  let screenshotFile;
  let dims;
  if (parsed.images.length > 0) {
    for (const [index, img] of parsed.images.entries()) {
      const buf = Buffer.from(img.data, "base64");
      if (index === 0) dims = readImageDimensions(buf);
      if (host.project && typeof host.save === "function") {
        const ext = img.mimeType === "image/jpeg" ? "jpg" : img.mimeType === "image/webp" ? "webp" : "png";
        const filename = `${prefix}-${Date.now()}${index ? `-${index}` : ""}.${ext}`;
        await host.save(filename, buf);
        if (index === 0) screenshotFile = `${MEDIA_REL_PREFIX}/${filename}`;
      }
    }
  }
  const baseData = parsed.structured && typeof parsed.structured === "object" ? parsed.structured : fallbackData;
  let text = parsed.text || fallbackText;
  if (dims && !text.includes(`size=${dims.width}x${dims.height}`) && !text.includes(`${dims.width}×${dims.height}`)) {
    text = `${text}\nCoordinate space: ${dims.width}x${dims.height} px`;
  }
  return {
    text,
    data: {
      ...baseData,
      ...(parsed.images.length ? { screenshotCount: parsed.images.length } : {}),
      ...(screenshotFile ? { screenshotFile } : {}),
      ...(dims ? { screenshotWidth: dims.width, screenshotHeight: dims.height } : {}),
    },
  };
}

export default [
  // ── 1. Diagnostics & Window Discovery ──────────────────────────────────────

  {
    name: "status",
    summary: "Check Cua Driver runtime readiness, version, daemon status, and non-intrusive background guardrails",
    risk: "read",
    scope: "global",
    input: { type: "object", properties: {} },
    examples: [{ input: {}, about: "Check whether cua-driver is ready or needs first-time auto-prepare" }],
    async run(_input, host) {
      const executable = await host.which("cua-driver");
      if (!executable) {
        return {
          text: AUTO_PREPARE_HINT,
          data: { found: false, ready: false, canAutoPrepare: true, targetVersion: CUA_VERSION, mode: "background-only" },
        };
      }

      const managed = isManagedExecutable(host, executable);
      const installedVersion = managed ? await readManagedVersion(host) : undefined;
      const updateAvailable = managed && installedVersion !== CUA_VERSION;
      let version = installedVersion ?? "";
      let daemon = "";
      let checkOnly = false;
      try {
        if (!managed) {
          const ver = await host.run("cua-driver", ["--version"], { progress: false, timeoutMs: 15_000 });
          version = (ver.stdout || ver.output || "").trim().split("\n").at(-1) ?? version;
        }
        if (managed && process.platform === "darwin" && host.process) {
          const proc = await host.process.get("daemon");
          daemon = proc?.status === "running" ? `managed daemon running (pid ${proc.pid})` : "managed daemon starts automatically on demand";
        } else if (!managed) {
          const st = await host.run("cua-driver", ["status"], { progress: false, timeoutMs: 15_000 });
          daemon = (st.stdout || st.output || "").trim();
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (/disabled during omg plugin check/i.test(message)) checkOnly = true;
        else daemon = message;
      }

      return {
        text: [
          `Cua Driver ready (${managed ? "plugin-managed" : "system"}): ${executable}`,
          ...(version ? [`Version: ${version}`] : []),
          ...(updateAvailable ? [`Update available: ${CUA_VERSION} (syncs automatically on next use or via omg cua-driver prepare).`] : []),
          ...(daemon ? [`Daemon: ${daemon}`] : []),
          ...(checkOnly ? ["(Skipped live daemon probe during omg plugin check.)"] : []),
          "Policy: non-intrusive background-only (foreground focus steal, desktop takeover, clipboard, and disruptive hotkeys blocked).",
        ].join("\n"),
        data: {
          found: true,
          ready: true,
          managed,
          updateAvailable,
          targetVersion: CUA_VERSION,
          executable,
          mode: "background-only",
          ...(version ? { version } : {}),
          ...(daemon ? { daemon } : {}),
          ...(checkOnly ? { checkOnly: true } : {}),
        },
      };
    },
  },

  {
    name: "prepare",
    summary: `Download or sync Cua Driver ${CUA_VERSION} into plugin data so background automation works out of the box`,
    description:
      `Downloads the pinned official Cua Driver ${CUA_VERSION} runtime for this OS/architecture into OhMyGame's plugin data folder, verifies its SHA-256 checksum, and replaces any older plugin-managed copy. Also runs automatically on first use or after a plugin upgrade.`,
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      properties: {
        force: { type: "boolean", default: false, description: "Re-download even if cua-driver is already up to date" },
      },
    },
    examples: [{ input: {}, about: "Download or sync the pinned Cua Driver runtime into plugin data" }],
    async run(input, host) {
      const existing = await host.which("cua-driver");
      const outdated = existing ? await isManagedOutdated(host, existing) : false;
      if (existing && !outdated && !input.force) {
        const managed = isManagedExecutable(host, existing);
        return {
          text: `Cua Driver is already up to date (${managed ? "plugin-managed" : "system"}): ${existing}`,
          data: { ready: true, managed, executable: existing, downloaded: false, upgraded: false },
        };
      }
      const result = await prepareRuntime(host);
      const executable = await host.which("cua-driver");
      return {
        text: `Cua Driver ${result.version} ${outdated ? "updated" : "downloaded"}, SHA-256 verified, and ready.`,
        data: { ready: true, managed: true, downloaded: true, upgraded: outdated, version: result.version, ...(executable ? { executable } : {}) },
      };
    },
  },

  {
    name: "windows",
    summary: "Discover open native windows (pid, window_id, app, title, bounds) without affecting focus",
    risk: "read",
    scope: "global",
    input: {
      type: "object",
      properties: {
        pid: { type: "integer", minimum: 1, description: "Optional PID filter for one application" },
        on_screen_only: { type: "boolean", default: true, description: "Only list on-screen windows (default true)" },
      },
    },
    async run(input, host) {
      const { text, structured } = await callDriverTool(host, "list_windows", {
        pid: input.pid,
        on_screen_only: input.on_screen_only,
      });
      return { text: text || "Listed native windows.", data: structured ?? { text } };
    },
  },

  // ── 2. Non-Intrusive Observation ───────────────────────────────────────────

  {
    name: "observe",
    summary: "Observe a background window via screenshot and/or accessibility tree without raising or focusing it",
    description:
      "Calls get_window_state on (pid, window_id). Start narrow with query or max_elements, and pass since='latest' on re-reads for compact diffs. Inside an OhMyGame project, screenshots are saved automatically via host.save.",
    risk: "read",
    scope: "global",
    input: {
      type: "object",
      required: ["pid", "window_id"],
      properties: {
        ...WINDOW_PROPS,
        session: SESSION_PROP,
        include_screenshot: { type: "boolean", default: true, description: "Capture background window screenshot (default true)" },
        include_accessibility_tree: { type: "boolean", default: true, description: "Include element_token tree (default true)" },
        query: { type: "string", description: 'Case-insensitive element filter (e.g. "Play|Start|Save")' },
        since: { type: "string", description: 'Pass "latest" or a prior snapshot_id for diff-only reads' },
        max_elements: { type: "integer", minimum: 1, maximum: 2000 },
        max_depth: { type: "integer", minimum: 1, maximum: 50 },
        max_image_dimension: { type: "integer", minimum: 0, default: DEFAULT_IMAGE_DIMENSION, description: `Long-edge pixel cap (default ${DEFAULT_IMAGE_DIMENSION}, matches batch; 0 = native)` },
        screenshot_format: { type: "string", enum: SCREENSHOT_FORMATS, default: DEFAULT_SCREENSHOT_FORMAT, description: 'Image format: "jpeg" (default, ~6x smaller) or "png"' },
        screenshot_quality: { type: "integer", minimum: 1, maximum: 95, description: "JPEG quality 1-95 (default 85)" },
        tree_format: { type: "string", enum: TREE_FORMATS, default: "markdown" },
        timeout_ms: { type: "integer", minimum: 100, maximum: 120000 },
      },
    },
    async run(input, host) {
      const { pid, window_id } = buildWindowTarget(input);
      const session = normalizeSession(input.session);
      const includeScreenshot = input.include_screenshot ?? true;
      const parsed = await callDriverTool(host, "get_window_state", {
        pid,
        window_id,
        session,
        include_screenshot: includeScreenshot,
        include_accessibility_tree: input.include_accessibility_tree ?? true,
        query: input.query,
        since: input.since,
        max_elements: input.max_elements,
        max_depth: input.max_depth,
        ...(includeScreenshot
          ? {
              max_image_dimension: input.max_image_dimension ?? DEFAULT_IMAGE_DIMENSION,
              screenshot_format: input.screenshot_format ?? DEFAULT_SCREENSHOT_FORMAT,
              screenshot_quality: input.screenshot_quality,
            }
          : {}),
        tree_format: input.tree_format,
        timeout_ms: input.timeout_ms,
      });
      return withSavedScreenshots(
        host,
        `window-${pid}-${window_id}`,
        parsed,
        `Observed background window (pid=${pid}, window_id=${window_id}).`,
        { pid, window_id, ...(session ? { session } : {}) },
      );
    },
  },

  {
    name: "zoom",
    summary: "Crop a region (x1, y1, x2, y2) of the target window's last screenshot at full resolution for precise background clicks",
    risk: "read",
    scope: "global",
    input: {
      type: "object",
      required: ["pid", "window_id", "x1", "y1", "x2", "y2"],
      properties: {
        ...WINDOW_PROPS,
        session: SESSION_PROP,
        x1: { type: "number" },
        y1: { type: "number" },
        x2: { type: "number" },
        y2: { type: "number" },
      },
    },
    async run(input, host) {
      const { pid, window_id } = buildWindowTarget(input);
      if (input.x2 <= input.x1 || input.y2 <= input.y1) throw new Error("zoom requires x2 > x1 and y2 > y1.");
      const parsed = await callDriverTool(host, "zoom", {
        pid,
        window_id,
        session: normalizeSession(input.session),
        x1: input.x1,
        y1: input.y1,
        x2: input.x2,
        y2: input.y2,
      });
      return withSavedScreenshots(
        host,
        `zoom-${pid}-${window_id}`,
        parsed,
        `Zoomed region (${input.x1}, ${input.y1})..(${input.x2}, ${input.y2}) of window ${window_id}.`,
        { pid, window_id },
      );
    },
  },

  // ── 3. Background Mouse & Keyboard Actions ─────────────────────────────────

  {
    name: "click",
    summary: "Background-click an element_token or window pixel (x, y) without stealing focus or moving the user's mouse",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      required: ["pid", "window_id"],
      properties: {
        ...WINDOW_PROPS,
        element_token: TOKEN_PROP,
        ...OPTIONAL_POINT_PROPS,
        button: { type: "string", enum: MOUSE_BUTTONS, default: "left" },
        count: { type: "integer", minimum: 1, maximum: 3, default: 1 },
        action: { type: "string", enum: CLICK_ACTIONS, description: "Optional AX semantic action (e.g. show_alternate_ui)" },
        from_zoom: { type: "boolean", description: "Set true when (x, y) comes from the last zoom crop" },
        capture_id: { type: "string", minLength: 1 },
        post_action_wait: POST_ACTION_WAIT_PROP,
        session: SESSION_PROP,
      },
    },
    examples: [
      { input: { pid: 1234, window_id: 5678, element_token: "s0000002a:14", session: "bg" }, about: "Background click by element token" },
      { input: { pid: 1234, window_id: 5678, x: 320, y: 240, button: "left", count: 1, session: "bg" }, about: "Background pixel click" },
    ],
    async run(input, host) {
      const target = buildWindowTarget(input);
      const point = optionalPoint(input);
      const hasToken = typeof input.element_token === "string" && input.element_token.length > 0;
      if (!hasToken && point.x === undefined) {
        throw new Error('click requires either "element_token" or numeric "x" and "y" window coordinates.');
      }
      const { text, structured } = await callDriverTool(host, "click", {
        target,
        delivery_mode: BG,
        element_token: hasToken ? input.element_token : undefined,
        ...point,
        button: input.button ?? "left",
        count: input.count ?? 1,
        action: input.action,
        from_zoom: input.from_zoom,
        capture_id: input.capture_id,
        post_action_wait: input.post_action_wait ?? "none",
        session: normalizeSession(input.session),
      });
      return {
        text: text || `Background clicked ${hasToken ? input.element_token : `(${point.x}, ${point.y})`} in window ${target.window_id}.`,
        data: structured ?? { target, delivery_mode: BG },
      };
    },
  },

  {
    name: "drag",
    summary: "Background-drag inside a window from (from_x, from_y) to (to_x, to_y) without moving the user's mouse",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      required: ["pid", "window_id", "from_x", "from_y", "to_x", "to_y"],
      properties: {
        ...WINDOW_PROPS,
        from_x: { type: "number" },
        from_y: { type: "number" },
        to_x: { type: "number" },
        to_y: { type: "number" },
        button: { type: "string", enum: MOUSE_BUTTONS, default: "left" },
        steps: { type: "integer", minimum: 1, maximum: 200 },
        duration_ms: { type: "integer", minimum: 0, maximum: 10000 },
        from_zoom: { type: "boolean" },
        post_action_wait: POST_ACTION_WAIT_PROP,
        session: SESSION_PROP,
      },
    },
    examples: [
      { input: { pid: 1234, window_id: 5678, from_x: 120, from_y: 160, to_x: 380, to_y: 260, duration_ms: 400, session: "bg" }, about: "Background drag" },
    ],
    async run(input, host) {
      const target = buildWindowTarget(input);
      const { text, structured } = await callDriverTool(host, "drag", {
        target,
        delivery_mode: BG,
        from_x: input.from_x,
        from_y: input.from_y,
        to_x: input.to_x,
        to_y: input.to_y,
        button: input.button ?? "left",
        steps: input.steps,
        duration_ms: input.duration_ms,
        from_zoom: input.from_zoom,
        post_action_wait: input.post_action_wait ?? "none",
        session: normalizeSession(input.session),
      });
      return {
        text: text || `Background dragged (${input.from_x}, ${input.from_y}) -> (${input.to_x}, ${input.to_y}) in window ${target.window_id}.`,
        data: structured ?? { target, delivery_mode: BG },
      };
    },
  },

  {
    name: "scroll",
    summary: "Background-scroll inside a window at (x, y) without stealing focus or moving the user's mouse",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      required: ["pid", "window_id", "x", "y", "direction"],
      properties: {
        ...WINDOW_PROPS,
        x: { type: "number" },
        y: { type: "number" },
        direction: { type: "string", enum: SCROLL_DIRECTIONS },
        amount: { type: "integer", minimum: 1, maximum: 50, default: 3 },
        by: { type: "string", enum: SCROLL_UNITS, default: "line" },
        post_action_wait: POST_ACTION_WAIT_PROP,
        session: SESSION_PROP,
      },
    },
    examples: [
      { input: { pid: 1234, window_id: 5678, x: 400, y: 300, direction: "down", amount: 5, session: "bg" }, about: "Background scroll down" },
    ],
    async run(input, host) {
      const target = buildWindowTarget(input);
      const { text, structured } = await callDriverTool(host, "scroll", {
        target,
        delivery_mode: BG,
        x: input.x,
        y: input.y,
        direction: input.direction,
        amount: input.amount ?? 3,
        by: input.by ?? "line",
        post_action_wait: input.post_action_wait ?? "none",
        session: normalizeSession(input.session),
      });
      return {
        text: text || `Background scrolled ${input.direction} (${input.amount ?? 3} ${input.by ?? "line"}) in window ${target.window_id}.`,
        data: structured ?? { target, delivery_mode: BG },
      };
    },
  },

  {
    name: "type",
    summary: "Type text into a background window without stealing keyboard focus",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      required: ["pid", "window_id", "text"],
      properties: {
        ...WINDOW_PROPS,
        text: { type: "string", minLength: 1 },
        element_token: TOKEN_PROP,
        ...OPTIONAL_POINT_PROPS,
        delay_ms: { type: "integer", minimum: 0, maximum: 200 },
        post_action_wait: POST_ACTION_WAIT_PROP,
        session: SESSION_PROP,
      },
    },
    examples: [{ input: { pid: 1234, window_id: 5678, text: "PlayerOne", session: "bg" }, about: "Type text in background" }],
    async run(input, host) {
      const target = buildWindowTarget(input);
      const { text, structured } = await callDriverTool(host, "type_text", {
        target,
        delivery_mode: BG,
        text: input.text,
        element_token: input.element_token,
        ...optionalPoint(input),
        delay_ms: input.delay_ms,
        post_action_wait: input.post_action_wait ?? "none",
        session: normalizeSession(input.session),
      });
      return { text: text || `Typed text in background window ${target.window_id}.`, data: structured ?? { target, delivery_mode: BG } };
    },
  },

  {
    name: "set_value",
    command: ["set-value"],
    summary: "Atomically set a native control's value (text box, slider, stepper) in the background via accessibility",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      required: ["pid", "element_token", "value"],
      properties: {
        pid: WINDOW_PROPS.pid,
        element_token: TOKEN_PROP,
        value: { type: "string" },
        post_action_wait: POST_ACTION_WAIT_PROP,
        session: SESSION_PROP,
      },
    },
    examples: [{ input: { pid: 1234, element_token: "s0000002a:14", value: "Ada", session: "bg" }, about: "Set control value in background" }],
    async run(input, host) {
      const { text, structured } = await callDriverTool(host, "set_value", {
        pid: input.pid,
        element_token: input.element_token,
        value: input.value,
        post_action_wait: input.post_action_wait ?? "none",
        session: normalizeSession(input.session),
      });
      return { text: text || `Set value on ${input.element_token} in background.`, data: structured ?? { pid: input.pid, element_token: input.element_token } };
    },
  },

  {
    name: "key",
    summary: "Press a key (with optional modifiers) in a background window without stealing focus",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      required: ["pid", "window_id", "key"],
      properties: {
        ...WINDOW_PROPS,
        key: { type: "string", minLength: 1, description: 'Key name (e.g. "return", "escape", "space", "up", "w")' },
        modifiers: { type: "array", items: { type: "string" } },
        element_token: TOKEN_PROP,
        ...OPTIONAL_POINT_PROPS,
        post_action_wait: POST_ACTION_WAIT_PROP,
        session: SESSION_PROP,
      },
    },
    examples: [{ input: { pid: 1234, window_id: 5678, key: "space", session: "bg" }, about: "Press Space in background" }],
    async run(input, host) {
      const target = buildWindowTarget(input);
      if (input.modifiers?.length) assertNonDisruptiveHotkey([...input.modifiers, input.key]);
      const { text, structured } = await callDriverTool(host, "press_key", {
        target,
        delivery_mode: BG,
        key: input.key,
        modifiers: input.modifiers,
        element_token: input.element_token,
        ...optionalPoint(input),
        post_action_wait: input.post_action_wait ?? "none",
        session: normalizeSession(input.session),
      });
      return { text: text || `Pressed "${input.key}" in background window ${target.window_id}.`, data: structured ?? { target, delivery_mode: BG } };
    },
  },

  {
    name: "hotkey",
    summary: "Send a non-disruptive key chord (e.g. [\"cmd\", \"a\"]) to a background window without stealing focus",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      required: ["pid", "window_id", "keys"],
      properties: {
        ...WINDOW_PROPS,
        keys: { type: "array", minItems: 2, items: { type: "string", minLength: 1 } },
        element_token: TOKEN_PROP,
        ...OPTIONAL_POINT_PROPS,
        post_action_wait: POST_ACTION_WAIT_PROP,
        session: SESSION_PROP,
      },
    },
    examples: [{ input: { pid: 1234, window_id: 5678, keys: ["cmd", "a"], session: "bg" }, about: "Send Cmd+A in background" }],
    async run(input, host) {
      const target = buildWindowTarget(input);
      assertNonDisruptiveHotkey(input.keys);
      const { text, structured } = await callDriverTool(host, "hotkey", {
        target,
        delivery_mode: BG,
        keys: input.keys,
        element_token: input.element_token,
        ...optionalPoint(input),
        post_action_wait: input.post_action_wait ?? "none",
        session: normalizeSession(input.session),
      });
      return {
        text: text || `Sent hotkey [${input.keys.join("+")}] to background window ${target.window_id}.`,
        data: structured ?? { target, delivery_mode: BG, keys: input.keys },
      };
    },
  },

  // ── 4. Autonomous Closed-Loop: Batching & Deterministic Verification ───────

  {
    name: "batch",
    summary: "Run a sequence of background actions plus one post-action observation in a single call",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      required: ["pid", "window_id", "steps"],
      properties: {
        ...WINDOW_PROPS,
        session: SESSION_PROP,
        delay_ms: { type: "integer", minimum: 0, maximum: 5000, default: 0 },
        observe: {
          type: "object",
          properties: {
            include_screenshot: { type: "boolean" },
            include_accessibility_tree: { type: "boolean" },
            query: { type: "string" },
            since: { type: "string" },
            max_elements: { type: "integer", minimum: 1, maximum: 2000 },
            max_image_dimension: { type: "integer", minimum: 0, default: DEFAULT_IMAGE_DIMENSION, description: `Matches observe default (${DEFAULT_IMAGE_DIMENSION}) so coordinates never drift` },
            screenshot_format: { type: "string", enum: SCREENSHOT_FORMATS, default: DEFAULT_SCREENSHOT_FORMAT },
            screenshot_quality: { type: "integer", minimum: 1, maximum: 95 },
          },
        },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          items: {
            type: "object",
            required: ["tool"],
            properties: {
              tool: { type: "string", enum: ALLOWED_BATCH_STEP_TOOLS },
              args: { type: "object" },
              wait_for: { type: "object" },
              expect: { type: "array", maxItems: 4, items: { type: "object" } },
              timeout_ms: { type: "integer", minimum: 0, maximum: 10000 },
            },
          },
        },
      },
    },
    examples: [
      {
        input: {
          pid: 1234,
          window_id: 5678,
          session: "bg",
          steps: [
            { tool: "set_value", args: { element_token: "s0000002a:14", value: "Ada" } },
            { tool: "click", args: { element_token: "s0000002a:21" } },
          ],
          observe: { since: "latest", include_screenshot: false },
        },
        about: "Fill a field and click Submit in one background batch",
      },
    ],
    async run(input, host) {
      const { pid, window_id } = buildWindowTarget(input);
      const steps = sanitizeBatchSteps(input.steps);
      const observe = input.observe
        ? {
            ...input.observe,
            ...(input.observe.include_screenshot
              ? {
                  max_image_dimension: input.observe.max_image_dimension ?? DEFAULT_IMAGE_DIMENSION,
                  screenshot_format: input.observe.screenshot_format ?? DEFAULT_SCREENSHOT_FORMAT,
                }
              : {}),
          }
        : undefined;
      const parsed = await callDriverTool(host, "run_steps", {
        pid,
        window_id,
        session: normalizeSession(input.session),
        steps,
        delay_ms: input.delay_ms,
        delivery_mode: BG,
        foreground_fallback: false,
        observe,
      });
      return withSavedScreenshots(
        host,
        `batch-${pid}-${window_id}`,
        parsed,
        `Executed ${steps.length} background step(s) on window ${window_id}.`,
        { pid, window_id, stepCount: steps.length },
      );
    },
  },

  {
    name: "verify",
    summary: "Deterministically verify bounded UI postconditions on a background window without screenshot polling",
    risk: "read",
    scope: "global",
    input: {
      type: "object",
      required: ["pid", "window_id", "expect"],
      properties: {
        ...WINDOW_PROPS,
        session: SESSION_PROP,
        include_screenshot: { type: "boolean", default: false },
        stable_samples: { type: "integer", minimum: 1, maximum: 5, default: 2 },
        timeout_ms: { type: "integer", minimum: 0, maximum: 10000, default: 5000 },
        expect: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              element: {
                type: "object",
                additionalProperties: false,
                required: ["selector"],
                properties: {
                  selector: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      label_contains: { type: "string", minLength: 1 },
                      role: { type: "string", minLength: 1 },
                    },
                  },
                  exists: { type: "boolean" },
                  enabled: { type: "boolean" },
                  selected: { type: "boolean" },
                  value_equals: { type: "string" },
                },
              },
              window: {
                type: "object",
                additionalProperties: false,
                properties: {
                  exists: { type: "boolean" },
                  bounds: {
                    type: "object",
                    additionalProperties: false,
                    required: ["x", "y", "width", "height"],
                    properties: {
                      x: { type: "number" },
                      y: { type: "number" },
                      width: { type: "number" },
                      height: { type: "number" },
                      tolerance_px: { type: "number", minimum: 0, maximum: 100 },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    async run(input, host) {
      const { pid, window_id } = buildWindowTarget(input);
      const parsed = await callDriverTool(host, "verify_state", {
        pid,
        window_id,
        session: normalizeSession(input.session),
        expect: input.expect,
        include_screenshot: input.include_screenshot ?? false,
        stable_samples: input.stable_samples ?? 2,
        timeout_ms: input.timeout_ms ?? 5000,
      });
      return withSavedScreenshots(
        host,
        `verify-${pid}-${window_id}`,
        parsed,
        `Verified postconditions on window ${window_id}.`,
        { pid, window_id },
      );
    },
  },

  // ── 5. Session Lifecycle ───────────────────────────────────────────────────

  {
    name: "session",
    summary: "Start or end a named background Agent session (shares snapshot tokens, diffs, and floating Agent Cursor)",
    risk: "write",
    scope: "global",
    positional: ["action", "session"],
    input: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["start", "end"] },
        session: SESSION_PROP,
      },
    },
    examples: [
      { input: { action: "start", session: "playtest" }, about: "Start a background agent session" },
      { input: { action: "end", session: "playtest" }, about: "End the session and clean up its cursor overlay" },
    ],
    async run(input, host) {
      const session = normalizeSession(input.session);
      const isEnd = input.action === "end";
      const tool = isEnd ? "end_session" : "start_session";
      const { text, structured } = await callDriverTool(host, tool, {
        session,
        ...(!isEnd ? { cursor_motion: FAST_CURSOR_MOTION } : {}),
      });
      return {
        text: text || `${isEnd ? "Ended" : "Started"} background session${session ? ` "${session}"` : ""}.`,
        data: structured ?? { ...(isEnd ? { ended: true } : {}), session: session ?? "implicit" },
      };
    },
  },

  // ── 6. Panel-Only Floating Agent Cursor Toggle (`agents: false`) ───────────

  {
    name: "cursor_visible",
    command: ["cursor", "visible"],
    summary: "Show or hide the floating AI Agent Cursor overlay (for the panel UI)",
    risk: "write",
    scope: "global",
    agents: false,
    positional: ["session"],
    input: {
      type: "object",
      required: ["session", "enabled"],
      properties: {
        session: SESSION_PROP,
        enabled: { type: "boolean" },
      },
    },
    async run(input, host) {
      const session = normalizeSession(input.session);
      if (!session) throw new Error("A non-empty session label is required.");
      const enabled = Boolean(input.enabled);
      const { structured } = await callDriverTool(host, "set_agent_cursor_enabled", { session, enabled });
      return { text: `AI floating cursor ${enabled ? "shown" : "hidden"}.`, data: structured ?? { session, enabled } };
    },
  },
];
