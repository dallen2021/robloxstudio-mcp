# dallen fork notes

This is Daniel's fork of [Chrrxs/robloxstudio-mcp](https://github.com/Chrrxs/robloxstudio-mcp) (MIT), branched from upstream `main` at v3.2.1 (`90e49b9`) and last synced with `upstream/main` at v3.7.0 (2026-12-14). Work lives on the `daniel/main` branch of [dallen2021/robloxstudio-mcp](https://github.com/dallen2021/robloxstudio-mcp/tree/daniel/main). Fork versions carry a suffix: **`3.7.0-dallen.2`**. The server and the Studio plugin must be the same build (the plugin's `/ready` handshake rejects a version mismatch), so both are built from this checkout and nothing is ever fetched from npm or GitHub releases.

Why the fork exists: several AI agents (Claude Code, Codex) share one Mac and one Studio install. Each agent runs its own stdio server; upstream lets any of them address any open place by `instance_id`. The evaluation that led here is `docs/handoffs/robloxstudio-mcp-evaluation-2026-10-18.md` in the RobloxDev workspace.

## What changed

| Change | Where | Why |
|---|---|---|
| **Per-agent place pin** (`ROBLOX_STUDIO_PLACE`, `ROBLOX_STUDIO_REQUIRE_PIN`, `pin_place` tool) | `packages/core/src/place-pin.ts`, the `invoke` choke point in `server.ts` | An agent's stdio process can only reach its own places. Other ids get a `pin_violation` error. `get_connected_instances` lists only pinned places. |
| **Texture pack guard** (`texture_pack_risk` error) | `packages/core/src/texture-pack-guard.ts`, the `invoke` choke point in `server.ts` | Refuses `execute_luau`, `eval_*_runtime` and `set_properties` calls that set a map or `AlphaMode`: Studio would upload a pack to the personal account within seconds (Dragon Hoard, 2026-12-27). It reads the code only: a value set through a variable property name, a loaded model (`GetObjects`, `import_rbxm`, `insert_asset`) or another Studio tool gets past it. `-- texture-pack-ok: <reason>` lets a call through. |
| **Token-gated `/health` detail** | `http-server.ts` | Tokenless callers get liveness only (status, version, counts); place names, instance ids and peers need `X-MCP-Auth`. `ROBLOX_STUDIO_PUBLIC_HEALTH=1` restores upstream output (upstream's native e2e tests read it). `scripts/studio-lifecycle.mjs` now sends the token. |
| **macOS `manage_instance close` refuses cleanly** | `studio-instance-manager.ts` (`MacStudioCloseUnsupportedError`) | Studio on macOS ignores SIGTERM; upstream timed out after 10 s and left the process running. Now it fails at once, signals nothing, and says to use `tools/studio-background/studio.sh close <place>` (or `discard` for a QA copy). Status and launching a local file or baseplate still work. |
| **macOS `manage_instance launch` refuses places on Roblox** | `studio-instance-manager.ts` (`MacCloudPlaceLaunchUnsupportedError`) | `published_place` and `place_revision` opened a window that neither `close` nor `studio.sh` could close (2026-12-27, a published place then tried a texture pack upload). Refused before anything opens. Other platforms are unchanged. |
| **Read-only DataStore tools** `read_datastore`, `list_datastore_keys` | `opencloud-client.ts`, `tools/index.ts` | Ported from roblox-studio-mcp 0.3. Need `ROBLOX_OPEN_CLOUD_API_KEY` (DataStore read scope). No write/delete tools by design. |
| **Optional `upload_asset` `assetPrivacy`** | `opencloud-client.ts`, `tools/definitions.ts`, `tools/index.ts`, `http-server.ts` | Opt-in `assetPrivacy: "OpenUse"` sent in Open Cloud `POST /assets/v1/assets` `creationContext` (omitted by default; irreversible, only for approved group game listing images). Bypasses cookie upload when set. |
| **`pin_place` stays loaded under `--defer-tools`** | `mcp-runtime.ts` `COMMON_TOOLS` | Every session calls it first, so it must not sit behind `load_tool`. |
| **Version-pinned, local-only plugin install** | root and package `package.json` versions, `plugin-installer.ts`, `studio-plugin/src/modules/Communication.ts` | `--install-plugin` no longer downloads from `chrrxs/robloxstudio-mcp` releases; a missing local build is an error with the build command. The plugin's npm "update available" check is removed (upstream's `latest` always looks newer than a `-dallen` build and would not match the server). |
| **Runaway guard for `execute_luau`** (`timeout_s`) | `studio-plugin/src/modules/LuauGuard.ts`, `LuauExec.ts`, `MetadataHandlers.ts`, `ClientBroker.ts`, `packages/core/src/tools/` | Instruments loop and runtime function bodies with zero-newline checks (20 s default CPU running-time limit, 0.2 s yield slice, 4 s non-yieldable limit, immune to `pcall`/`xpcall` swallowing; falls back to original source with a warning if rewriting or compiling rewritten code fails). Prevents `while true do end` from pinning Studio and triggering macOS's non-responding dialog. |
| **macOS background `multiplayer_playtest` hiding** (`ROBLOX_STUDIO_BACKGROUND_PLAYTEST`) | `packages/core/src/macos-playtest-background.ts`, `packages/core/src/tools/index.ts`, `studio-instance-manager.ts` | When the edit Studio is hidden or not frontmost at `start` (or `add_players`) on macOS, remembers the frontmost app, hides newly spawned descendant Server/client Studios found by parentage (never by app name; the edit Studio is matched by its window title from the window server, which also sees other Spaces), and restores focus only if a test Studio we started took it. Reports missing Accessibility without blocking the test; `ROBLOX_STUDIO_BACKGROUND_PLAYTEST=off` disables it. |
| **Retina screenshots match mouse input** | `CaptureHandlers.ts`, `InputHandlers.ts`, `tools/index.ts` (`fitCaptureToViewport`) | `CaptureService` returns display pixels, twice the viewport on a Retina Mac. The plugin now reports the viewport with each capture and the server fits the image to it. `simulate_mouse_input` refuses a point outside the screen (except `mouseUp`). Needs both the server and the plugin rebuilt. |
| **Shared docs fetches, fewer PNG copies** | `packages/core/src/roblox-docs.ts`, `packages/core/src/png-encoder.ts` | Calls for the same reference page at the same time share one download; headings inside code examples are not sections; the PNG is written once into its final buffer. Tests: `roblox-docs.test.ts`, `png-encoder.test.ts`. |
| **Stopped proxies cancel discovery** | `packages/core/src/proxy-bridge-service.ts` | `stop()` also cancels background `/topology` polls still in flight, so a proxy replaced by a primary cannot publish late peers. Refreshes started by a tool call are not cancelled. Test: `proxy-bridge-service.test.ts`. |
| **Failed polls release their connection** | `packages/core/src/proxy-bridge-service.ts` | `/topology` and `/request-status` cancel the unread body of an HTTP error, so a primary that stalls mid-error cannot collect one open connection per 1 s poll. The original error still reaches the caller. Test: `proxy-bridge-service.test.ts`. |
| **CI runs once per pull request commit** | `.github/workflows/ci.yml` | `push` is limited to `daniel/main` and the `sync/` branches, which are tested before `daniel/main` moves to them. Running on every push as well as every pull request doubled the jobs, and GitHub often could not start the second macOS one. |

Upstream tests changed only where the fork changes behaviour (catalog size/budget counts for the three new tools and `execute_luau` `timeout_s`, the removed download path, the skipped macOS SIGTERM-close tests, shared page fetches in `roblox-docs.test.ts`, cancelled discovery in `proxy-bridge-service.test.ts`). New tests: `packages/core/src/__tests__/png-encoder.test.ts`, `packages/core/src/__tests__/place-pin.test.ts`, `packages/core/src/__tests__/luau-guard.test.ts`, `packages/core/src/__tests__/macos-playtest-background.test.ts`.

## Pin semantics

Keys, comma-separated (the same as roblox-studio-mcp 0.3 `placePin.ts`):

- `MyGame.rbxl`: exact place file name;
- `MyGame*`: file-name prefix (matches `MyGame.rbxl`, `MyGame-QA.rbxl`); a bare `*` matches nothing;
- `75957892832285`: numeric place id (a place opened from Roblox reports its id).

| Setting | Effect |
|---|---|
| neither variable | Upstream behaviour: every open place is reachable. |
| `ROBLOX_STUDIO_PLACE=<keys>` | Pinned at start. |
| `ROBLOX_STUDIO_REQUIRE_PIN=1` (no keys) | Every Studio-routed tool is refused until `pin_place`. Docs, Creator Store search and other non-Studio tools still work. |
| `pin_place {"places": ["MyGame*", "123"]}` | Replaces the pin at runtime; returns the pin and the matching places. |

Enforcement, per tool call (every tool whose schema has `instance_id` or `multiplayer_group_id`):

- with no `instance_id`, the single pinned place is injected; if none is open, or several pinned places are open, the call is refused and says which;
- an `instance_id` must resolve to a pinned place, its solo-Play peers (`server`, `client-1`, same instance), or a runtime instance of a multiplayer group whose controller is pinned; `multiplayer_group_id` and `cursor_by_instance` are checked the same way;
- `manage_instance`: `status` and `list_place_versions` are always allowed; `launch` only for a pinned file name or place id; `close` only for a pinned instance.

This is advisory isolation between cooperating agents. They share one machine-wide auth token, and the HTTP `/mcp` endpoint (token-only) is not pinned. It matches the guarantee of our old bridge.

## Build and install

Node 22+ (we use `/opt/homebrew/opt/node@24/bin/node`).

```sh
cd /Users/daniel/Desktop/RobloxDev/robloxstudio-mcp-fork
npm ci --ignore-scripts                      # root workspaces
npm --prefix studio-plugin ci --ignore-scripts
npm run build                                # server: packages/*/dist
npm run build:plugin:artifact                # plugin: studio-plugin/MCPPlugin.rbxmx (3.7.0-dallen.2), no install
npm test -w packages/core                    # unit tests
mkdir -p ~/Documents/Roblox/plugin-backups && cp -Rp ~/Documents/Roblox/Plugins ~/Documents/Roblox/plugin-backups/Plugins-$(date -u +%Y%m%dT%H%M%SZ)   # back up first
node packages/robloxstudio-mcp/dist/index.js --install-bundled-plugin   # -> ~/Documents/Roblox/Plugins/MCPPlugin.rbxmx
```

The plugin file is `MCPPlugin.rbxmx`; our old bridge's plugin was `MCPPlugin.rbxm`, moved to `~/Documents/Roblox/plugin-backups` on 2026-12-22 because its "No free MCP bridge" warnings were taken for faults here; the installer only ever removes `MCPInspectorPlugin.rbxmx`. Restart Studio processes to load a new plugin build. Never use `--auto-install-plugin`, `npx @chrrxs/robloxstudio-mcp@latest`, or an upstream release asset with this server.

Run one stdio server per agent session, e.g. for an MCP client entry:

```sh
ROBLOX_STUDIO_REQUIRE_PIN=1 /opt/homebrew/opt/node@24/bin/node \
  /Users/daniel/Desktop/RobloxDev/robloxstudio-mcp-fork/packages/robloxstudio-mcp/dist/index.js
```

The first process binds `127.0.0.1:58741` (primary); later ones run in proxy mode and forward to it. The pin is enforced in each agent's own process, so it holds in both modes.

## Agent options (`--compact`, `--defer-tools`)

- `--compact` is on in the RobloxDev `.mcp.json` and in `~/.codex/config.toml`: shorter text results for trees, searches, source reads and simple Luau values. `tools/studio-qa/run_pass.py` parses JSON and starts its own server without it.
- `--defer-tools` is off. Tested 2026-12-14: Claude Code picks up tools loaded with `load_tool`; Codex CLI 0.177.4 does not (`... is not a function`). `.mcp.json` also feeds Clearboard's Gemini and Codex role agents, and Claude Code already loads MCP schemas on demand, so it would save little.

## Bumping the fork version

Change `"version"` in `package.json`, `packages/core/package.json`, `packages/robloxstudio-mcp/package.json`, `packages/robloxstudio-mcp-inspector/package.json` and the matching `package-lock.json` entries (e.g. `3.6.0-dallen.2`), rebuild both server and plugin, reinstall the plugin, and restart Studio processes and agent sessions. A server and plugin from different builds will refuse to connect.

## Syncing with upstream

Upstream is [Chrrxs/robloxstudio-mcp](https://github.com/Chrrxs/robloxstudio-mcp), remote `upstream` (push disabled). Never push to it.

```sh
npm run sync-upstream -- --check     # how far behind daniel/main is, and the upstream commits
npm run sync-upstream                # merge the latest release tag (or pass one: -- v3.5.0)
```

`scripts/sync-upstream.sh` works in its own worktree (`/tmp/rsmcp-sync-<tag>`, branch `sync/upstream-<tag>` from `origin/daniel/main`), so the live checkout and its `dist/` are never touched. It merges, resolves version-only conflicts to `<tag>-dallen.1`, commits, then runs `npm run verify-fork`: `npm ci`, build, typecheck, the full `npm test`, `scripts/mcp-smoke.mjs` (initialize and tools/list on a private port with a throwaway token and a required pin, so no Studio attaches) and the plugin artifact build. Any other conflict stops it with the file list; resolve by keeping the edits marked `dallen fork`, commit, and run `npm run verify-fork` in the worktree.

After it passes:

1. Check the patch list below by hand, then `git diff upstream/<tag>` should show only our patch (about 25 files).
2. `git push -u origin sync/upstream-<tag>`, then fast-forward `daniel/main` to it and push.
3. Deploying is separate, and changes the server every agent runs. Only the owner of port 58741 compares versions with the Studio plugin, so running sessions keep working through a newer owner and nobody has to restart:
   1. Back up `packages/*/dist`, `studio-plugin/MCPPlugin.rbxmx` and `~/Documents/Roblox/Plugins`. Copy the verified build (`dist` folders, the package's `package.json`, the plugin) into a staged folder under `tmp/` and start one server from there with `ROBLOX_STUDIO_PROXY_PROMOTION_INTERVAL_MS=25`, so it gets the port before other sessions ask.
   2. Let it ask for the port only while no Studio is open: a Studio with the old plugin is refused once the new server owns the port. It gets the port when the owner's session has ended; never stop a live session's server. Pause the waiting server with SIGSTOP until then.
   3. As soon as it owns the port, copy the staged plugin and `dist` folders into place and `git pull` the live checkout. A server is one bundled file read at start, so replacing it does not disturb running sessions.
   4. Check with a scratch place through the new build and through the backed-up old one, close the test clients, and check 12 s later that the new build still owns the port. If anything fails, stop the new server and restore the backups.

   A server never hands the port to an older build, and a session stopped by a signal leaves its server running while others use it, so old sessions cannot take the port back. (The first 3.7.0-dallen.2 build lacked the second part: from 09:36 to 09:45 UTC on 2026-12-22 an old server held the port and refused Studio. Fixed the same day under the same version, server only, so the plugin still matched.) It stays up while any session uses it; keep its staged folder until then.

Patch checklist after each merge: `invoke` in `server.ts` still calls `pinGuard.check`; any new Studio tool has `instance_id` in its schema (the `tool-schema` test enforces this, and `place-pin.test.ts` then covers it); `plugin-installer.ts` still has no download path; `Communication.ts` `checkForUpdates` is still a no-op; `/health` still redacts; the catalog budgets in `mcp-runtime.test.ts` stay upstream's plus about 2,260 characters for our tools, `execute_luau` `timeout_s` and `capture_screenshot` `window` (reads the Studio window, because Studio's own capture leaves out AlwaysOnTop BillboardGuis).

Known conflict spots: the four `package.json` versions and `package-lock.json` (handled by the script), the catalog counts and budgets in `mcp-runtime.test.ts`, and the imports in `mcp-runtime.ts`.

`capture_screenshot` `window` added 2026-12-25 under the same version, server only (the plugin is unchanged, and it was checked in Play through the older server that owned the port). A session gets it when it starts its own server.

Retina mouse fix (54bc345) put in place on 2026-12-26 at about 21:34 UTC under the same version, server and plugin (cmp_05f8149a1cf84664). No port takeover: the fit runs in each session's own server, so the running port owner was left alone, and a session gets it when it starts its own server; a Studio gets the new plugin when next opened. Mixed pairs were checked first and never scale a click twice: new server + old plugin behaves as before; old server + new plugin still returns the 2x picture, clicks taken from it land wrong as before if inside the viewport and are refused if outside. Checked in Play on a scratch place, including from the live folder. Rollback: `tmp/pre-mouse-fix-20261226T212136Z`, plugins folder `~/Documents/Roblox/plugin-backups/Plugins-20261226T212136Z`.

Deployed `3.7.0-dallen.2` on 2026-12-22 at 09:35 UTC (runaway-script guard, background multiplayer windows, port never goes to an older build; Clearboard q_9e40cd65595b401a), live-checked through both the new and the old server. Server files rebuilt under the same version at 20261222T095527Z (a stopped session no longer frees the port; q_0ac44f36bf7a4945; previous server files in `tmp/pre-signal-fix-20261222T095527Z`). Rebuilt again at 20261222T103212Z: an empty `get_connected_instances` or `pin_place` list now says why in `hint`, because agents took an unpinned session's empty list for an outage (q_3aa18dfb4dcf4423; previous server files in `tmp/pre-empty-list-hint-20261222T103212Z`). Rollback: dist and plugin backup `tmp/pre-3.7.0-dallen.2-20261222T093058Z`, plugins folder `~/Documents/Roblox/plugin-backups/Plugins-20261222T093058Z`. The first owner runs from `tmp/staged-3.7.0-dallen.2-20261222T093058Z`. Sessions started before then keep the old multiplayer window behaviour until they restart.

Deployed `3.7.0-dallen.1` on 2026-12-14 at 18:09 UTC (server build + `MCPPlugin.rbxmx` in `~/Documents/Roblox/Plugins`; rollback: dist backup `tmp/pre-3.7.0-20261214T180936Z`, plugin backup `~/Documents/Roblox/plugin-backups/Plugins-20261214T180936Z`) and live-checked with a scratch place (`pin_place`, `get_project_structure`, `execute_luau`). Studios opened before then keep the 3.6.0 plugin and are rejected until reopened.

Long runtime scripts (bf7a1a2) put in place at 20261228T194953Z under the same version, server only (the plugin is unchanged). `eval_client_runtime` and `eval_server_runtime` now honour `timeout_s` without `wait_until`; past the response budget they return `state=pending`, collected with `get_request_status`. It runs in each session's own server, so a session gets it when it starts its own. Tested offline, not yet in a real playtest (cmp_c9c783db84ac4fc3). Previous server files: `tmp/pre-eval-timeout-20261228T194953Z`.

Texture pack guard (03d1070) put in place on 2026-12-27 at about 15:34 UTC under the same version, server only (the plugin is unchanged). It runs in each session's own server, so a session gets it when it starts its own. Previous server file: `tmp/pre-packguard-20261227T153409Z/index.js`.
