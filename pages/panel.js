// Minimal, beginner-friendly panel for Cua Driver (Background Agent).
// Only 3 user actions: 1-click setup -> pick a window (with preview) -> toggle AI cursor.

const I18N = {
  en: {
    checking: "Checking…",
    ready: "Ready · Won't interrupt you",
    needsSetup: "One-time setup",
    needsUpdate: "Update ready",
    refresh: "Refresh",
    setupTitle: "Let AI work in the background",
    setupDesc: "AI can view and operate another window without stealing your mouse or keyboard. Click once to download the runtime.",
    setupBtn: "Enable Now",
    updateTitle: "Runtime update available",
    updateDesc: "A newer version of Cua Driver is bundled with this plugin. Click once to update quietly.",
    updateBtn: "Update Now",
    downloading: "Downloading…",
    stepPick: "1. Choose a window for AI",
    noWindows: "No open windows found — click Refresh",
    pickHint: "Once chosen, just ask AI in chat to operate it. You can keep doing your own work.",
    stepPreview: "2. Window preview",
    previewBtn: "Preview",
    previewEmpty: "Click Preview to check the window quietly in the background.",
    cursorToggle: "Show AI floating cursor",
    cursorHint: "See where AI is clicking without moving your real mouse.",
    needWindow: "Choose a window first.",
    permissionsHint: "Please grant Accessibility and Screen Recording permissions to CuaDriver in macOS System Settings → Privacy & Security, then click Refresh.",
  },
  "zh-CN": {
    checking: "检查中…",
    ready: "已就绪 · 不打扰模式",
    needsSetup: "需首次启用",
    needsUpdate: "组件待更新",
    refresh: "刷新",
    setupTitle: "让 AI 在后台帮你操作窗口",
    setupDesc: "AI 操作游戏或软件窗口时，不会抢走你的鼠标和键盘焦点。点击一次即可自动下载并完成准备。",
    setupBtn: "一键启用",
    updateTitle: "组件有新版本",
    updateDesc: "插件已适配新版 Cua Driver，点击一次即可平滑更新。",
    updateBtn: "一键更新",
    downloading: "正在自动准备…",
    stepPick: "1. 选择要让 AI 操作的窗口",
    noWindows: "暂未找到打开的窗口，请点右上角刷新",
    pickHint: "选好后直接在左侧聊天让 AI 帮你操作即可，你可以继续做自己的事。",
    stepPreview: "2. 确认窗口画面",
    previewBtn: "后台预览",
    previewEmpty: "点「后台预览」悄悄看一眼窗口画面，不会弹窗也不会抢焦点。",
    cursorToggle: "显示 AI 悬浮光标",
    cursorHint: "让你看到 AI 正在点哪里，但不会移动你的真实鼠标。",
    needWindow: "请先选择一个窗口。",
    permissionsHint: "请先在 macOS「系统设置 → 隐私与安全性」中为 CuaDriver 开启「辅助功能」和「屏幕录制」权限，开启后点右上角「刷新」即可。",
  },
};

const t = I18N[document.documentElement.lang] ?? I18N.en;
const $ = (id) => document.getElementById(id);
const DEFAULT_SESSION = "ohmygame";

const state = { ready: false, windows: [], selected: null };

function applyI18n() {
  for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = t[el.dataset.i18n] ?? "";
  for (const attr of ["heading", "description", "label", "hint"]) {
    for (const el of document.querySelectorAll(`[data-i18n-${attr}]`)) {
      el.setAttribute(attr, t[el.getAttribute(`data-i18n-${attr}`)] ?? "");
    }
  }
}

function showError(message = "") {
  const banner = $("error-banner");
  banner.hidden = !message;
  banner.textContent = message;
}

function publishState() {
  const target = state.selected;
  const summary = !state.ready
    ? "Cua Driver background agent needs one-time setup"
    : target
      ? `Selected background target: ${target.label} (pid=${target.pid}, window_id=${target.window_id}), session="${DEFAULT_SESSION}"`
      : `Cua Driver background agent ready, no target window selected`;
  omg.state(summary, {
    ready: state.ready,
    mode: "background-only",
    session: DEFAULT_SESSION,
    target: target ? { pid: target.pid, window_id: target.window_id, label: target.label } : null,
  });
}

function normalizeWindows(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.windows) ? data.windows : [];
  return list
    .map((item) => {
      const pid = Number(item.pid);
      const window_id = Number(item.window_id ?? item.id);
      if (!Number.isInteger(pid) || pid < 1 || !Number.isInteger(window_id) || window_id < 1) return null;
      const app = item.app_name || item.owner_name || item.app || "App";
      const title = item.title || item.name || "";
      return { pid, window_id, label: title ? `${app} — ${title}` : app };
    })
    .filter(Boolean);
}

function renderWindows() {
  const sel = $("sel-window");
  sel.innerHTML = "";
  if (state.windows.length === 0) {
    sel.appendChild(new Option(t.noWindows, ""));
    sel.value = "";
    state.selected = null;
    $("btn-preview").disabled = true;
    return;
  }
  for (const w of state.windows) sel.appendChild(new Option(w.label, `${w.pid}:${w.window_id}`));
  state.selected =
    (state.selected && state.windows.find((w) => w.pid === state.selected.pid && w.window_id === state.selected.window_id)) ?? state.windows[0];
  sel.value = `${state.selected.pid}:${state.selected.window_id}`;
  $("btn-preview").disabled = false;
}

function formatError(cause) {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/permissions_pending|Accessibility or Screen Recording/i.test(message)) return t.permissionsHint;
  return message;
}

async function run(btnId, fn) {
  const btn = btnId ? $(btnId) : null;
  if (btn) btn.setAttribute("busy", "");
  showError();
  try {
    await fn();
  } catch (cause) {
    showError(formatError(cause));
  } finally {
    if (btn) btn.removeAttribute("busy");
    publishState();
  }
}

function clearPreview() {
  $("preview-img").hidden = true;
  $("preview-img").removeAttribute("file");
  $("preview-empty").hidden = false;
}

async function loadReadyState() {
  const res = await omg.call("cua_driver_status");
  const found = Boolean(res?.data?.found);
  const needsUpdate = found && Boolean(res?.data?.updateAvailable);
  state.ready = found && !needsUpdate;

  $("status-badge").setAttribute("tone", state.ready ? "good" : "info");
  $("status-badge").textContent = state.ready ? t.ready : needsUpdate ? t.needsUpdate : t.needsSetup;
  $("setup-view").setAttribute("heading", needsUpdate ? t.updateTitle : t.setupTitle);
  $("setup-view").setAttribute("description", needsUpdate ? t.updateDesc : t.setupDesc);
  $("btn-setup").textContent = needsUpdate ? t.updateBtn : t.setupBtn;
  $("setup-view").hidden = state.ready;
  $("ready-view").hidden = !state.ready;

  if (state.ready) {
    const wins = await omg.call("cua_driver_windows", { on_screen_only: true });
    state.windows = normalizeWindows(wins?.data);
    renderWindows();
  }
}

async function refresh() {
  $("status-badge").setAttribute("tone", "neutral");
  $("status-badge").textContent = t.checking;
  await run("btn-refresh", loadReadyState);
}

function wireEvents() {
  $("btn-refresh").addEventListener("click", () => void refresh());

  $("btn-setup").addEventListener("click", () =>
    void run("btn-setup", async () => {
      const progress = $("setup-progress");
      const note = $("setup-note");
      progress.hidden = false;
      progress.setAttribute("value", "5");
      note.textContent = t.downloading;
      try {
        await omg.call("cua_driver_prepare", {}, ({ message, fraction }) => {
          if (message) note.textContent = message;
          if (typeof fraction === "number") progress.setAttribute("value", String(Math.round(fraction * 100)));
        });
      } finally {
        progress.hidden = true;
        note.textContent = "";
      }
      await loadReadyState();
    }),
  );

  $("sel-window").addEventListener("change", () => {
    const val = $("sel-window").value;
    state.selected = state.windows.find((w) => `${w.pid}:${w.window_id}` === val) ?? null;
    clearPreview();
    publishState();
  });

  $("btn-preview").addEventListener("click", () =>
    void run("btn-preview", async () => {
      if (!state.selected) throw new Error(t.needWindow);
      const res = await omg.call("cua_driver_observe", {
        pid: state.selected.pid,
        window_id: state.selected.window_id,
        session: DEFAULT_SESSION,
        include_screenshot: true,
        include_accessibility_tree: false,
      });
      const file = res?.data?.screenshotFile;
      if (file) {
        $("preview-img").setAttribute("file", file);
        $("preview-img").hidden = false;
        $("preview-empty").hidden = true;
      }
    }),
  );

  $("sw-cursor").addEventListener("change", () =>
    void run(null, async () => {
      await omg.call("cua_driver_cursor_visible", {
        session: DEFAULT_SESSION,
        enabled: Boolean($("sw-cursor").checked),
      });
    }),
  );
}

applyI18n();
wireEvents();
void refresh();
