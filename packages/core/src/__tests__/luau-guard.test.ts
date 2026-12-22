import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BridgeService } from '../bridge-service.js';
import { loadPluginModule, luaString, repositoryRoot } from './luau-vm.js';
import { RobloxStudioTools } from './test-tools.js';

// LuauExec.remapPayloadLines passes a replacement function to string.gsub;
// luau-vm's minimal luaString.gsub only expands string replacements.
const luauStringWithCallbackGsub = {
  ...luaString,
  gsub(text: string, pattern: string, replacement: string | ((...args: string[]) => string)): [string, number] {
    if (typeof replacement === 'string') return luaString.gsub(text, pattern, replacement);
    const regexSource = pattern
      .replace(/%d/g, '[0-9]')
      .replace(/%w/g, '[A-Za-z0-9]')
      .replace(/%\./g, '\\.')
      .replace(/%\[/g, '\\[')
      .replace(/%\]/g, '\\]')
      .replace(/%([^%])/g, '\\$1');
    let count = 0;
    const out = text.replace(new RegExp(regexSource, 'g'), (...args: unknown[]) => {
      count++;
      const captures = args.slice(1, -2).map((c) => String(c ?? ''));
      return replacement(...captures);
    });
    return [out, count];
  },
};

interface LuauGuardModule {
  GUARD_CHECK_SNIPPET: string;
  instrumentLuau(source: string, snippet?: string): { ok: true; code: string; insertions: number } | { ok: false; reason: string };
}

interface LuauExecModule {
  DEFAULT_MAX_RUN_SECONDS: number;
  DEFAULT_MAX_UNYIELDABLE_SECONDS: number;
  DEFAULT_SLICE_SECONDS: number;
  MAX_ALLOWED_RUN_SECONDS: number;
  WRAPPER_LINE_OFFSET: number;
  buildWrapper(code: string, payloadInstanceName?: string, options?: {
    maxRunSeconds?: number;
    sliceSeconds?: number;
    maxUnyieldableSeconds?: number;
  }): string;
  countLines(s: string): number;
  execute(code: string, options?: {
    maxRunSeconds?: number;
    sliceSeconds?: number;
    maxUnyieldableSeconds?: number;
  }): {
    success: boolean;
    returnValue?: string;
    output?: string[];
    error?: string;
    message?: string;
    guardWarning?: string;
  };
  remapPayloadLines(s: string, userLines: number, payloadInstanceName?: string): string;
}

function findLuneBinary(): string | undefined {
  const candidates = [
    process.env.LUNE_BIN,
    path.join(os.homedir(), '.rokit', 'bin', 'lune'),
    path.join(os.homedir(), '.aftman', 'bin', 'lune'),
    'lune',
  ].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    if (candidate === 'lune' || fs.existsSync(candidate)) {
      try {
        execFileSync(candidate, ['--version'], { stdio: 'ignore', timeout: 5_000 });
        return candidate;
      } catch {
        // try next
      }
    }
  }
  return undefined;
}

// Runs a wrapped LuauExec chunk inside real Lune with Roblox-compatible shims
// (task, game:GetService("LogService"), Enum.MessageType, loadstring, etc.).
function runWrappedInLune(
  luneBin: string,
  wrappedChunk: string,
): { ok: boolean; value: unknown; output: string[]; elapsedMs: number } {
  const harness = `
local task = require("@lune/task")
local serde = require("@lune/serde")
local luau = require("@lune/luau")

local Enum = { MessageType = { MessageError = 3 } }
local game = {
  GetService = function(_, name)
    if name == "LogService" then
      return { GetLogHistory = function() return {} end }
    end
    return {}
  end,
}
local function typeof_shim(v) return type(v) end
local env = setmetatable({
  task = task,
  game = game,
  Enum = Enum,
  typeof = typeof_shim,
  print = function(...) end,
  warn = function(...) end,
  require = require,
}, { __index = _G })

local source = ${JSON.stringify(wrappedChunk)}
local fn = luau.load(source, { debugName = 'Workspace.__MCPExecLuauPayload', environment = env })
local t0 = os.clock()
local res = fn()
local elapsedMs = (os.clock() - t0) * 1000
print(serde.encode("json", {
  ok = res.ok,
  value = res.value,
  output = res.output,
  elapsedMs = elapsedMs,
}))
`;
  const stdout = execFileSync(luneBin, ['run', '-'], {
    input: harness,
    encoding: 'utf8',
    timeout: 15_000,
  });
  const lastLine = stdout.trim().split('\n').pop() ?? '';
  return JSON.parse(lastLine) as { ok: boolean; value: unknown; output: string[]; elapsedMs: number };
}

describe('LuauGuard rewriter and LuauExec runaway guard', () => {
  let guard: LuauGuardModule;
  let execMod: LuauExecModule;

  beforeAll(async () => {
    guard = await loadPluginModule<LuauGuardModule>('studio-plugin/src/modules/LuauGuard.ts');
    execMod = await loadPluginModule<LuauExecModule>('studio-plugin/src/modules/LuauExec.ts', {
      string: luauStringWithCallbackGsub,
      game: {
        GetService: (name: string) => (name === 'HttpService'
          ? { JSONEncode: (v: unknown) => JSON.stringify(v) }
          : { GetLogHistory: () => [] }),
      },
      tonumber: (v: string) => {
        const n = Number(v);
        return Number.isNaN(n) ? undefined : n;
      },
      loadstring: () => [undefined, 'loadstring mock'],
    });
  });

  test('WRAPPER_LINE_OFFSET matches the exact number of lines before user code', () => {
    const sentinel = '__SENTINEL_LINE_1__';
    const wrapped = execMod.buildWrapper(sentinel);
    const lines = wrapped.split('\n');
    const sentinelIndex = lines.findIndex((line) => line.includes(sentinel));
    expect(sentinelIndex).toBe(execMod.WRAPPER_LINE_OFFSET);
  });

  test('preserves line counts and ignores strings, long strings, comments, and directives', () => {
    const cases = [
      `--!strict\n-- while true do end\nlocal s = "while true do end"\nreturn s`,
      `--!native\n--!optimize 2\nlocal a = 'repeat until false'\nlocal b = [[function() while true do end end]]\nreturn a .. b`,
      `--[==[ while true do end ]=] function f() end ]==]\nlocal s = [=[ for i = 1, 10 do end ]] ]=]\nreturn s`,
      `local s = "escaped \\" while true do end \\z\n  for i = 1, 2 do end"\nreturn s`,
      `local s = \`plain while true do end \\{for i=1,2 do end} \\u{41} repeat until false\`\nreturn s`,
      `--[not a long comment while true do end\nlocal x = 1\nreturn x`,
      `do\n  local bare = 1\nend\nreturn 1`,
    ];
    for (const src of cases) {
      const res = guard.instrumentLuau(src);
      expect(res).toEqual({ ok: true, code: src, insertions: 0 });
      if (res.ok) {
        expect(execMod.countLines(res.code)).toBe(execMod.countLines(src));
      }
    }
  });

  test('instruments loops, functions, interpolated expressions, types, generics, if-expressions, and attributes without adding lines', () => {
    const cases: Array<{ name: string; src: string; expectedInsertions: number }> = [
      { name: 'one-line while', src: 'while true do end', expectedInsertions: 1 },
      { name: 'one-line repeat', src: 'repeat until false', expectedInsertions: 1 },
      { name: 'numeric for with type', src: 'for i: number = 1, 10, 2 do print(i) end', expectedInsertions: 1 },
      { name: 'generic for with function type', src: 'for k: string, v: (number) -> () in pairs(t) do continue end', expectedInsertions: 1 },
      { name: 'repeat with local in until and continue', src: 'repeat\n  local x = 1\n  if x == 0 then continue end\nuntil x == 1', expectedInsertions: 1 },
      { name: 'interpolated string with nested function and loop', src: 'local s = `sum={(function() local n = 0; for i = 1, 5 do n += i end; return n end)()}`', expectedInsertions: 2 },
      { name: 'nested interpolated strings and table braces', src: 'local s = `a {`b {({ k = (function() return 1 end)() }).k}`}`', expectedInsertions: 1 },
      { name: 'if-expression inside while condition', src: 'while if a then b else c do break end', expectedInsertions: 1 },
      { name: 'nested if-expressions and if-statements', src: 'local f = if a then function() if b then return 1 end return 2 end elseif c then function() return if d then 3 else 4 end else function() return 5 end', expectedInsertions: 3 },
      { name: 'anonymous function with do block inside while condition', src: 'while function() if a then do local y = 1 end end end do break end', expectedInsertions: 2 },
      { name: 'generic function with union, optional, and typeof return type', src: 'local function f<T = typeof(1 < 2), U...>(x: T, ...: U...): | T | number?\n  return x\nend', expectedInsertions: 1 },
      { name: 'chained function return type followed by parenthesized call', src: 'function f(): (a: number) -> () (g)() end', expectedInsertions: 1 },
      { name: 'variadic and generic pack return types', src: 'function a(): ...number return 1, 2 end\nfunction b<T...>(): T... return ... end', expectedInsertions: 2 },
      { name: 'attributes @native and @[deprecated]', src: '@native local function f(x: number): number return x + 1 end\n@[native, deprecated { use = "f" }] function g() return 2 end', expectedInsertions: 2 },
      { name: 'compile-time type function skipped, runtime function after type value instrumented', src: 'type function MyType(t) return t end\nlocal t = type\nfunction runtimeFn() return t end', expectedInsertions: 1 },
    ];

    for (const tc of cases) {
      const res = guard.instrumentLuau(tc.src);
      expect({ name: tc.name, ok: res.ok, insertions: res.ok ? res.insertions : -1, reason: res.ok ? undefined : res.reason }).toEqual({
        name: tc.name,
        ok: true,
        insertions: tc.expectedInsertions,
        reason: undefined,
      });
      if (res.ok) {
        expect(execMod.countLines(res.code)).toBe(execMod.countLines(tc.src));
      }
    }
  });

  test('fails rewrite cleanly on malformed syntax without crashing', () => {
    for (const bad of [
      'local s = "unterminated',
      'local s = [[unterminated',
      'local s = `unterminated ${1}',
      'while true do',
      'function f( return 1 end',
      'end',
    ]) {
      const res = guard.instrumentLuau(bad);
      expect(res.ok).toBe(false);
    }
  });

  test('LuauExec falls back to original code with guardWarning when rewritten code fails to compile', async () => {
    const compiledSources: string[] = [];
    const execWithMockCompile = await loadPluginModule<LuauExecModule>('studio-plugin/src/modules/LuauExec.ts', {
      string: luauStringWithCallbackGsub,
      game: {
        GetService: (name: string) => (name === 'HttpService'
          ? { JSONEncode: (v: unknown) => JSON.stringify(v) }
          : { GetLogHistory: () => [] }),
      },
      tonumber: (v: string) => {
        const n = Number(v);
        return Number.isNaN(n) ? undefined : n;
      },
      loadstring: (source: string) => {
        compiledSources.push(source);
        // Simulate rewritten source failing to compile while original succeeds.
        if (source.includes('__mcp_guard_c -= 1')) {
          return [undefined, '[string "x"]:177: simulated rewrite compile failure'];
        }
        return [() => ({ ok: true, value: 42, output: [] }), undefined];
      },
    });

    const result = execWithMockCompile.execute('while false do end\nreturn 42');
    expect(compiledSources).toHaveLength(2);
    expect(result.success).toBe(true);
    expect(result.returnValue).toBe('42');
    expect(result.guardWarning).toMatch(/Runaway guard skipped: rewritten code failed to compile/);
    expect(result.message).toContain('Runaway guard skipped');
  });

  test('LuauExec surfaces original compile error without guardWarning when user syntax is invalid', async () => {
    const execWithSyntaxErr = await loadPluginModule<LuauExecModule>('studio-plugin/src/modules/LuauExec.ts', {
      string: luauStringWithCallbackGsub,
      game: {
        GetService: (name: string) => (name === 'HttpService'
          ? { JSONEncode: (v: unknown) => JSON.stringify(v) }
          : { GetLogHistory: () => [] }),
      },
      tonumber: (v: string) => {
        const n = Number(v);
        return Number.isNaN(n) ? undefined : n;
      },
      loadstring: () => [undefined, `[string "x"]:${execMod.WRAPPER_LINE_OFFSET + 1}: Expected expression`],
    });

    const result = execWithSyntaxErr.execute('local x = 1 +');
    expect(result.success).toBe(false);
    expect(result.guardWarning).toBeUndefined();
    expect(result.error).toContain('user_code:1: Expected expression');
  });

  test('LuauExec abort result makes timeout_s and no-rollback warning visible in both error and message', async () => {
    const execWithAbort = await loadPluginModule<LuauExecModule>('studio-plugin/src/modules/LuauExec.ts', {
      string: luauStringWithCallbackGsub,
      game: {
        GetService: (name: string) => (name === 'HttpService'
          ? { JSONEncode: (v: unknown) => JSON.stringify(v) }
          : { GetLogHistory: () => [] }),
      },
      tonumber: (v: string) => {
        const n = Number(v);
        return Number.isNaN(n) ? undefined : n;
      },
      loadstring: () => [
        () => ({
          ok: false,
          value: 'Execution aborted by runaway guard: exceeded 20.00s running time limit. Pass timeout_s (up to 300) to execute_luau for a legitimately long job. Edits made before the stop are not rolled back.',
          output: ['partial edit applied'],
          abortedByGuard: true,
        }),
        undefined,
      ],
    });

    const result = execWithAbort.execute('while true do end');
    expect(result.success).toBe(false);
    expect(result.error).toContain('timeout_s (up to 300)');
    expect(result.error).toContain('Edits made before the stop are not rolled back.');
    expect(result.message).toContain('edits made before the stop are not rolled back');
    expect(result.output).toEqual(['partial edit applied']);
  });

  test('execute_luau forwards optional timeout_s and raises bridge timeout when needed', async () => {
    const bridge = new BridgeService();
    bridge.registerPeer({
      peerId: 'edit-peer',
      transportPeerId: 'edit-peer',
      instanceId: 'instance:exec',
      role: 'edit',
      placeName: 'TestPlace',
    });
    const tools = new RobloxStudioTools(bridge);

    const calls: Array<{ data: unknown; timeoutMs?: number }> = [];
    const origSend = bridge.sendRequest.bind(bridge);
    jest.spyOn(bridge, 'sendRequest').mockImplementation(async (endpoint, data, targetPeerId, timeoutMs, signal, operationId) => {
      calls.push({ data, timeoutMs });
      if (endpoint === '/api/execute-luau') {
        return { success: true, returnValue: 'ok', output: [], message: 'Code executed successfully' };
      }
      return origSend(endpoint, data, targetPeerId, timeoutMs, signal, operationId);
    });

    await tools.executeLuau('return 1', 'edit', 'instance:exec');
    expect(calls[0]).toEqual({ data: { code: 'return 1' }, timeoutMs: undefined });

    await tools.executeLuau('return 2', 'edit', 'instance:exec', undefined, 5);
    expect(calls[1]).toEqual({ data: { code: 'return 2', timeout_s: 5 }, timeoutMs: 30_000 });

    await tools.executeLuau('return 3', 'edit', 'instance:exec', undefined, 60);
    expect(calls[2]).toEqual({ data: { code: 'return 3', timeout_s: 60 }, timeoutMs: 70_000 });

    await expect(tools.executeLuau('return 1', 'edit', 'instance:exec', undefined, 0)).rejects.toThrow(/timeout_s/);
    await expect(tools.executeLuau('return 1', 'edit', 'instance:exec', undefined, 301)).rejects.toThrow(/timeout_s/);
    await expect(tools.executeLuau('return 1', 'edit', 'instance:exec', undefined, Number.NaN)).rejects.toThrow(/timeout_s/);
  });

  describe('real Luau VM execution (Lune)', () => {
    const luneBin = findLuneBinary();
    const luneTest = luneBin ? test : test.skip;

    luneTest('compiled studio-plugin LuauGuard + LuauExec runs normal code, preserves output and line numbers', () => {
      const code = [
        '--!strict',
        'local sum = 0',
        'for i: number = 1, 10 do',
        '  if i % 2 == 0 then continue end',
        '  sum += i',
        'end',
        'local function fmt<T>(label: string, v: T): string',
        '  return `{label}={if type(v) == "number" then v else 0}`',
        'end',
        'print(fmt("sum", sum))',
        'return sum',
      ].join('\n');
      const inst = guard.instrumentLuau(code);
      expect(inst.ok).toBe(true);
      if (!inst.ok) return;
      const wrapped = execMod.buildWrapper(inst.code);
      const res = runWrappedInLune(luneBin!, wrapped);
      expect(res.ok).toBe(true);
      expect(res.value).toBe(25);
      expect(res.output).toEqual(['sum=25']);
    });

    luneTest('preserves exact user-relative line numbers on runtime errors', () => {
      const code = [
        'local function helper()',
        '  local x = 1',
        '  error("boom on line 3")',
        'end',
        'local function outer()',
        '  helper()',
        'end',
        'outer()',
      ].join('\n');
      const inst = guard.instrumentLuau(code);
      expect(inst.ok).toBe(true);
      if (!inst.ok) return;
      const res = runWrappedInLune(luneBin!, execMod.buildWrapper(inst.code));
      expect(res.ok).toBe(false);
      expect(String(res.value)).toContain('user_code:3');
      expect(String(res.value)).toContain('user_code:6');
      expect(String(res.value)).not.toContain('__mcp_');
    });

    luneTest('stops infinite while loop, yields cooperatively, and prevents pcall/xpcall from swallowing stop', () => {
      const cases = [
        'while true do end',
        'repeat until false',
        'while true do pcall(function() while true do end end) end',
        'xpcall(function() while true do end end, function(e) return e end)\nreturn "swallowed"',
        'local function rec() return rec() end\nwhile true do pcall(rec) end',
      ];
      for (const src of cases) {
        const inst = guard.instrumentLuau(src);
        expect(inst.ok).toBe(true);
        if (!inst.ok) continue;
        const wrapped = execMod.buildWrapper(inst.code, undefined, {
          maxRunSeconds: 0.18,
          sliceSeconds: 0.04,
          maxUnyieldableSeconds: 0.15,
        });
        const res = runWrappedInLune(luneBin!, wrapped);
        expect(res.ok).toBe(false);
        expect(String(res.value)).toMatch(/Execution aborted by runaway guard/);
        expect(String(res.value)).toContain('timeout_s (up to 300)');
        expect(String(res.value)).toContain('Edits made before the stop are not rolled back.');
        expect(res.elapsedMs).toBeLessThan(2_500);
      }
    });

    luneTest('counts running time only: legitimate long yielding loops are not killed', () => {
      const code = [
        'local count = 0',
        'for i = 1, 6 do',
        '  count += i',
        '  task.wait(0.06)',
        'end',
        'return count',
      ].join('\n');
      const inst = guard.instrumentLuau(code);
      expect(inst.ok).toBe(true);
      if (!inst.ok) return;
      // Wall time is ~0.36s (> 0.18s maxRunSeconds), but CPU running time is < 0.01s.
      const wrapped = execMod.buildWrapper(inst.code, undefined, {
        maxRunSeconds: 0.18,
        sliceSeconds: 0.05,
        maxUnyieldableSeconds: 0.15,
      });
      const res = runWrappedInLune(luneBin!, wrapped);
      expect(res.ok).toBe(true);
      expect(res.value).toBe(21);
      expect(res.elapsedMs).toBeGreaterThanOrEqual(300);
    });

    luneTest('aborts non-yieldable runaways (table.sort, __index metamethod, user coroutine) without yield errors', () => {
      const cases = [
        'local t = {3, 1, 2}\ntable.sort(t, function(a, b) while true do end return a < b end)',
        'local o = setmetatable({}, { __index = function() while true do end end })\nreturn o.x',
        'local co = coroutine.create(function() while true do end end)\nlocal ok, err = coroutine.resume(co)\nif not ok then error(err, 0) end',
      ];
      for (const src of cases) {
        const inst = guard.instrumentLuau(src);
        expect(inst.ok).toBe(true);
        if (!inst.ok) continue;
        const wrapped = execMod.buildWrapper(inst.code, undefined, {
          maxRunSeconds: 5,
          sliceSeconds: 0.04,
          maxUnyieldableSeconds: 0.12,
        });
        const res = runWrappedInLune(luneBin!, wrapped);
        expect(res.ok).toBe(false);
        expect(String(res.value)).toContain('non-yieldable running time limit');
        expect(String(res.value)).toContain('timeout_s (up to 300)');
        expect(String(res.value)).toContain('Edits made before the stop are not rolled back.');
        expect(String(res.value)).not.toContain('attempt to yield');
        expect(res.elapsedMs).toBeLessThan(1_500);
      }
    });

    luneTest('preserves normal user coroutine resume/yield protocol and table.sort behavior', () => {
      const code = [
        'local co = coroutine.create(function()',
        '  for i = 1, 5 do coroutine.yield(i * 10) end',
        '  return "done"',
        'end)',
        'local out = {}',
        'for i = 1, 5 do',
        '  local ok, v = coroutine.resume(co)',
        '  assert(ok)',
        '  table.insert(out, v)',
        'end',
        'local ok, last = coroutine.resume(co)',
        'assert(ok and last == "done")',
        'local arr = {5, 2, 9, 1, 4}',
        'table.sort(arr, function(a, b) return a < b end)',
        'return table.concat(out, ",") .. "|" .. table.concat(arr, ",")',
      ].join('\n');
      const inst = guard.instrumentLuau(code);
      expect(inst.ok).toBe(true);
      if (!inst.ok) return;
      const res = runWrappedInLune(luneBin!, execMod.buildWrapper(inst.code));
      expect(res.ok).toBe(true);
      expect(res.value).toBe('10,20,30,40,50|1,2,4,5,9');
    });

    luneTest('compiled LuauGuard.luau itself runs identically in Lune', () => {
      const compiledGuardPath = path.join(repositoryRoot(), 'studio-plugin', 'out', 'modules', 'LuauGuard.luau');
      if (!fs.existsSync(compiledGuardPath)) return;
      const script = `
local fs = require("@lune/fs")
local luau = require("@lune/luau")
local serde = require("@lune/serde")
local guard = luau.load(fs.readFile(${JSON.stringify(compiledGuardPath)}))()
local src = "local function f<T>(x: T): T?\\n  for i = 1, 3 do end\\n  return x\\nend"
local res = guard.instrumentLuau(src)
print(serde.encode("json", res))
`;
      const out = execFileSync(luneBin!, ['run', '-'], { input: script, encoding: 'utf8', timeout: 5_000 });
      const parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as { ok: boolean; insertions: number };
      expect(parsed.ok).toBe(true);
      expect(parsed.insertions).toBe(2);
    });

    luneTest('executes complex Luau syntax (attributes, generics, unions, interpolations, if-expressions, repeat/continue) accurately in Lune', () => {
      const code = [
        '--!strict',
        '--[==[ while true do end ]==]',
        '@native local function id<T>(x: T): T',
        '  return x',
        'end',
        'local function pick(flag: boolean): number | string',
        '  return if flag then 10 else "no"',
        'end',
        'local function packRet(): (number, number)',
        '  return 3, 4',
        'end',
        'local function fnRet(): (a: number) -> ()',
        '  return function(a: number) end',
        'end',
        'local acc = 0',
        'local n = 0',
        'repeat',
        '  n += 1',
        '  if n == 2 then continue end',
        '  acc += n',
        'until n >= 4',
        'local t = { a = 1, b = 2 }',
        'local keys = 0',
        'for k: string, v: number in pairs(t) do keys += v end',
        'local raw = [=[ while true do end ]=]',
        'local interp = `\\u{41}\\{ok}:{(function() local s = 0; for i = 1, 3 do s += i end; return s end)()}:{if acc == 8 then "yes" else "no"}`',
        'local x, y = packRet()',
        'fnRet()(1)',
        'return `{id(pick(true))}|{acc}|{keys}|{x + y}|{#raw}|{interp}`',
      ].join('\n');
      const inst = guard.instrumentLuau(code);
      expect(inst.ok).toBe(true);
      if (!inst.ok) return;
      expect(execMod.countLines(inst.code)).toBe(execMod.countLines(code));
      const res = runWrappedInLune(luneBin!, execMod.buildWrapper(inst.code));
      expect(res.ok).toBe(true);
      expect(res.value).toBe('10|8|3|7|19|A{ok}:6:yes');
    });

    luneTest('yields cooperatively on long CPU work so sibling tasks run, while fast scripts stay atomic', () => {
      // 1. Fast loop (< sliceSeconds) must NOT yield before finishing.
      const fastCode = [
        'local siblingRan = false',
        'task.defer(function() siblingRan = true end)',
        'local s = 0',
        'for i = 1, 5000 do s += i end',
        'return siblingRan',
      ].join('\n');
      const fastInst = guard.instrumentLuau(fastCode);
      expect(fastInst.ok).toBe(true);
      if (!fastInst.ok) return;
      const fastRes = runWrappedInLune(luneBin!, execMod.buildWrapper(fastInst.code, undefined, {
        maxRunSeconds: 5,
        sliceSeconds: 0.2,
      }));
      expect(fastRes.ok).toBe(true);
      expect(fastRes.value).toBe(false);

      // 2. Long CPU loop (> sliceSeconds) MUST yield so sibling tasks can run (responsiveness).
      const longCode = [
        'local ticks = 0',
        'local stop = false',
        'task.spawn(function()',
        '  while not stop do ticks += 1; task.wait(0.01) end',
        'end)',
        'local t0 = os.clock()',
        'local s = 0',
        'while os.clock() - t0 < 0.14 do s += 1 end',
        'stop = true',
        'return ticks > 0',
      ].join('\n');
      const longInst = guard.instrumentLuau(longCode);
      expect(longInst.ok).toBe(true);
      if (!longInst.ok) return;
      const longRes = runWrappedInLune(luneBin!, execMod.buildWrapper(longInst.code, undefined, {
        maxRunSeconds: 2,
        sliceSeconds: 0.03,
      }));
      expect(longRes.ok).toBe(true);
      expect(longRes.value).toBe(true);
    });

    luneTest('adaptive stride catches slow loop bodies that run very few iterations', () => {
      // Only 10 iterations, each burning ~35ms -> total ~350ms > 0.15s maxRunSeconds.
      // A fixed 4096-iteration stride would miss this completely; adaptive stride catches it.
      const code = [
        'local function burn(dt)',
        '  local t0 = os.clock()',
        '  local x = 0',
        '  while os.clock() - t0 < dt do x += 1 end',
        '  return x',
        'end',
        'for i = 1, 10 do burn(0.04) end',
        'return "done"',
      ].join('\n');
      const inst = guard.instrumentLuau(code);
      expect(inst.ok).toBe(true);
      if (!inst.ok) return;
      const res = runWrappedInLune(luneBin!, execMod.buildWrapper(inst.code, undefined, {
        maxRunSeconds: 0.15,
        sliceSeconds: 0.04,
      }));
      expect(res.ok).toBe(false);
      expect(String(res.value)).toMatch(/Execution aborted by runaway guard/);
    });

    luneTest('post-return callbacks have no cumulative budget: repeated small callbacks survive well past maxRunSeconds', () => {
      // Root chunk returns a Heartbeat-style callback and spawns a background
      // yielding loop; both run well past the 0.1s cumulative root budget.
      const code = [
        'local spawnTicks = 0',
        'local spawnDone = false',
        'task.spawn(function()',
        '  for i = 1, 18 do',
        '    local t0 = os.clock()',
        '    local x = 0',
        '    while os.clock() - t0 < 0.008 do x += 1 end',
        '    spawnTicks += 1',
        '    task.wait(0.005)',
        '  end',
        '  spawnDone = true',
        'end)',
        'local cbTicks = 0',
        'local function onHeartbeat()',
        '  local t0 = os.clock()',
        '  local x = 0',
        '  while os.clock() - t0 < 0.008 do x += 1 end',
        '  cbTicks += 1',
        '  return cbTicks',
        'end',
        'return { onHeartbeat = onHeartbeat, status = function() return spawnTicks, spawnDone, cbTicks end }',
      ].join('\n');
      const inst = guard.instrumentLuau(code);
      expect(inst.ok).toBe(true);
      if (!inst.ok) return;
      const wrapped = execMod.buildWrapper(inst.code, undefined, {
        maxRunSeconds: 0.1,
        sliceSeconds: 0.03,
        // Per callback, in real time: roomy, so a busy machine that pauses one
        // 8 ms callback does not trip it. The budget under test is maxRunSeconds.
        maxUnyieldableSeconds: 1,
      });

      const driver = `
local task = require("@lune/task")
local serde = require("@lune/serde")
local luau = require("@lune/luau")
local env = setmetatable({
  task = task,
  game = { GetService = function() return { GetLogHistory = function() return {} end } end },
  Enum = { MessageType = { MessageError = 3 } },
  typeof = type,
  print = function() end,
  warn = function() end,
  require = require,
}, { __index = _G })
local fn = luau.load(${JSON.stringify(wrapped)}, { debugName = 'Workspace.__MCPExecLuauPayload', environment = env })
local res = fn()
assert(res.ok == true, "root chunk should succeed")
local api = res.value
-- Call onHeartbeat 20 times after return (~0.16s cumulative CPU > 0.1s budget).
for i = 1, 20 do
  local ok, val = pcall(api.onHeartbeat)
  assert(ok, "heartbeat #" .. tostring(i) .. " failed: " .. tostring(val))
  task.wait(0.005)
end
-- Wait for the spawned loop (~0.144s cumulative CPU > 0.1s budget) to finish.
local deadline = os.clock() + 3
while os.clock() < deadline do
  local _, done = api.status()
  if done then break end
  task.wait(0.01)
end
local spawnTicks, spawnDone, cbTicks = api.status()
print(serde.encode("json", { spawnTicks = spawnTicks, spawnDone = spawnDone, cbTicks = cbTicks }))
`;
      const out = execFileSync(luneBin!, ['run', '-'], { input: driver, encoding: 'utf8', timeout: 10_000 });
      const parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as {
        spawnTicks: number;
        spawnDone: boolean;
        cbTicks: number;
      };
      expect(parsed).toEqual({ spawnTicks: 18, spawnDone: true, cbTicks: 20 });
    });

    luneTest('post-return endless loop in a callback is stopped (even with pcall) without poisoning later callbacks', () => {
      const code = [
        'local function endless()',
        '  while true do end',
        'end',
        'local function endlessWithPcall()',
        '  while true do',
        '    pcall(function() while true do end end)',
        '  end',
        'end',
        'local function healthy(x)',
        '  local s = 0',
        '  for i = 1, x do s += i end',
        '  return s',
        'end',
        'return { endless = endless, endlessWithPcall = endlessWithPcall, healthy = healthy }',
      ].join('\n');
      const inst = guard.instrumentLuau(code);
      expect(inst.ok).toBe(true);
      if (!inst.ok) return;
      const wrapped = execMod.buildWrapper(inst.code, undefined, {
        maxRunSeconds: 0.1,
        sliceSeconds: 0.04,
        maxUnyieldableSeconds: 0.08,
      });

      const driver = `
local task = require("@lune/task")
local serde = require("@lune/serde")
local luau = require("@lune/luau")
local env = setmetatable({
  task = task,
  game = { GetService = function() return { GetLogHistory = function() return {} end } end },
  Enum = { MessageType = { MessageError = 3 } },
  typeof = type,
  print = function() end,
  warn = function() end,
  require = require,
}, { __index = _G })
local fn = luau.load(${JSON.stringify(wrapped)}, { debugName = 'Workspace.__MCPExecLuauPayload', environment = env })
local res = fn()
assert(res.ok == true)
local api = res.value

-- Helper: run callback on its own coroutine like Roblox's signal/task scheduler does.
local function runScheduled(cb, ...)
  local co = coroutine.create(cb)
  return coroutine.resume(co, ...)
end

-- 1. Endless callback after return trips continuous limit.
local ok1, err1 = runScheduled(api.endless)
-- 2. Same-frame next callback (before task.wait/canary) still runs cleanly!
local ok2, val2 = runScheduled(api.healthy, 5)
-- 3. Endless callback wrapped in pcall cannot swallow the stop within that resumption.
local ok3, err3 = runScheduled(api.endlessWithPcall)
-- 4. Next-frame callback after task.wait() also runs cleanly!
task.wait(0.01)
local ok4, val4 = runScheduled(api.healthy, 10)

print(serde.encode("json", {
  ok1 = ok1, err1 = tostring(err1),
  ok2 = ok2, val2 = val2,
  ok3 = ok3, err3 = tostring(err3),
  ok4 = ok4, val4 = val4,
}))
`;
      const out = execFileSync(luneBin!, ['run', '-'], { input: driver, encoding: 'utf8', timeout: 10_000 });
      const parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as {
        ok1: boolean; err1: string;
        ok2: boolean; val2: number;
        ok3: boolean; err3: string;
        ok4: boolean; val4: number;
      };
      expect(parsed.ok1).toBe(false);
      expect(parsed.err1).toContain('continuous non-yielding time limit');
      expect(parsed.err1).toContain('Edits made before the stop are not rolled back.');
      expect(parsed.ok2).toBe(true);
      expect(parsed.val2).toBe(15);
      expect(parsed.ok3).toBe(false);
      expect(parsed.err3).toContain('continuous non-yielding time limit');
      expect(parsed.ok4).toBe(true);
      expect(parsed.val4).toBe(55);
    });
  });
});
