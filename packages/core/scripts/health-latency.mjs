// Run after building packages/core. Uses loopback and a private, deliberately
// busy registry. The process adapter never launches or inspects Studio.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeService } from '../dist/bridge-service.js';
import { createHttpServer } from '../dist/http-server.js';
import { RobloxStudioTools } from '../dist/tools/index.js';
import { StudioInstanceManager } from '../dist/studio-instance-manager.js';

const registryDir = mkdtempSync(join(tmpdir(), 'health-bench-'));
const lock = join(registryDir, '.lock');
mkdirSync(lock);
const bridge = new BridgeService();
const tools = new RobloxStudioTools(bridge);
tools.instanceManager = new StudioInstanceManager({
  registryDir,
  processAdapter: {
    currentBootId: () => 'bench',
    observeStudioProcesses: () => ({ status: 'ok', observedAt: Date.now(), processes: [] }),
  },
});
const server = createHttpServer(tools, bridge, new Set(['manage_instance'])).listen(0, '127.0.0.1');
try {
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  let completed = false;
  const status = fetch(base + '/mcp/manage_instance', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'status' }),
  }).finally(() => { completed = true; });
  await delay(25);
  const elapsed = [];
  for (let i = 0; i < 150; i++) {
    const start = performance.now();
    const response = await fetch(base + '/health', {
      signal: AbortSignal.timeout(2000), headers: { connection: 'close' },
    });
    elapsed.push(performance.now() - start);
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    await delay(5);
  }
  assert.equal(completed, false, 'registry lock no longer blocked the request');
  rmSync(lock, { recursive: true });
  const result = await status;
  assert.equal(result.status, 200);
  await result.arrayBuffer();
  elapsed.sort((a, b) => a - b);
  const ms = q => Number(elapsed[Math.ceil(elapsed.length * q) - 1].toFixed(2));
  console.log(JSON.stringify({ requests: elapsed.length, medianMs: ms(.5), p95Ms: ms(.95),
    maxMs: ms(1), atLeast100ms: elapsed.filter(t => t >= 100).length }));
} finally {
  rmSync(lock, { recursive: true, force: true });
  await new Promise(resolve => server.close(resolve));
  await tools.dispose();
  rmSync(registryDir, { recursive: true, force: true });
}
