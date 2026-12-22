import { BridgeService } from '../bridge-service.js';
import {
  ACCESSIBILITY_MISSING_MESSAGE,
  findMacosDescendantStudioPids,
  findMacosEditStudioPid,
  isMacosBackgroundPlaytestDisabled,
  isMacosStudioCommand,
  MacosBackgroundGuardState,
  matchesMacosStudioWindowTitle,
  parseMacosPsOutput,
  startMacosPlaytestBackgroundGuard,
  type MacosBackgroundAdapter,
  type MacosProcessEntry,
} from '../macos-playtest-background.js';
import { RobloxStudioTools } from './test-tools.js';

const STUDIO_BIN = '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio';

const SAMPLE_PS = [
  '  100     1 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ` 1000     1 ${STUDIO_BIN} --task EditFile --localPlaceFile /tmp/PlaceA.rbxl`,
  ` 1001  1000 ${STUDIO_BIN} -task StartServer -localProjectFile /tmp/PlaceA.rbxl`,
  ` 1002  1001 ${STUDIO_BIN} -task StartClient -localProjectFile /tmp/PlaceA.rbxl`,
  ` 1003  1001 ${STUDIO_BIN} -task StartClient -localProjectFile /tmp/PlaceA.rbxl`,
  ` 1004  1000 /Applications/RobloxStudio.app/Contents/MacOS/RobloxCrashHandler`,
  ` 2000     1 ${STUDIO_BIN}`,
  ` 2001  2000 ${STUDIO_BIN} -task StartServer -localProjectFile /tmp/PlaceB.rbxl`,
  ` 2002  2001 ${STUDIO_BIN} -task StartClient -localProjectFile /tmp/PlaceB.rbxl`,
  ` 3000     1 /Applications/RobloxStudioInstaller.app/Contents/MacOS/RobloxStudioInstaller`,
].join('\n');

describe('macOS multiplayer playtest background hiding', () => {
  test('parses ps output and identifies Roblox Studio processes without helpers', () => {
    const entries = parseMacosPsOutput(SAMPLE_PS);
    expect(entries).toHaveLength(10);
    expect(isMacosStudioCommand(STUDIO_BIN)).toBe(true);
    expect(isMacosStudioCommand(`${STUDIO_BIN} -task StartServer`)).toBe(true);
    expect(isMacosStudioCommand('/Applications/RobloxStudio.app/Contents/MacOS/RobloxCrashHandler')).toBe(false);
    expect(isMacosStudioCommand('/Applications/RobloxStudioInstaller.app/Contents/MacOS/RobloxStudioInstaller')).toBe(false);
  });

  test('finds only descendants of the target edit Studio, never another agent Studio', () => {
    const entries = parseMacosPsOutput(SAMPLE_PS);
    expect(findMacosDescendantStudioPids(1000, entries).sort((a, b) => a - b)).toEqual([1001, 1002, 1003]);
    expect(findMacosDescendantStudioPids(2000, entries).sort((a, b) => a - b)).toEqual([2001, 2002]);
  });

  test('matches edit Studio by managed PID, command line, or unique window title', () => {
    const entries = parseMacosPsOutput(SAMPLE_PS);
    const emptyTitles = new Map<number, string[]>();

    // Managed PID wins directly
    expect(findMacosEditStudioPid({ instanceId: 'i1', placeName: 'Other' }, entries, emptyTitles, 2000)).toBe(2000);

    // Command line --localPlaceFile match
    expect(findMacosEditStudioPid({ instanceId: 'i1', placeName: 'PlaceA.rbxl' }, entries, emptyTitles)).toBe(1000);
    expect(findMacosEditStudioPid({ instanceId: 'i1', dataModelName: 'PlaceA' }, entries, emptyTitles)).toBe(1000);

    // Window title match for Studio opened via AppleEvent (no file in ps args)
    const titles = new Map<number, string[]>([
      [1000, ['/tmp/PlaceA.rbxl - Roblox Studio']],
      [2000, ['/tmp/PlaceB.rbxl - Roblox Studio']],
    ]);
    expect(findMacosEditStudioPid({ instanceId: 'i2', placeName: 'PlaceB.rbxl' }, entries, titles)).toBe(2000);
    expect(findMacosEditStudioPid({ instanceId: 'i2', dataModelName: 'PlaceB' }, entries, titles)).toBe(2000);

    // Ambiguous window titles refuse instead of guessing
    const ambiguous = new Map<number, string[]>([
      [1000, ['SharedPlace - Roblox Studio']],
      [2000, ['SharedPlace - Roblox Studio']],
    ]);
    expect(findMacosEditStudioPid({ instanceId: 'i3', placeName: 'SharedPlace' }, entries, ambiguous)).toBeUndefined();

    // Title matching helper edge cases
    expect(matchesMacosStudioWindowTitle('/var/tmp/Demo.rbxl - Roblox Studio', ['Demo.rbxl'])).toBe(true);
    expect(matchesMacosStudioWindowTitle('/var/tmp/Demo.rbxl - Roblox Studio', ['Demo'])).toBe(true);
    expect(matchesMacosStudioWindowTitle('Demo (v2) - Roblox Studio', ['Demo'])).toBe(true);
    expect(matchesMacosStudioWindowTitle('Other - Roblox Studio', ['Demo'])).toBe(false);
  });

  test('state machine hides new test children and restores focus only when our test Studio took it', () => {
    const state = new MacosBackgroundGuardState(1000, 100);
    const base: MacosProcessEntry[] = [
      { pid: 100, ppid: 1, command: '/Applications/Browser.app/Contents/MacOS/Browser' },
      { pid: 1000, ppid: 1, command: STUDIO_BIN },
      { pid: 2000, ppid: 1, command: STUDIO_BIN }, // another agent's Studio
    ];

    // Server appears and steals focus -> hidden AND focus restored to 100
    const withServer: MacosProcessEntry[] = [
      ...base,
      { pid: 1001, ppid: 1000, command: `${STUDIO_BIN} -task StartServer` },
    ];
    expect(state.onProcessSnapshot(withServer, 1001, 1000)).toEqual({
      hidePids: [1001],
      restoreFocusPid: 100,
    });
    expect(state.focusRestored).toBe(1);
    expect(state.userSwitchedApp).toBe(false);

    // Client appears without stealing focus -> hidden, no focus restore needed
    const withClient: MacosProcessEntry[] = [
      ...withServer,
      { pid: 1002, ppid: 1001, command: `${STUDIO_BIN} -task StartClient` },
    ];
    expect(state.onProcessSnapshot(withClient, 100, 1500)).toEqual({
      hidePids: [1002],
      restoreFocusPid: undefined,
    });

    // Client unhides itself -> re-hidden
    expect(state.onAppUnhidden(1002)).toEqual({ hidePid: 1002 });

    // Client later steals focus -> hidden AND focus restored to 100
    expect(state.onAppActivated(1002, 2000)).toEqual({
      hidePid: 1002,
      restoreFocusPid: 100,
    });
    expect(state.focusRestored).toBe(2);

    // User switches to another app (pid 555) -> userSwitchedApp becomes true, never restore 100 again
    expect(state.onAppActivated(555, 2500)).toEqual({});
    expect(state.userSwitchedApp).toBe(true);

    // Second client appears and steals focus after user switched -> still hidden, but do NOT yank focus back to 100
    const withClient2: MacosProcessEntry[] = [
      ...withClient,
      { pid: 1003, ppid: 1001, command: `${STUDIO_BIN} -task StartClient` },
    ];
    expect(state.onProcessSnapshot(withClient2, 1003, 3000)).toEqual({
      hidePids: [1003],
      restoreFocusPid: undefined,
    });
    expect(state.focusRestored).toBe(2);
    expect(state.hiddenPids.sort((a, b) => a - b)).toEqual([1001, 1002, 1003]);
  });

  test('state machine restores focus when editPid rises during start, re-hiding editPid only if it was hidden, while user switching apps still wins', () => {
    // 1. Edit Studio was hidden at start: rising to front must re-hide editPid AND restore Chrome (100).
    const hiddenEdit = new MacosBackgroundGuardState(1000, 100, [], { editWasHidden: true });
    expect(hiddenEdit.onAppActivated(1000, 1000)).toEqual({
      hidePid: 1000,
      restoreFocusPid: 100,
    });
    expect(hiddenEdit.userSwitchedApp).toBe(false);
    expect(hiddenEdit.focusRestored).toBe(1);
    expect(hiddenEdit.onAppUnhidden(1000)).toEqual({ hidePid: 1000 });

    // User clicks a different app (555): user wins, focus is never restored back to 100,
    // though a hidden editPid is still not left visible if it unhides later.
    expect(hiddenEdit.onAppActivated(555, 1500)).toEqual({});
    expect(hiddenEdit.userSwitchedApp).toBe(true);
    expect(hiddenEdit.onAppActivated(1000, 2000)).toEqual({
      hidePid: 1000,
      restoreFocusPid: undefined,
    });
    expect(hiddenEdit.focusRestored).toBe(1);

    // 2. Edit Studio was visible behind Chrome (not hidden, not frontmost): rising restores Chrome
    // without hiding editPid and without flagging a user app switch.
    const behindEdit = new MacosBackgroundGuardState(1000, 100, [], { editWasHidden: false });
    expect(behindEdit.onAppActivated(1000, 1000)).toEqual({
      hidePid: undefined,
      restoreFocusPid: 100,
    });
    expect(behindEdit.userSwitchedApp).toBe(false);
    expect(behindEdit.focusRestored).toBe(1);
    expect(behindEdit.onAppUnhidden(1000)).toEqual({});
  });

  test('state machine gives focus back when macOS falls back to Finder after a test window, unless the user clicked', () => {
    const tree = [
      { pid: 1000, ppid: 1, command: '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio' },
      { pid: 1001, ppid: 1000, command: '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio -task StartServer' },
    ];
    const start = () => {
      const state = new MacosBackgroundGuardState(1000, 100, [], { finderPid: 50 });
      state.onProcessSnapshot(tree, 1001, 1_000);
      return state;
    };

    const fallback = start();
    expect(fallback.onAppActivated(50, 1_300)).toEqual({ restoreFocusPid: 100 });
    expect(fallback.userSwitchedApp).toBe(false);

    const clicked = start();
    expect(clicked.onAppActivated(50, 1_300, true)).toEqual({});
    expect(clicked.userSwitchedApp).toBe(true);

    // The watcher was held up for two seconds, but nobody clicked.
    const heldUp = start();
    expect(heldUp.onAppActivated(50, 3_300)).toEqual({ restoreFocusPid: 100 });

    const later = start();
    later.onProcessSnapshot(tree, 100, 2_450);
    expect(later.onAppActivated(50, 2_500)).toEqual({});
    expect(later.userSwitchedApp).toBe(true);

    const otherApp = start();
    expect(otherApp.onAppActivated(60, 1_300)).toEqual({});
    expect(otherApp.userSwitchedApp).toBe(true);
  });

  test('state machine ignores another agent Studio and does not hide it', () => {
    const state = new MacosBackgroundGuardState(1000, 100);
    const processes: MacosProcessEntry[] = [
      { pid: 1000, ppid: 1, command: STUDIO_BIN },
      { pid: 2000, ppid: 1, command: STUDIO_BIN },
      { pid: 2001, ppid: 2000, command: `${STUDIO_BIN} -task StartServer` },
    ];
    expect(state.onProcessSnapshot(processes, 2001, 1000)).toEqual({
      hidePids: [],
      restoreFocusPid: undefined,
    });
    // Another agent's Studio (not ours) took focus -> treated as external app switch, never touched
    expect(state.userSwitchedApp).toBe(true);
    expect(state.hiddenPids).toEqual([]);
  });

  test('env toggle turns background hiding off cleanly', async () => {
    expect(isMacosBackgroundPlaytestDisabled({})).toBe(false);
    expect(isMacosBackgroundPlaytestDisabled({ ROBLOX_STUDIO_BACKGROUND_PLAYTEST: '0' })).toBe(true);
    expect(isMacosBackgroundPlaytestDisabled({ ROBLOX_STUDIO_BACKGROUND_PLAYTEST: 'false' })).toBe(true);
    expect(isMacosBackgroundPlaytestDisabled({ ROBLOX_STUDIO_BACKGROUND_PLAYTEST: 'OFF' })).toBe(true);

    const listProcesses = jest.fn();
    const adapter: MacosBackgroundAdapter = {
      platform: 'darwin',
      listProcesses,
      preflight: jest.fn(),
      startWatcher: jest.fn(),
    };
    const handle = await startMacosPlaytestBackgroundGuard({
      instance: { instanceId: 'i1', placeName: 'PlaceA.rbxl' },
      readyTimeoutMs: 10_000,
      env: { ROBLOX_STUDIO_BACKGROUND_PLAYTEST: 'off' },
      adapter,
    });
    expect(await handle.stop()).toEqual({ status: 'disabled', reason: 'disabled_by_env' });
    expect(listProcesses).not.toHaveBeenCalled();
  });

  test('does nothing on Windows or Linux', async () => {
    for (const platform of ['win32', 'linux'] as const) {
      const listProcesses = jest.fn();
      const handle = await startMacosPlaytestBackgroundGuard({
        instance: { instanceId: 'i1', placeName: 'PlaceA.rbxl' },
        readyTimeoutMs: 10_000,
        adapter: { platform, listProcesses, preflight: jest.fn(), startWatcher: jest.fn() },
      });
      expect(await handle.stop()).toEqual({ status: 'not_darwin' });
      expect(listProcesses).not.toHaveBeenCalled();
    }
  });

  test('does nothing when edit Studio is visible and frontmost', async () => {
    const startWatcher = jest.fn();
    const adapter: MacosBackgroundAdapter = {
      platform: 'darwin',
      async listProcesses() {
        return [{ pid: 1000, ppid: 1, command: `${STUDIO_BIN} --task EditFile --localPlaceFile /tmp/PlaceA.rbxl` }];
      },
      async preflight() {
        return { axTrusted: true, frontPid: 1000, apps: { '1000': { isHidden: false, isActive: true, windows: [] } } };
      },
      startWatcher,
    };
    const handle = await startMacosPlaytestBackgroundGuard({
      instance: { instanceId: 'i1', placeName: 'PlaceA.rbxl' },
      readyTimeoutMs: 10_000,
      env: {},
      adapter,
    });
    expect(await handle.stop()).toEqual({ status: 'not_needed', reason: 'edit_studio_frontmost', editPid: 1000 });
    expect(startWatcher).not.toHaveBeenCalled();
  });

  test('reports missing Accessibility permission without blocking multiplayer_playtest start', async () => {
    const bridge = new BridgeService();
    bridge.registerPeer({
      peerId: 'edit-1',
      transportPeerId: 'edit-1',
      instanceId: 'instance:bg',
      role: 'edit',
      placeName: 'PlaceA.rbxl',
      dataModelName: 'PlaceA.rbxl',
    });
    const tools = new RobloxStudioTools(bridge);
    const internals = tools as unknown as {
      macosBackgroundAdapter?: MacosBackgroundAdapter;
      instanceManager: {
        listPlaytestProcesses: () => Promise<{ status: 'unavailable'; reason: string }>;
        getManagedProcessId: () => Promise<number | undefined>;
      };
      _waitForMultiplayerStart: () => Promise<{ ok: boolean; roles: string[]; timedOut: boolean }>;
      _waitForRuntimeEval: () => Promise<{ ready: boolean; targets: Record<string, string>; notReady: []; disconnected: [] }>;
      _buildMultiplayerState: () => Promise<{ playerCount: number; peers: unknown[] }>;
    };
    internals.instanceManager.listPlaytestProcesses = async () => ({ status: 'unavailable', reason: 'test' });
    internals.instanceManager.getManagedProcessId = async () => undefined;
    internals._waitForMultiplayerStart = async () => ({ ok: true, roles: ['edit', 'server', 'client-1'], timedOut: false });
    internals._waitForRuntimeEval = async () => ({ ready: true, targets: { server: 's', 'client-1': 'c1' }, notReady: [], disconnected: [] });
    internals._buildMultiplayerState = async () => ({ playerCount: 1, peers: [{ role: 'edit' }, { role: 'server' }, { role: 'client-1' }] });
    internals.macosBackgroundAdapter = {
      platform: 'darwin',
      async listProcesses() {
        return [{ pid: 1000, ppid: 1, command: `${STUDIO_BIN} --task EditFile --localPlaceFile /tmp/PlaceA.rbxl` }];
      },
      async preflight() {
        return { axTrusted: false, frontPid: 100, apps: { '1000': { isHidden: true, isActive: false, windows: [] } } };
      },
      startWatcher: jest.fn(),
    };

    const pending = tools.multiplayerPlaytest('start', 1, undefined, undefined, undefined, 5, 'instance:bg');
    let claimed = false;
    for (let i = 0; i < 100; i++) {
      const req = bridge.claimNextRequestForTransport('edit-1', 'bg-test');
      if (req) {
        bridge.resolveRequest(req.requestId, { success: true, testId: 'group-1' });
        claimed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(claimed).toBe(true);

    const result = JSON.parse((await pending).content[0].text);
    expect(result).toMatchObject({
      success: true,
      action: 'start',
      backgroundHiding: {
        applied: false,
        reason: 'accessibility_permission_missing',
        message: ACCESSIBILITY_MISSING_MESSAGE,
      },
    });
  });

  test('keeps watcher alive for post-ready grace period without delaying reply and stops it immediately when end is called', async () => {
    const events: string[] = [];
    const bridge = new BridgeService();
    bridge.registerPeer({
      peerId: 'edit-1',
      transportPeerId: 'edit-1',
      instanceId: 'instance:bg2',
      role: 'edit',
      placeName: 'PlaceB.rbxl',
      dataModelName: 'PlaceB.rbxl',
    });
    const tools = new RobloxStudioTools(bridge);
    const internals = tools as unknown as {
      macosBackgroundAdapter?: MacosBackgroundAdapter;
      macosBackgroundGraceMs: number;
      instanceManager: {
        listPlaytestProcesses: () => Promise<{ status: 'unavailable'; reason: string }>;
        getManagedProcessId: () => Promise<number | undefined>;
      };
      _waitForMultiplayerStart: () => Promise<{ ok: boolean; roles: string[]; timedOut: boolean }>;
      _waitForRuntimeEval: () => Promise<{ ready: boolean; targets: Record<string, string>; notReady: []; disconnected: [] }>;
      _buildMultiplayerState: () => Promise<{ playerCount: number; peers: unknown[] }>;
      _multiplayerEditSession: () => Promise<{ phase?: string }>;
    };
    internals.macosBackgroundGraceMs = 4_000;
    internals.instanceManager.listPlaytestProcesses = async () => ({ status: 'unavailable', reason: 'test' });
    internals.instanceManager.getManagedProcessId = async () => undefined;
    internals._waitForMultiplayerStart = async () => {
      events.push('wait_start');
      return { ok: true, roles: ['edit', 'server', 'client-1', 'client-2'], timedOut: false };
    };
    internals._waitForRuntimeEval = async () => ({
      ready: true,
      targets: { server: 's', 'client-1': 'c1', 'client-2': 'c2' },
      notReady: [],
      disconnected: [],
    });
    internals._buildMultiplayerState = async () => ({ playerCount: 2, peers: [] });
    internals._multiplayerEditSession = async () => ({ phase: 'completed' });
    internals.macosBackgroundAdapter = {
      platform: 'darwin',
      async listProcesses() {
        return [{ pid: 2000, ppid: 1, command: STUDIO_BIN }];
      },
      async preflight() {
        return {
          axTrusted: true,
          frontPid: 500,
          apps: { '2000': { isHidden: true, isActive: false, windows: ['/tmp/PlaceB.rbxl - Roblox Studio'] } },
        };
      },
      async startWatcher(opts) {
        events.push(`watcher_start:${opts.editPid}:${opts.editWasHidden}:${opts.savedFrontmostPid}`);
        return {
          async stop() {
            events.push('watcher_stop');
            return { hiddenPids: [2001, 2002, 2003], focusRestored: 2, userSwitchedApp: false };
          },
        };
      },
    };

    const t0 = Date.now();
    const pending = tools.multiplayerPlaytest('start', 2, undefined, undefined, undefined, 5, 'instance:bg2');
    let claimed = false;
    for (let i = 0; i < 100; i++) {
      const req = bridge.claimNextRequestForTransport('edit-1', 'bg-test-2');
      if (req) {
        events.push(`studio_req:${req.endpoint}`);
        bridge.resolveRequest(req.requestId, { success: true, testId: 'group-2' });
        claimed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(claimed).toBe(true);

    const result = JSON.parse((await pending).content[0].text);
    // Reply returns immediately without waiting out the 4s grace period.
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(events).toEqual([
      'watcher_start:2000:true:500',
      'studio_req:/api/multiplayer-test-start',
      'wait_start',
    ]);
    expect(result).toMatchObject({
      success: true,
      action: 'start',
      backgroundHiding: {
        applied: true,
        watchingGraceMs: 4_000,
      },
    });

    // Calling end within the grace period immediately stops and cleans up the watcher.
    await tools.multiplayerPlaytest('end', undefined, undefined, undefined, undefined, 5, 'instance:bg2');
    expect(events).toEqual([
      'watcher_start:2000:true:500',
      'studio_req:/api/multiplayer-test-start',
      'wait_start',
      'watcher_stop',
    ]);
  });

  test('post-ready grace timer automatically stops watcher and dispose cleans up active grace watchers', async () => {
    const stops: string[] = [];
    const makeTools = (instanceId: string, graceMs: number) => {
      const bridge = new BridgeService();
      bridge.registerPeer({
        peerId: `edit-${instanceId}`,
        transportPeerId: `edit-${instanceId}`,
        instanceId,
        role: 'edit',
        placeName: 'PlaceC.rbxl',
        dataModelName: 'PlaceC.rbxl',
      });
      const tools = new RobloxStudioTools(bridge);
      const internals = tools as unknown as {
        macosBackgroundAdapter?: MacosBackgroundAdapter;
        macosBackgroundGraceMs: number;
        instanceManager: {
          listPlaytestProcesses: () => Promise<{ status: 'unavailable'; reason: string }>;
          getManagedProcessId: () => Promise<number | undefined>;
        };
        _waitForMultiplayerStart: () => Promise<{ ok: boolean; roles: string[]; timedOut: boolean }>;
        _waitForRuntimeEval: () => Promise<{ ready: boolean; targets: Record<string, string>; notReady: []; disconnected: [] }>;
        _buildMultiplayerState: () => Promise<{ playerCount: number; peers: unknown[] }>;
      };
      internals.macosBackgroundGraceMs = graceMs;
      internals.instanceManager.listPlaytestProcesses = async () => ({ status: 'unavailable', reason: 'test' });
      internals.instanceManager.getManagedProcessId = async () => undefined;
      internals._waitForMultiplayerStart = async () => ({ ok: true, roles: ['edit', 'server', 'client-1'], timedOut: false });
      internals._waitForRuntimeEval = async () => ({ ready: true, targets: { server: 's', 'client-1': 'c1' }, notReady: [], disconnected: [] });
      internals._buildMultiplayerState = async () => ({ playerCount: 1, peers: [] });
      internals.macosBackgroundAdapter = {
        platform: 'darwin',
        async listProcesses() {
          return [{ pid: 3000, ppid: 1, command: `${STUDIO_BIN} --task EditFile --localPlaceFile /tmp/PlaceC.rbxl` }];
        },
        async preflight() {
          return { axTrusted: true, frontPid: 500, apps: { '3000': { isHidden: false, isActive: false, windows: [] } } };
        },
        async startWatcher() {
          return {
            async stop() {
              stops.push(instanceId);
              return { hiddenPids: [3001], focusRestored: 1, userSwitchedApp: false };
            },
          };
        },
      };
      return { bridge, tools };
    };

    // 1. Short grace timer fires automatically without calling end.
    const a = makeTools('instance:grace-timer', 40);
    const pendingA = a.tools.multiplayerPlaytest('start', 1, undefined, undefined, undefined, 5, 'instance:grace-timer');
    for (let i = 0; i < 100; i++) {
      const req = a.bridge.claimNextRequestForTransport('edit-instance:grace-timer', 't1');
      if (req) { a.bridge.resolveRequest(req.requestId, { success: true, testId: 'g-a' }); break; }
      await new Promise((r) => setTimeout(r, 5));
    }
    await pendingA;
    expect(stops).toEqual([]);
    await new Promise((r) => setTimeout(r, 120));
    expect(stops).toEqual(['instance:grace-timer']);

    // 2. dispose() immediately stops a long-grace watcher.
    const b = makeTools('instance:grace-dispose', 10_000);
    const pendingB = b.tools.multiplayerPlaytest('start', 1, undefined, undefined, undefined, 5, 'instance:grace-dispose');
    for (let i = 0; i < 100; i++) {
      const req = b.bridge.claimNextRequestForTransport('edit-instance:grace-dispose', 't2');
      if (req) { b.bridge.resolveRequest(req.requestId, { success: true, testId: 'g-b' }); break; }
      await new Promise((r) => setTimeout(r, 5));
    }
    await pendingB;
    expect(stops).toEqual(['instance:grace-timer']);
    await b.tools.dispose();
    expect(stops).toEqual(['instance:grace-timer', 'instance:grace-dispose']);
  });
});
