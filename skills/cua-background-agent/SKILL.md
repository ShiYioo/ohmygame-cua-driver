---
name: cua-background-agent
description: Operate a native GUI or game window autonomously in the background via OhMyGame's cua-driver plugin without stealing focus, moving the user's real mouse, or interrupting their work.
---

# Cua Driver — Non-Intrusive Background Agent

Use this plugin when you need to observe and operate an already-open application or game window **without disturbing the user**. Every mutating command hard-locks `delivery_mode: "background"` and targets an exact `(pid, window_id)`.

## Core Non-Intrusive Rules

1. **Never interrupt the user**: Never fall back to shell `open`, `osascript ... activate`, `cliclick`, or desktop-wide input. If an app or control refuses background delivery (`background_unavailable`), report the refusal clearly to the user instead of trying to steal focus.
2. **Trust the panel's selected target immediately**: Call `panels` first. If the **Background Agent** panel already reports a selected `target { pid, window_id }` and `session`, operate that window directly—do **NOT** waste turns scanning `on_screen_only: false` or inspecting unrelated apps/windows. Only call `cua_driver_windows` when no target is selected or the user asks for a different window.
3. **Use one named session & one coordinate space**: Reuse the exact same `session` label across `observe`, `zoom`, actions, `batch`, and `verify`. Before any pixel `(x, y)` click/drag/batch or `zoom`, call `observe(..., include_screenshot: true)` on that `(pid, window_id)` in that same `session`. Both `observe` and `batch` default to the same `1280px`-capped JPEG coordinate space—do **NOT** override `max_image_dimension` mid-session unless you immediately re-ground all coordinates from the new screenshot. Clean up with `session(action: "end")` when done.

## Fast, Accurate Closed Loop

0. **Zero-setup runtime**: Cua Driver auto-downloads and verifies itself on the first tool call (or via `prepare`)—never ask the user to manually `curl` or install it in a terminal.
1. **Observe narrowly**:
   - Native UI: `observe(pid, window_id, session, query: "<keywords>", include_screenshot: true)` then pass `since: "latest"` on follow-up checks.
   - Game / canvas surfaces (no useful AX tree): pass `include_accessibility_tree: false, include_screenshot: true` to skip the AX walk.
   - Tiny or dense targets: use `zoom(pid, window_id, session, x1, y1, x2, y2)` and act with `from_zoom: true` instead of writing Python/PIL pixel-scanning scripts.
2. **Act in the most reliable background order**:
   - Native text/slider/stepper controls: `set_value` (atomic AX/UIA write, zero focus steal).
   - Native buttons/tabs/controls: `click` with `element_token`.
   - Canvas / game / custom surfaces: `batch` with `click`, `move_cursor` (background hover/pointer-follow), `drag`, `scroll`, or `press_key` using window-local `(x, y)` from the current screenshot's coordinate space.
   - Keyboard: `type`, `key`, or `hotkey` (focus-hijacking shortcuts like `cmd+tab`, `cmd+space`, `cmd+l`, `cmd+q`, `cmd+1..9` are automatically blocked).
3. **Batch aggressively to cut round-trips**: Every screenshot requires a separate image read, so never alternate single clicks/drags with screenshots when you already know 2+ actions. Send one `batch` containing the full sequence (up to 64 steps, including `move_cursor` / `drag` / `click` / `press_key`) plus one trailing `observe`:
   - For native UI: `observe: { since: "latest", include_screenshot: false }`.
   - For games/canvas: `observe: { include_screenshot: true, include_accessibility_tree: false }`.
   - Actions default to `post_action_wait: "none"` for speed; only pass `post_action_wait: "default"` when you expect a native menu or dialog to open.
4. **Verify deterministically**: Use `verify` with bounded `expect` predicates (element exists/enabled/selected/value_equals or window bounds) instead of polling screenshots in a loop.
5. **Finish cleanly**: End the session (`session(action: "end", session)`) so the floating Agent Cursor disappears cleanly.
