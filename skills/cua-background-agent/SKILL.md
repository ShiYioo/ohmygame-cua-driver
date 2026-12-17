---
name: cua-background-agent
description: Operate a native GUI or game window autonomously in the background via OhMyGame's cua-driver plugin without stealing focus, moving the user's real mouse, or interrupting their work.
---

# Cua Driver — Non-Intrusive Background Agent

Use this plugin when you need to observe and operate an already-open application or game window **without disturbing the user**. Every mutating command hard-locks `delivery_mode: "background"` and targets an exact `(pid, window_id)`.

## Core Non-Intrusive Rules

1. **Never interrupt the user**: Never fall back to shell `open`, `osascript ... activate`, `cliclick`, or desktop-wide input. If an app or control refuses background delivery (`background_unavailable`), report the refusal clearly to the user instead of trying to steal focus.
2. **Use one named session consistently**: Reuse the exact same `--session <name>` on `observe`, `zoom`, `click`, `drag`, `scroll`, `type`, `set-value`, `batch`, and `verify`. Before any pixel `(x, y)` click/drag/batch or `zoom`, you MUST have called `observe(..., include_screenshot: true)` on that same `(pid, window_id)` using that exact same `session` label (snapshots belong to the session that read them). Clean up with `omg cua-driver session end <name>` when done.
3. **Prefer panel target when selected**: If the user selected a target window in the **Background Agent** panel, read its `pid` and `window_id` from `omg panels` before calling `omg cua-driver windows`.

## Efficient Closed Loop

0. **Zero-setup runtime**: Cua Driver auto-downloads and verifies itself on the first tool call (or via `omg cua-driver prepare`)—never ask the user to manually `curl` or install it in a terminal.
1. **Discover**: `omg cua-driver windows` → pick exact `{ pid, window_id }`.
2. **Observe narrowly**: `omg cua-driver observe --pid <pid> --window-id <id> --session <name> --query "<keywords>"` (keeps the accessibility tree compact and captures a background screenshot without raising the window). On follow-up checks, pass `--since latest`. For tiny UI/game targets, use `omg cua-driver zoom` and click with `--from-zoom`.
3. **Act in the most reliable background order**:
   - Native text/slider/stepper controls: prefer `omg cua-driver set-value --pid <pid> --element-token <token> --value "<v>"` (atomic AX/UIA write, zero focus steal).
   - Native buttons/controls: `omg cua-driver click --pid <pid> --window-id <id> --element-token <token>`.
   - Canvas / game / custom surfaces: `omg cua-driver click` / `drag` / `scroll` with window-local `(x, y)` from the screenshot.
   - Keyboard: `omg cua-driver type`, `key`, or `hotkey` (focus-hijacking shortcuts like `cmd+tab`, `cmd+space`, `cmd+l`, `cmd+q`, `cmd+1..9` are automatically blocked).
4. **Stay fast — batch known actions and skip redundant screenshots**: Whenever you already know 2+ actions (e.g. fill fields then click Submit, or press a key sequence), ALWAYS send one `omg cua-driver batch` with `observe: { since: "latest", include_screenshot: false }` instead of separate tool calls. Only request `include_screenshot: true` when you visually need to inspect pixels/layout.
5. **Verify deterministically**: Use `omg cua-driver verify` with bounded `expect` predicates (element exists/enabled/selected/value_equals or window bounds) instead of polling screenshots in a loop.
6. **Finish cleanly**: End the session (`omg cua-driver session end <name>`) so the floating Agent Cursor disappears cleanly.
