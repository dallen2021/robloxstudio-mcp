import { BridgeService } from '../bridge-service.js';
import type { MacosBackgroundAdapter } from '../macos-playtest-background.js';
import { RobloxStudioTools as Tools } from '../tools/index.js';

const activeTools = new Set<Tools>();

// Prevent unrelated unit tests on macOS from spawning host /bin/ps or osascript
// during multiplayer_playtest start; macOS background tests inject their own adapter.
const NOOP_MACOS_BACKGROUND_ADAPTER: MacosBackgroundAdapter = {
  platform: 'linux',
  async listProcesses() { return []; },
  async preflight() { return { axTrusted: true, frontPid: null, apps: {} }; },
  async startWatcher() {
    return { async stop() { return { hiddenPids: [], focusRestored: 0, userSwitchedApp: false }; } };
  },
};

export class RobloxStudioTools extends Tools {
  constructor(bridge: BridgeService) {
    super(bridge);
    (this as unknown as { macosBackgroundAdapter?: MacosBackgroundAdapter }).macosBackgroundAdapter = NOOP_MACOS_BACKGROUND_ADAPTER;
    activeTools.add(this);
  }
}

afterEach(async () => {
  // Registry lock retries must finish before Jest restores the environment.
  jest.useRealTimers();
  await Promise.all([...activeTools].map(tools => tools.dispose()));
  activeTools.clear();
});
