import { BridgeService, RoutingFailure } from '../bridge-service.js';
import { normalizeToolResult } from '../mcp-runtime.js';
import { RobloxStudioTools, buildWaitProbe } from '../tools/index.js';
import { StudioHttpClient } from '../tools/studio-client.js';
import { StudioInstanceManager } from '../studio-instance-manager.js';

type Reply = Record<string, unknown>;
type Handler = (endpoint: string, data: { code?: string }) => Reply | Promise<Reply>;

const parse = (result: { content: Array<{ type: string; text?: string }> }) => JSON.parse(result.content[0].text ?? '{}');
const isProbe = (code: string | undefined) => code?.startsWith('local __mcp_thread') === true;
const firstLine = (code: string | undefined) => code?.split('\n')[0] ?? '';
// What the Studio plugin sends back when the payload fails to load: no output array.
const loadFailure = (error: string): Reply => ({ bridge: 'ok', ok: false, error });
// A runtime error caught by the plugin's xpcall wrapper always carries output.
const runtimeError = (error: string): Reply => ({ bridge: 'ok', ok: false, error, output: [] });

// A solo playtest: edit, server and client-1 peers of one Studio process.
function setup(handler: Handler) {
  const bridge = new BridgeService();
  for (const role of ['edit', 'server', 'client-1']) {
    const peerId = `peer:${role}`;
    const registered = bridge.registerPeer({
      peerId, transportPeerId: peerId, instanceId: 'instance:solo', role,
      placeId: 1, placeName: 'Place', dataModelName: 'Place', isRunning: role !== 'edit',
    });
    if (!registered.ok) throw new Error(registered.error.message);
  }
  const request = jest.spyOn(StudioHttpClient.prototype, 'request')
    .mockImplementation((async (endpoint: string, data: { code?: string }) => handler(endpoint, data)) as never);
  return { bridge, request, tools: new RobloxStudioTools(bridge) };
}

describe('buildWaitProbe', () => {
  test('returns an expression and keeps the caller text on line 1', () => {
    const probe = buildWaitProbe('workspace:GetAttribute("Ready")');
    expect(firstLine(probe)).toBe('local __mcp_thread = coroutine.create(function() return (workspace:GetAttribute("Ready")');
    expect(probe).toContain('return (if __mcp_value then "T" else "F") .. __mcp_shown');
  });

  test('keeps text that mentions return as an expression', () => {
    expect(firstLine(buildWaitProbe('workspace:GetAttribute("return") == 2 -- return early')))
      .toBe('local __mcp_thread = coroutine.create(function() return (workspace:GetAttribute("return") == 2 -- return early');
  });

  test('runs the block form with its own return unchanged', () => {
    expect(firstLine(buildWaitProbe('local n = #workspace:GetChildren() return n > 3', 'block')))
      .toBe('local __mcp_thread = coroutine.create(function() local n = #workspace:GetChildren() return n > 3');
  });

  test('cancels a condition that yields and raises a clear error', () => {
    const probe = buildWaitProbe('workspace:WaitForChild("Map")');
    expect(probe).toContain('local __mcp_ok, __mcp_value = coroutine.resume(__mcp_thread)');
    expect(probe).toContain('if coroutine.status(__mcp_thread) ~= "dead" then\n\ttask.cancel(__mcp_thread)\n\terror("wait_until must not yield');
  });
});

describe('eval_*_runtime wait_until', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(StudioInstanceManager.prototype, 'pendingLaunches').mockResolvedValue([]);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('runs code once, then returns as soon as the server condition flips', async () => {
    let polls = 0;
    const { tools, request } = setup((_endpoint, data) => isProbe(data.code)
      ? { bridge: 'ok', ok: true, result: ++polls < 3 ? 'Ffalse' : 'Ttrue', output: [] }
      : { bridge: 'ok', ok: true, result: 'nil', output: ['scheduled'] });
    const pending = tools.evalServerRuntime('task.delay(1, flip)', 'instance:solo', undefined, { wait_until: 'workspace:GetAttribute("flip")', poll_ms: 100 });
    await jest.advanceTimersByTimeAsync(500);
    expect(parse(await pending)).toMatchObject({ satisfied: true, value: 'true', polls: 3, code_result: 'nil', code_output: ['scheduled'] });
    expect(request.mock.calls.map(([, , peer]) => peer)).toEqual(['peer:server', 'peer:server', 'peer:server', 'peer:server']);
  });

  test('polls a client and reports the last value on timeout', async () => {
    const { tools, request } = setup(() => ({ bridge: 'ok', ok: true, result: 'F3', output: [] }));
    const pending = tools.evalClientRuntime(undefined, undefined, 'instance:solo', undefined, { wait_until: '#game.Players:GetPlayers() > 3', timeout_s: 1, poll_ms: 250 });
    await jest.advanceTimersByTimeAsync(1500);
    expect(parse(await pending)).toMatchObject({
      satisfied: false, value: '3', error: 'wait_until timed out after 1s: the condition never became truthy.',
    });
    expect(request.mock.calls.every(([, , peer]) => peer === 'peer:client-1')).toBe(true);
  });

  test.each([
    [runtimeError('attempt to index nil with \'Value\'')],
    [runtimeError('Workspace.__MCPEvalPayload:1: Expected \':\' not \'.\' calling member function FindFirstChild')],
    [loadFailure('ModuleScript Source set failed: busy')],
  ])('treats %j as not yet true and keeps polling', async (reply) => {
    let polls = 0;
    const { tools } = setup(() => (++polls === 1 ? reply : { bridge: 'ok', ok: true, result: 'T5', output: [] }));
    const pending = tools.evalServerRuntime(undefined, 'instance:solo', undefined, { wait_until: 'workspace.Score.Value', timeout_s: 5, poll_ms: 50 });
    await jest.advanceTimersByTimeAsync(100);
    expect(parse(await pending)).toMatchObject({ satisfied: true, value: '5', polls: 2 });
  });

  test('does not poll when code fails', async () => {
    const { tools, request } = setup(() => ({ bridge: 'ok', ok: false, error: 'boom' }));
    const body = parse(await tools.evalServerRuntime('error("boom")', 'instance:solo', undefined, { wait_until: 'true' }));
    expect(body).toMatchObject({ satisfied: false, polls: 0, error: expect.stringContaining('code failed') });
    expect(request).toHaveBeenCalledTimes(1);
  });

  test.each([
    [loadFailure('user_code:1: Expected identifier, got \')\''), 'wait_until does not compile'],
    [loadFailure('user_code:1: Malformed string; did you forget to finish it?'), 'wait_until does not compile'],
    [loadFailure('user_code:1: Cannot use \'...\' outside of a vararg function'), 'wait_until does not compile'],
    [loadFailure('Requested module experienced an error while loading'), 'wait_until does not compile'],
    // Fallback for a reply without the plugin's eval shape.
    [{ error: 'user_code:1: String literal contains malformed escape sequence' }, 'wait_until does not compile'],
    [{ bridge: 'missing', error: 'eval_*_runtime requires a running playtest.' }, 'The playtest stopped while waiting'],
    [runtimeError('wait_until must not yield: it called something that waits\nuser_code:1'), 'wait_until must not yield'],
  ])('stops early on %j', async (reply, error) => {
    const { tools, request } = setup(() => reply);
    const pending = tools.evalServerRuntime(undefined, 'instance:solo', undefined, { wait_until: 'x ==' });
    await jest.advanceTimersByTimeAsync(0);
    expect(parse(await pending)).toMatchObject({ satisfied: false, polls: 1, error: expect.stringContaining(error) });
    expect(request).toHaveBeenCalledTimes(1);
  });

  test('switches to the block form once when only the block compiles, and keeps it', async () => {
    let blockPolls = 0;
    const { tools, request } = setup((_endpoint, data) => firstLine(data.code).includes('return (local')
      ? loadFailure('user_code:1: Expected identifier when parsing expression, got \'local\'')
      : { bridge: 'ok', ok: true, result: ++blockPolls < 2 ? 'F2' : 'T3', output: [] });
    const pending = tools.evalServerRuntime(undefined, 'instance:solo', undefined, { wait_until: 'local n = #workspace:GetChildren() return n > 2', timeout_s: 5, poll_ms: 50 });
    await jest.advanceTimersByTimeAsync(100);
    expect(parse(await pending)).toMatchObject({ satisfied: true, value: '3', polls: 3 });
    expect(request.mock.calls.map(([, data]) => firstLine((data as { code: string }).code).includes('return (local')))
      .toEqual([true, false, false]);
  });

  test('keeps the expression form when it compiles, even if the text says return', async () => {
    const { tools, request } = setup(() => ({ bridge: 'ok', ok: true, result: 'Ttrue', output: [] }));
    const pending = tools.evalServerRuntime(undefined, 'instance:solo', undefined, { wait_until: '(function() return workspace:GetAttribute("return") end)() == 2' });
    await jest.advanceTimersByTimeAsync(0);
    expect(parse(await pending)).toMatchObject({ satisfied: true, polls: 1 });
    expect(firstLine((request.mock.calls[0][1] as { code: string }).code)).toContain('function() return ((function() return');
  });

  test('reports a compile error when neither form compiles', async () => {
    const { tools, request } = setup(() => loadFailure('user_code:1: Expected \'end\''));
    const pending = tools.evalServerRuntime(undefined, 'instance:solo', undefined, { wait_until: 'if x then return 1' });
    await jest.advanceTimersByTimeAsync(0);
    expect(parse(await pending)).toMatchObject({ satisfied: false, polls: 2, error: expect.stringContaining('wait_until does not compile') });
    expect(request).toHaveBeenCalledTimes(2);
  });

  test('stops when the runtime peer disconnects', async () => {
    const { tools, bridge } = setup(() => {
      bridge.unregisterPeer('peer:client-1');
      return { bridge: 'ok', ok: true, result: 'Fnil', output: [] };
    });
    const pending = tools.evalClientRuntime(undefined, undefined, 'instance:solo', undefined, { wait_until: 'false', timeout_s: 5, poll_ms: 50 });
    await jest.advanceTimersByTimeAsync(200);
    expect(parse(await pending)).toMatchObject({ satisfied: false, polls: 2, value: 'nil', error: expect.stringContaining('client-1 peer is gone') });
  });

  test('rethrows a routing failure before any probe reached a peer', async () => {
    const { tools, request } = setup(() => ({ bridge: 'ok', ok: true, result: 'Ttrue', output: [] }));
    await expect(tools.evalServerRuntime(undefined, 'instance:elsewhere', undefined, { wait_until: 'true' })).rejects.toBeInstanceOf(RoutingFailure);
    await expect(tools.evalClientRuntime(undefined, 'client-2', 'instance:solo', undefined, { wait_until: 'true' })).rejects.toBeInstanceOf(RoutingFailure);
    expect(request).not.toHaveBeenCalled();
  });

  test('stops polling when the caller cancels, passing the signal to each probe', async () => {
    const { tools, request } = setup(() => ({ bridge: 'ok', ok: true, result: 'Ffalse', output: [] }));
    const controller = new AbortController();
    const pending = tools.evalServerRuntime(undefined, 'instance:solo', undefined, { wait_until: 'false', poll_ms: 1000 }, controller.signal);
    const cancelled = expect(pending).rejects.toThrow('caller went away');
    await jest.advanceTimersByTimeAsync(1500);
    controller.abort(new Error('caller went away'));
    await cancelled;
    expect(request).toHaveBeenCalledTimes(2);
    // Each probe gets the wait's own signal, which follows the caller's while it waits.
    const probeSignal = request.mock.calls[0][4];
    expect(probeSignal).toBeInstanceOf(AbortSignal);
    expect(request.mock.calls.every((call) => call[4] === probeSignal)).toBe(true);
    expect((probeSignal as AbortSignal).reason).toBe(controller.signal.reason);
  });

  test('spreads long waits so one wait sends at most 120 probes', async () => {
    // The whole wait fits one response here; this client allows long calls.
    jest.replaceProperty(process, 'env', { ...process.env, ROBLOX_STUDIO_MCP_RESPONSE_BUDGET_MS: '400000' });
    const { tools, request } = setup(() => ({ bridge: 'ok', ok: true, result: 'Ffalse', output: [] }));
    const pending = tools.evalServerRuntime(undefined, 'instance:solo', undefined, { wait_until: 'false', timeout_s: 300, poll_ms: 50 });
    await jest.advanceTimersByTimeAsync(300_000);
    expect(parse(await pending)).toMatchObject({ satisfied: false, polls: 120 });
    expect(request).toHaveBeenCalledTimes(120);
  });

  test('rejects a call with neither code nor wait_until', async () => {
    const { tools } = setup(() => ({}));
    await expect(tools.evalServerRuntime(undefined, 'instance:solo')).rejects.toThrow('eval_server_runtime requires code or wait_until');
  });

  test.each([
    [{ wait_until: '  ' }, /wait_until must be a non-empty/],
    [{ wait_until: 'true', timeout_s: 301 }, /timeout_s must be a number above 0 and at most 300/],
    [{ wait_until: 'true', poll_ms: 10 }, /poll_ms must be an integer from 50 to 10000/],
  ])('rejects %j', async (wait, error) => {
    const { tools, request } = setup(() => ({}));
    await expect(tools.evalServerRuntime(undefined, 'instance:solo', undefined, wait)).rejects.toThrow(error);
    expect(request).not.toHaveBeenCalled();
  });

  test('a wait past the response budget returns pending; repeats join it and get_request_status returns the result', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, ROBLOX_STUDIO_MCP_RESPONSE_BUDGET_MS: '1000' });
    let flipped = false;
    const { tools } = setup(() => ({ bridge: 'ok', ok: true, result: flipped ? 'Ttrue' : 'Ffalse' }));
    const wait = { wait_until: 'workspace:GetAttribute("flip")', timeout_s: 30 };

    const first = tools.evalServerRuntime(undefined, 'instance:solo', undefined, wait);
    await jest.advanceTimersByTimeAsync(1000);
    const pending = parse(await first);
    expect(pending).toMatchObject({ state: 'pending', tool: 'eval_server_runtime', action: 'wait_until', requestId: expect.stringMatching(/^eval_server_runtime-/) });

    const repeat = tools.evalServerRuntime(undefined, 'instance:solo', undefined, wait);
    await jest.advanceTimersByTimeAsync(1000);
    expect(parse(await repeat)).toMatchObject({ state: 'pending', requestId: pending.requestId, joinedRunningCall: true });

    flipped = true;
    const status = tools.getRequestStatus(pending.requestId, 5000);
    await jest.advanceTimersByTimeAsync(500);
    const result = await status;
    expect(result.content).toHaveLength(1);
    expect(parse(result)).toMatchObject({ requestId: pending.requestId, state: 'settled', outcome: 'result', result: { satisfied: true, value: 'true' } });
    expect(normalizeToolResult(result, 'modern').isError).toBeUndefined();
  });

  // Issue #190: over HTTP the transport closes right after sending the pending
  // answer and aborts the request's signal; the reported-running work goes on.
  test('a wait that answered pending keeps running when its caller\'s signal aborts afterwards', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, ROBLOX_STUDIO_MCP_RESPONSE_BUDGET_MS: '1000' });
    let flipped = false;
    const { tools } = setup(() => ({ bridge: 'ok', ok: true, result: flipped ? 'Ttrue' : 'Ffalse' }));
    const caller = new AbortController();

    const first = tools.evalServerRuntime(undefined, 'instance:solo', undefined, { wait_until: 'workspace:GetAttribute("flip")', timeout_s: 30 }, caller.signal);
    await jest.advanceTimersByTimeAsync(1000);
    const pending = parse(await first);
    expect(pending).toMatchObject({ state: 'pending' });
    caller.abort(new Error('Connection closed'));

    flipped = true;
    const status = tools.getRequestStatus(pending.requestId, 5000);
    await jest.advanceTimersByTimeAsync(500);
    expect(parse(await status)).toMatchObject({ state: 'settled', outcome: 'result', result: { satisfied: true } });
  });

  test('a call that names client-1 does not join a running wait that omitted target', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, ROBLOX_STUDIO_MCP_RESPONSE_BUDGET_MS: '1000' });
    const { tools } = setup(() => ({ bridge: 'ok', ok: true, result: 'Ffalse' }));
    const wait = { wait_until: 'false', timeout_s: 30 };

    const omitted = tools.evalClientRuntime(undefined, undefined, 'instance:solo', undefined, wait);
    await jest.advanceTimersByTimeAsync(1000);
    const first = parse(await omitted);
    const named = tools.evalClientRuntime(undefined, 'client-1', 'instance:solo', undefined, wait);
    await jest.advanceTimersByTimeAsync(1000);
    const second = parse(await named);

    expect(first).toMatchObject({ state: 'pending' });
    expect(second).toMatchObject({ state: 'pending' });
    expect(second.joinedRunningCall).toBeUndefined();
    expect(second.requestId).not.toBe(first.requestId);
  });

  test('a get_request_status wait is capped by the response budget', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, ROBLOX_STUDIO_MCP_RESPONSE_BUDGET_MS: '1000' });
    const { tools } = setup(() => ({ bridge: 'ok', ok: true, result: 'Ffalse' }));
    const first = tools.evalServerRuntime(undefined, 'instance:solo', undefined, { wait_until: 'false', timeout_s: 30 });
    await jest.advanceTimersByTimeAsync(1000);
    const { requestId } = parse(await first);

    let settled = false;
    const status = tools.getRequestStatus(requestId, 20_000).finally(() => { settled = true; });
    await jest.advanceTimersByTimeAsync(1000);
    expect(settled).toBe(true);
    const body = parse(await status);
    expect(body).toMatchObject({ requestId, state: 'pending', waitCappedMs: 1000 });
    expect(body.next).toContain('wait_ms up to 1000');
  });

  test('eval_client_runtime with timeout_s=60 passes 65s to bridge (60s after client reserve), returns pending at budget, and delivers the value via get_request_status', async () => {
    const delayed = Promise.withResolvers<Reply>();
    const { tools, request } = setup(() => delayed.promise);
    const caller = new AbortController();

    const first = tools.evalClientRuntime('task.wait(35); return "done"', undefined, 'instance:solo', 'op-long-client', { timeout_s: 60 }, caller.signal);
    await jest.advanceTimersByTimeAsync(25_000);
    const pending = parse(await first);
    expect(pending).toMatchObject({
      state: 'pending',
      tool: 'eval_client_runtime',
      action: 'eval',
      requestId: expect.stringMatching(/^eval_client_runtime-/),
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][2]).toBe('peer:client-1');
    expect(request.mock.calls[0][3]).toBe(65_000);
    expect(request.mock.calls[0][5]).toBe('op-long-client');

    // Caller disconnecting after receiving pending must not cancel the running script.
    caller.abort(new Error('Connection closed'));

    const status = tools.getRequestStatus(pending.requestId, 25_000);
    await jest.advanceTimersByTimeAsync(10_000);
    delayed.resolve({ bridge: 'ok', ok: true, result: '"done"', output: ['finished'] });
    const settled = await status;
    expect(parse(settled)).toMatchObject({
      requestId: pending.requestId,
      state: 'settled',
      outcome: 'result',
      result: { bridge: 'ok', ok: true, result: '"done"', output: ['finished'] },
    });
    expect(normalizeToolResult(settled, 'modern').isError).toBeUndefined();
  });

  test('eval_client_runtime with timeout_s=60 returns directly when response budget allows it', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, ROBLOX_STUDIO_MCP_RESPONSE_BUDGET_MS: '60000' });
    const delayed = Promise.withResolvers<Reply>();
    const { tools, request } = setup(() => delayed.promise);

    const call = tools.evalClientRuntime('task.wait(35); return 42', undefined, 'instance:solo', undefined, { timeout_s: 60 });
    await jest.advanceTimersByTimeAsync(35_000);
    delayed.resolve({ bridge: 'ok', ok: true, result: '42', output: [] });
    expect(parse(await call)).toEqual({ bridge: 'ok', ok: true, result: '42', output: [] });
    expect(request.mock.calls[0][3]).toBe(65_000);
  });

  test('eval_server_runtime with timeout_s=60 passes 60s to bridge, returns pending at budget, and delivers the value via get_request_status', async () => {
    const delayed = Promise.withResolvers<Reply>();
    const { tools, request } = setup(() => delayed.promise);

    const first = tools.evalServerRuntime('task.wait(35); return "srv"', 'instance:solo', undefined, { timeout_s: 60 });
    await jest.advanceTimersByTimeAsync(25_000);
    const pending = parse(await first);
    expect(pending).toMatchObject({ state: 'pending', tool: 'eval_server_runtime', action: 'eval' });
    expect(request.mock.calls[0][2]).toBe('peer:server');
    expect(request.mock.calls[0][3]).toBe(60_000);

    const status = tools.getRequestStatus(pending.requestId, 25_000);
    await jest.advanceTimersByTimeAsync(10_000);
    delayed.resolve({ bridge: 'ok', ok: true, result: '"srv"', output: [] });
    const settled = await status;
    expect(parse(settled)).toMatchObject({
      requestId: pending.requestId,
      state: 'settled',
      outcome: 'result',
      result: { bridge: 'ok', ok: true, result: '"srv"', output: [] },
    });
    expect(normalizeToolResult(settled, 'modern').isError).toBeUndefined();
  });

  test('a long eval_client_runtime that genuinely times out past timeout_s still reports the timeout error', async () => {
    const delayed = Promise.withResolvers<Reply>();
    const { tools } = setup(() => delayed.promise);

    const first = tools.evalClientRuntime('task.wait(90)', undefined, 'instance:solo', undefined, { timeout_s: 60 });
    await jest.advanceTimersByTimeAsync(25_000);
    const pending = parse(await first);
    expect(pending).toMatchObject({ state: 'pending' });

    const status = tools.getRequestStatus(pending.requestId, 25_000);
    delayed.resolve({ success: false, error: 'client_broker_timeout', message: 'client-1 did not answer /api/eval-runtime within 60.0s.' });
    const settled = await status;
    expect(parse(settled)).toMatchObject({
      requestId: pending.requestId,
      state: 'settled',
      outcome: 'result',
      result: { success: false, error: 'client_broker_timeout' },
    });
    expect(normalizeToolResult(settled, 'modern').isError).toBe(true);
  });

  test('eval_client_runtime with code and wait_until also passes timeout_s to the initial code call', async () => {
    const { tools, request } = setup((_endpoint, data) => isProbe(data.code)
      ? { bridge: 'ok', ok: true, result: 'Ttrue', output: [] }
      : { bridge: 'ok', ok: true, result: 'ok', output: [] });

    const call = tools.evalClientRuntime('task.wait(30)', undefined, 'instance:solo', undefined, { wait_until: 'true', timeout_s: 60 });
    await jest.advanceTimersByTimeAsync(0);
    expect(parse(await call)).toMatchObject({ satisfied: true, code_result: 'ok' });
    expect(request.mock.calls[0][3]).toBe(65_000);
  });

  test('eval_client_runtime caps bridge timeout at 300000ms and rejects invalid timeout_s even without wait_until', async () => {
    const { tools, request } = setup(() => ({ bridge: 'ok', ok: true, result: '1', output: [] }));
    await tools.evalClientRuntime('return 1', undefined, 'instance:solo', undefined, { timeout_s: 300 });
    expect(request.mock.calls[0][3]).toBe(300_000);

    await expect(tools.evalClientRuntime('return 1', undefined, 'instance:solo', undefined, { timeout_s: 301 }))
      .rejects.toThrow(/timeout_s must be a number above 0 and at most 300/);
    await expect(tools.evalServerRuntime('return 1', 'instance:solo', undefined, { timeout_s: 0 }))
      .rejects.toThrow(/timeout_s must be a number above 0 and at most 300/);
  });

  test('end-to-end through BridgeService: client script settling at 35s delivers its value and server script past timeout_s still times out', async () => {
    const bridge = new BridgeService();
    bridge.registerPeer({
      peerId: 'peer:server', transportPeerId: 'peer:server', instanceId: 'instance:solo', role: 'server',
      placeId: 1, placeName: 'Place', dataModelName: 'Place', isRunning: true,
    });
    bridge.registerPeer({
      peerId: 'peer:client-1', transportPeerId: 'peer:server', instanceId: 'instance:solo', role: 'client-1',
      placeId: 1, placeName: 'Place', dataModelName: 'Place', isRunning: true,
    });
    const tools = new RobloxStudioTools(bridge);

    // Client script with timeout_s=60 gets 65000ms on the wire (60s after ClientBroker's 5s reserve)
    // and survives past both 25s (response budget) and 30s (default bridge timeout).
    const clientCall = tools.evalClientRuntime('task.wait(35); return 99', undefined, 'instance:solo', undefined, { timeout_s: 60 });
    await Promise.resolve();
    const clientClaim = bridge.claimNextRequestForTransport('peer:server', 'socket-1');
    expect(clientClaim).not.toBeNull();
    expect(clientClaim!.remainingMs).toBe(65_000);

    await jest.advanceTimersByTimeAsync(25_000);
    const clientPending = parse(await clientCall);
    expect(clientPending).toMatchObject({ state: 'pending', tool: 'eval_client_runtime', action: 'eval' });

    const clientStatus = tools.getRequestStatus(clientPending.requestId, 25_000);
    await jest.advanceTimersByTimeAsync(10_000);
    bridge.settleTransportResponse('peer:server', clientClaim!.requestId, { bridge: 'ok', ok: true, result: '99', output: [] }, undefined, 'success');
    const clientSettled = await clientStatus;
    expect(parse(clientSettled)).toMatchObject({
      requestId: clientPending.requestId,
      state: 'settled',
      outcome: 'result',
      result: { bridge: 'ok', ok: true, result: '99', output: [] },
    });
    expect(normalizeToolResult(clientSettled, 'modern').isError).toBeUndefined();

    // Server script with timeout_s=40 that never answers times out at 40s (not 30s).
    const serverCall = tools.evalServerRuntime('task.wait(90)', 'instance:solo', undefined, { timeout_s: 40 });
    await Promise.resolve();
    const serverClaim = bridge.claimNextRequestForTransport('peer:server', 'socket-1');
    expect(serverClaim).not.toBeNull();
    expect(serverClaim!.remainingMs).toBe(40_000);

    await jest.advanceTimersByTimeAsync(25_000);
    const serverPending = parse(await serverCall);
    expect(serverPending).toMatchObject({ state: 'pending', tool: 'eval_server_runtime', action: 'eval' });

    const serverStatus = tools.getRequestStatus(serverPending.requestId, 25_000);
    await jest.advanceTimersByTimeAsync(10_000); // t=35s: still running (past old 30s default!)
    await jest.advanceTimersByTimeAsync(5_000);  // t=40s: real timeout fires
    const serverSettled = await serverStatus;
    expect(parse(serverSettled)).toMatchObject({
      requestId: serverPending.requestId,
      state: 'settled',
      outcome: 'error',
      error: 'request_timeout',
    });
    expect(normalizeToolResult(serverSettled, 'modern').isError).toBe(true);
  });
});

describe('playtest lifecycle response budget', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(StudioInstanceManager.prototype, 'pendingLaunches').mockResolvedValue([]);
    jest.replaceProperty(process, 'env', { ...process.env, ROBLOX_STUDIO_MCP_RESPONSE_BUDGET_MS: '1000' });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('a slow solo_playtest stop returns pending, a repeat joins it without a second stop, and the status returns the result', async () => {
    const stop = Promise.withResolvers<Reply>();
    const { bridge, tools, request } = setup((endpoint) => endpoint === '/api/stop-playtest' ? stop.promise : {});

    const first = tools.soloPlaytest('stop', undefined, undefined, 'instance:solo');
    await jest.advanceTimersByTimeAsync(1000);
    const pending = parse(await first);
    expect(pending).toMatchObject({ state: 'pending', tool: 'solo_playtest', action: 'stop', requestId: expect.stringMatching(/^solo_playtest-/) });

    const repeat = tools.soloPlaytest('stop', undefined, undefined, 'instance:solo');
    await jest.advanceTimersByTimeAsync(1000);
    expect(parse(await repeat)).toMatchObject({ state: 'pending', requestId: pending.requestId, joinedRunningCall: true });
    expect(request.mock.calls.filter(([endpoint]) => endpoint === '/api/stop-playtest')).toHaveLength(1);

    bridge.unregisterPeer('peer:server');
    bridge.unregisterPeer('peer:client-1');
    stop.resolve({ success: true });
    const status = tools.getRequestStatus(pending.requestId, 5000);
    await jest.advanceTimersByTimeAsync(1000);
    const result = await status;
    expect(parse(result)).toMatchObject({ requestId: pending.requestId, state: 'settled', outcome: 'result', tool: 'solo_playtest', action: 'stop' });
    expect(parse(result).result).toEqual({ success: true, action: 'stop', message: 'Playtest stopped.' });
  });

  test('a multiplayer_playtest start past the budget returns pending and its result is collectable', async () => {
    const start = Promise.withResolvers<{ content: Array<{ type: string; text: string }> }>();
    const { tools } = setup(() => ({}));
    const startSpy = jest.spyOn(tools, 'multiplayerTestStart').mockReturnValue(start.promise);

    const first = tools.multiplayerPlaytest('start', 2, undefined, undefined, undefined, undefined, 'instance:solo');
    await jest.advanceTimersByTimeAsync(1000);
    const pending = parse(await first);
    expect(pending).toMatchObject({ state: 'pending', tool: 'multiplayer_playtest', action: 'start', requestId: expect.stringMatching(/^multiplayer_playtest-/) });

    start.resolve({ content: [{ type: 'text', text: JSON.stringify({ success: true, ready: true, multiplayerGroupId: 'group-1', roles: ['server', 'client-1', 'client-2'] }) }] });
    const result = await tools.getRequestStatus(pending.requestId, 1000);
    expect(parse(result)).toMatchObject({
      requestId: pending.requestId,
      state: 'settled',
      outcome: 'result',
      result: { success: true, action: 'start', multiplayerGroupId: 'group-1' },
    });
    expect(normalizeToolResult(result, 'modern').isError).toBeUndefined();
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  test('a collected failed result reads as an error, as the direct result would', async () => {
    const start = Promise.withResolvers<{ content: Array<{ type: string; text: string }> }>();
    const { tools } = setup(() => ({}));
    jest.spyOn(tools, 'multiplayerTestStart').mockReturnValue(start.promise);

    const first = tools.multiplayerPlaytest('start', 2, undefined, undefined, undefined, undefined, 'instance:solo');
    await jest.advanceTimersByTimeAsync(1000);
    const { requestId } = parse(await first);

    start.resolve({ content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'studio_refused', message: 'No.' }) }] });
    const result = await tools.getRequestStatus(requestId, 1000);
    expect(parse(result)).toMatchObject({ state: 'settled', outcome: 'result', result: { success: false, error: 'studio_refused' } });
    const normalized = normalizeToolResult(result, 'modern');
    expect(normalized.isError).toBe(true);
    expect(normalized.structuredContent).toMatchObject({ requestId, result: { success: false } });
  });

  test('a collected thrown error reads as an error', async () => {
    const start = Promise.withResolvers<{ content: Array<{ type: string; text: string }> }>();
    const { tools } = setup(() => ({}));
    jest.spyOn(tools, 'multiplayerTestStart').mockReturnValue(start.promise);

    const first = tools.multiplayerPlaytest('start', 2, undefined, undefined, undefined, undefined, 'instance:solo');
    await jest.advanceTimersByTimeAsync(1000);
    const { requestId } = parse(await first);

    jest.spyOn(console, 'error').mockImplementation(() => {});
    start.reject(new Error('Studio went away'));
    const result = await tools.getRequestStatus(requestId, 1000);
    expect(result.content).toHaveLength(1);
    expect(parse(result)).toMatchObject({ requestId, state: 'settled', outcome: 'error', error: 'tool_failed', message: 'Studio went away' });
    expect(normalizeToolResult(result, 'modern').isError).toBe(true);
  });
});
