// Cua Driver — Non-Intrusive Background Agent panel script.
// Publishes the selected target window (pid + window_id) via omg.state() so
// OhMyGame chat agents immediately know which window to operate in background.

const I18N = {
  en: {
    capture: "Background capture",
    refresh: "Refresh",
    checking: "Checking…",
    ready: "Ready",
    needsSetup: "Needs one-time setup",
    policy: "Background-only",
    setupHeading: "One-Click Setup",
    setupDesc: "Downloads the official Cua Driver runtime into this plugin's folder (SHA-256 verified, no global install). Also runs automatically on first agent use.",
    prepareBtn: "Prepare Cua Driver",
    preparing: "Downloading…",
    secTarget: "Target Window",
    windowLabel: "Window (pid / window_id)",
    noWindows: "No windows loaded yet",
    reloadWindows: "List windows",
    startSession: "Start session",
    endSession: "End session",
    previewEmpty: "Pick a window and capture to preview it without stealing focus.",
    tabActions: "Background Test",
    tabCursor: "Agent Cursor",
    secMouse: "Background Click & Scroll",
    x: "Window X",
    y: "Window Y",
    click: "Background click",
    scrollDown: "Scroll down",
    scrollUp: "Scroll up",
    secKeyboard: "Background Keyboard",
    textLabel: "Text to type",
    typeBtn: "Type in background",
    keyLabel: "Key",
    keyBtn: "Press key",
    secCursor: "Floating Agent Cursor",
    swEnabled: "Show floating agent cursor",
    swBadge: "Show session label badge",
    style: "Trajectory style",
    timing: "Timing",
    themeId: "Theme ID",
    reducedMotion: "Reduced motion",
    applyCursor: "Apply cursor settings",
    inspectCursor: "Inspect cursor",
    emptyLog: "Background actions will appear here.",
    needWindow: "Select a target window first.",
    needSession: "Enter a session label first.",
  },
  "zh-CN": {
    capture: "后台截图",
    refresh: "刷新",
    checking: "检查中…",
    ready: "已就绪",
    needsSetup: "需首次自动准备",
    policy: "仅后台不打扰",
    setupHeading: "一键开箱准备",
    setupDesc: "自动下载官方 Cua Driver 运行时到本插件私有目录（校验 SHA-256，不污染系统路径）。Agent 首次调用时也会自动完成。",
    prepareBtn: "一键准备 Cua Driver",
    preparing: "正在下载准备…",
    secTarget: "目标窗口",
    windowLabel: "目标窗口（pid / window_id）",
    noWindows: "尚未获取窗口列表",
    reloadWindows: "刷新窗口列表",
    startSession: "开启会话",
    endSession: "结束会话",
    previewEmpty: "选择窗口后点击「后台截图」，在不抢占焦点的情况下预览目标窗口。",
    tabActions: "后台测试",
    tabCursor: "Agent 光标",
    secMouse: "后台点击与滚动",
    x: "窗口内 X",
    y: "窗口内 Y",
    click: "后台点击",
    scrollDown: "向下滚动",
    scrollUp: "向上滚动",
    secKeyboard: "后台键盘输入",
    textLabel: "输入文本",
    typeBtn: "后台输入",
    keyLabel: "按键名",
    keyBtn: "发送按键",
    secCursor: "悬浮 Agent 光标外观",
    swEnabled: "显示悬浮 Agent 光标",
    swBadge: "显示会话标签徽章",
    style: "轨迹风格",
    timing: "运动节奏",
    themeId: "光标主题 ID",
    reducedMotion: "减弱动态效果",
    applyCursor: "应用光标设置",
    inspectCursor: "查看光标状态",
    emptyLog: "后台操作日志会显示在这里。",
    needWindow: "请先选择一个目标窗口。",
    needSession: "请先输入会话名称。",
  },
};

const t = I18N[document.documentElement.lang] ?? I18N.en;
const $ = (id) => document.getElementById(id);

const state = { found: false, version: "", windows: [], selected: null, lastSnapshotId: null, logs: [] };

function applyI18n() {
  for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = t[el.dataset.i18n] ?? "";
  for (const attr of ["heading", "description", "label", "empty"]) {
    for (const el of document.querySelectorAll(`[data-i18n-${attr}]`)) {
      el.setAttribute(attr, t[el.getAttribute(`data-i18n-${attr}`)] ?? "");
    }
  }
}

function showError(message) {
  const banner = $("error-banner");
  banner.hidden = !message;
  banner.textContent = message || "";
}

function appendLog(line) {
  const stamp = new Date().toLocaleTimeString([], { hour12: false });
  state.logs.push(`[${stamp}] ${line}`);
  if (state.logs.length > 60) state.logs.shift();
  $("activity-log").textContent = state.logs.join("\n");
}

function currentSession() {
  const value = ($("session-input").value || "").trim();
  if (!value) throw new Error(t.needSession);
  return value;
}

function selectedTarget() {
  const [pid, window_id] = ($("sel-window").value || "").split(":").map(Number);
  if (!Number.isInteger(pid) || pid < 1 || !Number.isInteger(window_id) || window_id < 1) throw new Error(t.needWindow);
  return { pid, window_id };
}

const num = (id, fallback = 0) => (Number.isFinite(Number($(id).value)) ? Number($(id).value) : fallback);

function publishPanelState() {
  const session = ($("session-input").value || "").trim() || "ohmygame";
  const target = state.selected;
  const summary = !state.found
    ? "Cua Driver (background-only): cua-driver not installed"
    : target
      ? `Cua Driver background target: ${target.label} (pid=${target.pid}, window_id=${target.window_id}), session="${session}"`
      : `Cua Driver ready (${state.version || "installed"}), background-only mode, no target window selected`;
  omg.state(summary, {
    found: state.found,
    mode: "background-only",
    version: state.version,
    session,
    target: target ? { pid: target.pid, window_id: target.window_id, label: target.label } : null,
    lastSnapshotId: state.lastSnapshotId,
  });
}

function normalizeWindows(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.windows) ? data.windows : [];
  return list
    .map((item) => {
      const pid = Number(item.pid);
      const window_id = Number(item.window_id ?? item.id);
      if (!Number.isInteger(pid) || pid < 1 || !Number.isInteger(window_id) || window_id < 1) return null;
      return { pid, window_id, label: `${item.app_name || item.owner_name || item.app || `pid:${pid}`} — ${item.title || item.name || "(untitled)"}` };
    })
    .filter(Boolean);
}

function renderWindowOptions() {
  const sel = $("sel-window");
  sel.innerHTML = "";
  if (state.windows.length === 0) {
    sel.appendChild(new Option(t.noWindows, ""));
    sel.value = "";
    state.selected = null;
    return;
  }
  for (const w of state.windows) sel.appendChild(new Option(`${w.label} (#${w.window_id})`, `${w.pid}:${w.window_id}`));
  state.selected =
    (state.selected && state.windows.find((w) => w.pid === state.selected.pid && w.window_id === state.selected.window_id)) ?? state.windows[0];
  sel.value = `${state.selected.pid}:${state.selected.window_id}`;
}

async function runAction(buttonId, fn) {
  const btn = buttonId ? $(buttonId) : null;
  if (btn) btn.setAttribute("busy", "");
  showError("");
  try {
    await fn();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    showError(message);
    appendLog(`ERR: ${message}`);
  } finally {
    if (btn) btn.removeAttribute("busy");
    publishPanelState();
  }
}

async function loadWindows() {
  const res = await omg.call("cua_driver_windows", { on_screen_only: true });
  state.windows = normalizeWindows(res?.data);
  renderWindowOptions();
  appendLog(`Found ${state.windows.length} window(s).`);
}

function syncSetupVisibility() {
  $("setup-card").hidden = state.found;
  $("workspace-area").hidden = !state.found;
  $("btn-capture").disabled = !state.found;
}

async function refreshAll() {
  $("driver-badge").setAttribute("tone", "neutral");
  $("driver-badge").textContent = t.checking;
  await runAction("btn-refresh", async () => {
    const res = await omg.call("cua_driver_status");
    const data = res?.data ?? {};
    state.found = Boolean(data.found);
    state.version = data.version || "";
    $("driver-badge").setAttribute("tone", state.found ? "good" : "info");
    $("driver-badge").textContent = state.found ? t.ready : t.needsSetup;
    $("driver-meta").textContent = state.found ? state.version || data.executable || "" : "";
    syncSetupVisibility();
    if (state.found) await loadWindows();
    else renderWindowOptions();
  });
}

function wireScroll(buttonId, direction) {
  $(buttonId).addEventListener("click", () =>
    void runAction(buttonId, async () => {
      const res = await omg.call("cua_driver_scroll", {
        ...selectedTarget(),
        x: num("in-x", 200),
        y: num("in-y", 200),
        direction,
        amount: 3,
        session: currentSession(),
      });
      appendLog(res.text || `Background scrolled ${direction}`);
    }),
  );
}

function wireEvents() {
  $("session-input").addEventListener("change", () => {
    const value = ($("session-input").value || "").trim();
    if (value) void omg.store.set("session", value).catch(() => {});
    publishPanelState();
  });

  $("sel-window").addEventListener("change", () => {
    const val = $("sel-window").value;
    state.selected = state.windows.find((w) => `${w.pid}:${w.window_id}` === val) ?? null;
    publishPanelState();
  });

  $("btn-refresh").addEventListener("click", () => void refreshAll());
  $("btn-prepare").addEventListener("click", () =>
    void runAction("btn-prepare", async () => {
      const progress = $("setup-progress");
      const note = $("setup-status");
      progress.hidden = false;
      progress.setAttribute("value", "5");
      note.textContent = t.preparing;
      try {
        const res = await omg.call("cua_driver_prepare", {}, ({ message, fraction }) => {
          if (message) note.textContent = message;
          if (typeof fraction === "number") progress.setAttribute("value", String(Math.round(fraction * 100)));
        });
        appendLog(res.text || "Cua Driver ready.");
      } finally {
        progress.hidden = true;
        note.textContent = "";
      }
      await refreshAll();
    }),
  );
  $("btn-windows").addEventListener("click", () => void runAction("btn-windows", loadWindows));

  for (const [id, action] of [["btn-start", "start"], ["btn-end", "end"]]) {
    $(id).addEventListener("click", () =>
      void runAction(id, async () => {
        const res = await omg.call("cua_driver_session", { action, session: currentSession() });
        appendLog(res.text || `Session ${action}`);
      }),
    );
  }

  $("btn-capture").addEventListener("click", () =>
    void runAction("btn-capture", async () => {
      const target = selectedTarget();
      const res = await omg.call("cua_driver_observe", {
        ...target,
        session: currentSession(),
        include_screenshot: true,
        include_accessibility_tree: true,
        max_elements: 60,
      });
      const data = res?.data ?? {};
      if (data.snapshot_id) state.lastSnapshotId = data.snapshot_id;
      if (data.screenshotFile) {
        $("preview-img").setAttribute("file", data.screenshotFile);
        $("preview-img").hidden = false;
        $("preview-empty").hidden = true;
      }
      appendLog(`Captured window #${target.window_id}${data.snapshot_id ? ` (${data.snapshot_id})` : ""}`);
    }),
  );

  $("btn-click").addEventListener("click", () =>
    void runAction("btn-click", async () => {
      const res = await omg.call("cua_driver_click", {
        ...selectedTarget(),
        x: num("in-x", 200),
        y: num("in-y", 200),
        session: currentSession(),
      });
      appendLog(res.text || "Background clicked");
    }),
  );

  wireScroll("btn-scroll-down", "down");
  wireScroll("btn-scroll-up", "up");

  $("btn-type").addEventListener("click", () =>
    void runAction("btn-type", async () => {
      const text = $("in-text").value || "";
      if (!text) return;
      const res = await omg.call("cua_driver_type", { ...selectedTarget(), text, session: currentSession() });
      appendLog(res.text || `Typed "${text}" in background`);
    }),
  );

  $("btn-key").addEventListener("click", () =>
    void runAction("btn-key", async () => {
      const key = ($("in-key").value || "").trim();
      if (!key) return;
      const res = await omg.call("cua_driver_key", { ...selectedTarget(), key, session: currentSession() });
      appendLog(res.text || `Pressed "${key}" in background`);
    }),
  );

  $("btn-apply-cursor").addEventListener("click", () =>
    void runAction("btn-apply-cursor", async () => {
      const res = await omg.call("cua_driver_cursor_configure", {
        session: currentSession(),
        enabled: Boolean($("sw-enabled").checked),
        show_session_label: Boolean($("sw-badge").checked),
        style: $("sel-style").value,
        timing: $("sel-timing").value,
        theme_id: ($("in-theme").value || "").trim() || "cua.default",
        reduced_motion: $("sel-reduced").value,
      });
      appendLog(res.text || "Updated agent cursor");
    }),
  );

  $("btn-inspect-cursor").addEventListener("click", () =>
    void runAction("btn-inspect-cursor", async () => {
      const res = await omg.call("cua_driver_cursor_state", { session: currentSession() });
      const data = res?.data ?? {};
      if (typeof data.enabled === "boolean") $("sw-enabled").checked = data.enabled;
      if (typeof data.badge?.show_session_label === "boolean") $("sw-badge").checked = data.badge.show_session_label;
      appendLog(res.text || JSON.stringify(data));
    }),
  );
}

async function init() {
  applyI18n();
  renderWindowOptions();
  wireEvents();
  try {
    const saved = await omg.store.get("session");
    if (typeof saved?.value === "string" && saved.value.trim()) $("session-input").value = saved.value.trim();
  } catch {}
  await refreshAll();
}

void init();
