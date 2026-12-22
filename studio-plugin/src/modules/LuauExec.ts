/* eslint-disable */
// Shared execute_luau machinery for edit/server (MetadataHandlers.executeLuau)
// and the play-client peer (ClientBroker.handleExecuteLuau). Four things this
// module owns:
//
//   1. Runaway-script guard (LuauGuard): instruments every loop body and
//      runtime function body with a zero-newline check that yields briefly
//      when continuous CPU time exceeds a slice (keeping Studio responsive)
//      and aborts with a clear error once running time exceeds the budget
//      (or well before Studio's 10s script timeout when non-yieldable).
//      Once tripped, pcall/xpcall cannot swallow the stop. If rewriting fails
//      or rewritten code fails to compile while the original compiles, the
//      original runs unchanged and the result reports the warning.
//
//   2. The IIFE wrapper that captures print/warn, wraps require() so nested
//      ModuleScript load failures can recover the real LogService diagnostic,
//      runs user code in xpcall, and always returns { ok, value, output } so
//      the ModuleScript itself always returns exactly one value.
//
//   3. The loadstring-then-ModuleScript-require fallback, with the parse-error
//      recovery hack that pulls the real diagnostic from LogService.
//
//   4. Return-value formatting: tables get HttpService:JSONEncode'd so the
//      caller sees `{"x":1,"y":2}` instead of `table: 0xaddr`; primitives
//      pass through tostring.

import LuauGuard from "./LuauGuard";

const HttpService = game.GetService("HttpService");
const LogService = game.GetService("LogService");

interface WrapperResult {
	ok?: boolean;
	value?: unknown;
	output?: defined;
}

interface ExecuteOptions {
	maxRunSeconds?: number;
	sliceSeconds?: number;
	maxUnyieldableSeconds?: number;
}

interface ExecuteResult {
	success: boolean;
	returnValue?: string;
	output?: string[];
	error?: string;
	message?: string;
	guardWarning?: string;
}

const PAYLOAD_INSTANCE_NAME = "__MCPExecLuauPayload";
const REQUIRE_GENERIC_ERROR = "Requested module experienced an error while loading";

// Default CPU running-time limit (seconds). BridgeService's request timeout is
// 30s; 20s of running time (~21.5s wall time on a tight busy loop including
// cooperative yields) stops runaways cleanly with a guard error well before
// the bridge or ClientBroker request deadline expires.
const DEFAULT_MAX_RUN_SECONDS = 20;
const MAX_ALLOWED_RUN_SECONDS = 300;
// Continuous running time before yielding one frame when yieldable.
// 200ms lets ordinary bulk edits and single-step playtest scripts finish
// atomically without yielding, while keeping Studio responsive on long loops.
const DEFAULT_SLICE_SECONDS = 0.2;
// Continuous non-yieldable running time before aborting (e.g. inside
// table.sort comparators, metamethods, or user coroutines). Well below
// Studio's default 10s ScriptTimeout dialog threshold.
const DEFAULT_MAX_UNYIELDABLE_SECONDS = 4;

// Number of lines the wrapper emits BEFORE the first line of user code.
// Used both inside the wrapper (Luau __mcp_LINE_OFFSET) and on the TS side
// (remapPayloadLines, for compile errors recovered from LogService) so user
// code errors report user-relative line numbers instead of wrapper lines.
// Keep in sync with buildWrapper below (verified by unit tests).
const WRAPPER_LINE_OFFSET = 176;

function clampPositive(value: number | undefined, fallback: number, ceiling: number): number {
	if (value === undefined || value !== value || value <= 0 || value === math.huge) {
		return fallback;
	}
	return math.min(ceiling, value);
}

// Count source lines so the wrapper can filter traceback frames that fall
// outside the user code range (the wrapper's own preamble/postamble lines).
function countLines(s: string): number {
	let n = 1;
	const size = s.size();
	for (let i = 1; i <= size; i++) {
		if (string.sub(s, i, i) === "\n") n++;
	}
	return n;
}

function luaPatternEscape(s: string): string {
	const [escaped] = string.gsub(s, "([^%w])", "%%%1");
	return escaped;
}

function buildWrapper(
	code: string,
	payloadInstanceName = PAYLOAD_INSTANCE_NAME,
	options?: ExecuteOptions,
): string {
	// If you reorder the prefix lines below, update WRAPPER_LINE_OFFSET to
	// match the number of lines emitted BEFORE the ${code} substitution.
	const userLines = countLines(code);
	const payloadPattern = luaPatternEscape(payloadInstanceName);
	const maxRun = clampPositive(options?.maxRunSeconds, DEFAULT_MAX_RUN_SECONDS, MAX_ALLOWED_RUN_SECONDS);
	const sliceSec = clampPositive(options?.sliceSeconds, DEFAULT_SLICE_SECONDS, maxRun);
	const maxUnyieldable = clampPositive(
		options?.maxUnyieldableSeconds,
		DEFAULT_MAX_UNYIELDABLE_SECONDS,
		maxRun,
	);
	return `return ((function()
\tlocal __mcp_traceback
\tlocal __mcp_remap
\tlocal __mcp_LINE_OFFSET = ${WRAPPER_LINE_OFFSET}
\tlocal __mcp_USER_LINES = ${userLines}
\tlocal __mcp_LogService = game:GetService("LogService")
\tlocal __mcp_REQUIRE_GENERIC = "${REQUIRE_GENERIC_ERROR}"
\tlocal __mcp_output = {}
\tlocal __mcp_real_print = print
\tlocal __mcp_real_warn = warn
\tlocal __mcp_real_require = require
\tlocal __mcp_clock = os.clock
\tlocal __mcp_error = error
\tlocal __mcp_max = math.max
\tlocal __mcp_min = math.min
\tlocal __mcp_floor = math.floor
\tlocal __mcp_format = string.format
\tlocal __mcp_running = coroutine.running
\tlocal __mcp_isyieldable = coroutine.isyieldable
\tlocal __mcp_task_wait = task and task.wait
\tlocal __mcp_task_defer = task and task.defer
\tlocal __mcp_root_thread = __mcp_running()
\tlocal __mcp_MAX_RUN = ${maxRun}
\tlocal __mcp_SLICE = ${sliceSec}
\tlocal __mcp_MAX_UNYIELDABLE = __mcp_min(__mcp_MAX_RUN, ${maxUnyieldable})
\tlocal __mcp_MAX_STRIDE = 8192
\tlocal __mcp_TARGET_DT = 0.005
\tlocal __mcp_stride = 1
\tlocal __mcp_guard_c = 1
\tlocal __mcp_run_time = 0
\tlocal __mcp_last_clock = __mcp_clock()
\tlocal __mcp_slice_start = __mcp_last_clock
\tlocal __mcp_yielded = false
\tlocal __mcp_armed = false
\tlocal __mcp_tripped = nil
\tlocal function __mcp_canary()
\t\t__mcp_armed = false
\t\tif not __mcp_yielded and not __mcp_tripped then
\t\t\t__mcp_run_time += __mcp_max(0, __mcp_clock() - __mcp_last_clock)
\t\t\t__mcp_yielded = true
\t\t\t__mcp_guard_c = 0
\t\tend
\tend
\tlocal function __mcp_arm()
\t\tif not __mcp_armed and __mcp_task_defer then
\t\t\t__mcp_armed = true
\t\t\t__mcp_task_defer(__mcp_canary)
\t\tend
\tend
\tlocal function __mcp_trip(reason)
\t\t__mcp_tripped = reason
\t\t__mcp_guard_c = 0
\t\t__mcp_error(reason, 0)
\tend
\tlocal function __mcp_guard_check()
\t\tif __mcp_tripped then
\t\t\t__mcp_guard_c = 0
\t\t\t__mcp_error(__mcp_tripped, 0)
\t\tend
\t\tlocal now = __mcp_clock()
\t\tif __mcp_yielded then
\t\t\t__mcp_yielded = false
\t\t\t__mcp_last_clock = now
\t\t\t__mcp_slice_start = now
\t\t\tif __mcp_run_time >= __mcp_MAX_RUN then
\t\t\t\t__mcp_trip(__mcp_format("Execution aborted by runaway guard: exceeded %.2fs running time limit", __mcp_MAX_RUN))
\t\t\tend
\t\t\t__mcp_stride = 1
\t\t\t__mcp_guard_c = 1
\t\t\t__mcp_arm()
\t\t\treturn
\t\tend
\t\tlocal dt = __mcp_max(0, now - __mcp_last_clock)
\t\t__mcp_run_time += dt
\t\t__mcp_last_clock = now
\t\tif __mcp_run_time >= __mcp_MAX_RUN then
\t\t\t__mcp_trip(__mcp_format("Execution aborted by runaway guard: exceeded %.2fs running time limit", __mcp_MAX_RUN))
\t\tend
\t\tlocal slice = now - __mcp_slice_start
\t\tif slice >= __mcp_SLICE then
\t\t\tlocal can_yield = __mcp_task_wait ~= nil and __mcp_running() == __mcp_root_thread and __mcp_isyieldable()
\t\t\tif can_yield then
\t\t\t\t__mcp_yielded = true
\t\t\t\t__mcp_task_wait()
\t\t\t\tlocal resumed = __mcp_clock()
\t\t\t\t__mcp_yielded = false
\t\t\t\t__mcp_last_clock = resumed
\t\t\t\t__mcp_slice_start = resumed
\t\t\t\t__mcp_stride = 1
\t\t\t\t__mcp_guard_c = 1
\t\t\t\t__mcp_arm()
\t\t\t\treturn
\t\t\telseif slice >= __mcp_MAX_UNYIELDABLE then
\t\t\t\t__mcp_trip(__mcp_format("Execution aborted by runaway guard: exceeded %.2fs non-yieldable running time limit", __mcp_MAX_UNYIELDABLE))
\t\t\tend
\t\tend
\t\tif dt < 0.0005 then
\t\t\t__mcp_stride = __mcp_min(__mcp_MAX_STRIDE, __mcp_stride * 4)
\t\telse
\t\t\t__mcp_stride = __mcp_max(1, __mcp_min(__mcp_MAX_STRIDE, __mcp_floor(__mcp_stride * (__mcp_TARGET_DT / dt))))
\t\tend
\t\t__mcp_guard_c = __mcp_stride
\tend
\tlocal print = function(...)
\t\t__mcp_real_print(...)
\t\tlocal args = {...}
\t\tlocal parts = table.create(#args)
\t\tfor i, a in ipairs(args) do parts[i] = tostring(a) end
\t\ttable.insert(__mcp_output, table.concat(parts, "\\t"))
\tend
\tlocal warn = function(...)
\t\t__mcp_real_warn(...)
\t\tlocal args = {...}
\t\tlocal parts = table.create(#args)
\t\tfor i, a in ipairs(args) do parts[i] = tostring(a) end
\t\ttable.insert(__mcp_output, "[warn] " .. table.concat(parts, "\\t"))
\tend
\tlocal function __mcp_is_stack_noise(msg)
\t\treturn msg == "Stack Begin" or msg == "Stack End" or string.sub(msg, 1, 8) == "Script '"
\tend
\tlocal function __mcp_is_actionable_require_log(entry)
\t\tif not entry or entry.messageType ~= Enum.MessageType.MessageError then return false end
\t\tlocal msg = tostring(entry.message)
\t\treturn msg ~= __mcp_REQUIRE_GENERIC and not __mcp_is_stack_noise(msg)
\tend
\tlocal function __mcp_entry_mentions_module(entry, module_path)
\t\tif not entry or not module_path or module_path == "" then return false end
\t\treturn string.find(tostring(entry.message), module_path, 1, true) ~= nil
\tend
\tlocal function __mcp_prior_module_error(hist, module_path)
\t\tif not module_path or module_path == "" then return nil end
\t\tfor i = #hist, 1, -1 do
\t\t\tlocal entry = hist[i]
\t\t\tif __mcp_entry_mentions_module(entry, module_path) then
\t\t\t\tif __mcp_is_actionable_require_log(entry) then
\t\t\t\t\treturn tostring(entry.message)
\t\t\t\tend
\t\t\t\tfor j = i - 1, math.max(1, i - 6), -1 do
\t\t\t\t\tlocal previous = hist[j]
\t\t\t\t\tif __mcp_is_actionable_require_log(previous) then
\t\t\t\t\t\treturn tostring(previous.message)
\t\t\t\t\tend
\t\t\t\tend
\t\t\tend
\t\tend
\t\treturn nil
\tend
\tlocal function __mcp_recover_require_error(err, history_start, module)
\t\tlocal err_msg = tostring(err)
\t\tif err_msg ~= __mcp_REQUIRE_GENERIC then return err_msg end
\t\tlocal module_path
\t\tif typeof(module) == "Instance" then
\t\t\tlocal ok_path, path = pcall(function()
\t\t\t\treturn module:GetFullName()
\t\t\tend)
\t\t\tif ok_path then module_path = path end
\t\tend
\t\ttask.wait(0.05)
\t\tlocal hist = __mcp_LogService:GetLogHistory()
\t\tfor i = #hist, history_start + 1, -1 do
\t\t\tlocal entry = hist[i]
\t\t\tif __mcp_is_actionable_require_log(entry) then
\t\t\t\treturn tostring(entry.message)
\t\t\tend
\t\tend
\t\tlocal prior = __mcp_prior_module_error(hist, module_path)
\t\tif prior then return prior end
\t\treturn err_msg
\tend
\tlocal function require(module)
\t\tlocal history_start = #__mcp_LogService:GetLogHistory()
\t\tlocal ok, value = pcall(__mcp_real_require, module)
\t\tif ok then return value end
\t\terror(__mcp_recover_require_error(value, history_start, module), 0)
\tend
\tlocal function __mcp_run()
${code}
\tend
\t__mcp_remap = function(s)
\t\t-- Two chunk-name formats can reference our payload:
\t\t--   * "Workspace.__MCPExecLuauPayload:N" — ModuleScript:require fallback path
\t\t--   * "[string \\"return ((function()...\\"]:N" — loadstring() (default in plugin)
\t\t-- Subtract LINE_OFFSET to get the user-relative number, then clamp.
\t\tlocal function __mcp_user_line(payload_n)
\t\t\tlocal user_n = payload_n - __mcp_LINE_OFFSET
\t\t\tif user_n < 1 then return "1" end
\t\t\tif user_n > __mcp_USER_LINES then return tostring(__mcp_USER_LINES) .. " (at end of input)" end
\t\t\treturn tostring(user_n)
\t\tend
\t\ts = string.gsub(s, "Workspace%.${payloadPattern}:(%d+)", function(num)
\t\t\tlocal n = tonumber(num)
\t\t\tif n then return "user_code:" .. __mcp_user_line(n) end
\t\t\treturn "user_code:" .. num
\t\tend)
\t\ts = string.gsub(s, "${payloadPattern}:(%d+)", function(num)
\t\t\tlocal n = tonumber(num)
\t\t\tif n then return "user_code:" .. __mcp_user_line(n) end
\t\t\treturn "user_code:" .. num
\t\tend)
\t\ts = string.gsub(s, '%[string "[^"]+"%]:(%d+)', function(num)
\t\t\tlocal n = tonumber(num)
\t\t\tif n then return "user_code:" .. __mcp_user_line(n) end
\t\t\treturn "user_code:" .. num
\t\tend)
\t\treturn s
\tend
\t__mcp_traceback = function(err)
\t\tlocal raw = debug.traceback(tostring(err), 2)
\t\tlocal kept = {}
\t\tfor line in string.gmatch(raw, "[^\\n]+") do
\t\t\tlocal num_str = string.match(line, "__MCPExecLuauPayload:(%d+)")
\t\t\t\tor string.match(line, '%[string "[^"]+"%]:(%d+)')
\t\t\tlocal n = num_str and tonumber(num_str)
\t\t\tline = (string.gsub(line, " in function '__mcp_run'", ""))
\t\t\tlocal skip = string.find(line, "MCPPlugin", 1, true)
\t\t\t\tor string.find(line, "__mcp_", 1, true)
\t\t\t\tor string.find(line, "in function 'xpcall'", 1, true)
\t\t\tif n and (n <= __mcp_LINE_OFFSET or n > __mcp_LINE_OFFSET + __mcp_USER_LINES) then
\t\t\t\tskip = true
\t\t\tend
\t\t\tif not skip then
\t\t\t\ttable.insert(kept, __mcp_remap(line))
\t\t\tend
\t\tend
\t\treturn table.concat(kept, "\\n")
\tend
\t__mcp_arm()
\tlocal ok, errOrValue = xpcall(__mcp_run, __mcp_traceback)
\tif __mcp_tripped then
\t\treturn { ok = false, value = __mcp_tripped, output = __mcp_output }
\tend
\treturn { ok = ok, value = errOrValue, output = __mcp_output }
end)())`;
}

// TS-side mirror of the Lua __mcp_remap. Used by runViaModuleScript when
// pulling the real compile-error diagnostic out of LogService — that error
// references the payload module's line number directly, and never passes
// through the IIFE's runtime wrapper.
function remapPayloadLines(s: string, userLines: number, payloadInstanceName = PAYLOAD_INSTANCE_NAME): string {
	const userLine = (payload: number): string => {
		const u = payload - WRAPPER_LINE_OFFSET;
		if (u < 1) return "1";
		if (u > userLines) return `${tostring(userLines)} (at end of input)`;
		return tostring(u);
	};
	const payloadPattern = luaPatternEscape(payloadInstanceName);
	let out = s;
	const [a] = string.gsub(out, `Workspace%.${payloadPattern}:(%d+)`, (num: string) => {
		const n = tonumber(num);
		if (n !== undefined) return `user_code:${userLine(n)}`;
		return `user_code:${num}`;
	});
	out = a;
	const [b] = string.gsub(out, `${payloadPattern}:(%d+)`, (num: string) => {
		const n = tonumber(num);
		if (n !== undefined) return `user_code:${userLine(n)}`;
		return `user_code:${num}`;
	});
	out = b;
	const [c] = string.gsub(out, '%[string "[^"]+"%]:(%d+)', (num: string) => {
		const n = tonumber(num);
		if (n !== undefined) return `user_code:${userLine(n)}`;
		return `user_code:${num}`;
	});
	return c;
}

function runViaModuleScript(wrapped: string, userLines: number): WrapperResult {
	const m = new Instance("ModuleScript");
	m.Name = PAYLOAD_INSTANCE_NAME;
	const [okSet, setErr] = pcall(() => {
		(m as unknown as { Source: string }).Source = wrapped;
	});
	if (!okSet) {
		m.Destroy();
		error(`ModuleScript Source set failed: ${tostring(setErr)}`, 0);
	}
	m.Parent = game.GetService("Workspace");
	const [okReq, reqResult] = pcall(() => require(m));
	m.Destroy();
	if (!okReq) {
		error(recoverPayloadRequireError(reqResult, userLines, PAYLOAD_INSTANCE_NAME), 0);
	}
	return reqResult as unknown as WrapperResult;
}

function isLoadstringUnavailable(err: unknown): boolean {
	const errStr = tostring(err);
	const [matchStart] = string.find(errStr, "not available", 1, true);
	return matchStart !== undefined;
}

// Returns a string suitable for `returnValue`. Tables get JSON-encoded so
// the caller sees structured data instead of "table: 0xaddr". Anything that
// JSONEncode chokes on (cycles, Roblox userdata) falls back to tostring.
function formatReturnValue(value: unknown): string {
	if (value === undefined) return "";
	if (typeIs(value, "table")) {
		const [ok, encoded] = pcall(() => HttpService.JSONEncode(value));
		if (ok) return encoded as string;
	}
	return tostring(value);
}

function recoverPayloadRequireError(
	err: unknown,
	userLines: number,
	payloadInstanceName = PAYLOAD_INSTANCE_NAME,
	historyStart = 0,
): string {
	let errMsg = tostring(err);
	if (errMsg === REQUIRE_GENERIC_ERROR) {
		task.wait(0.05);
		const payloadPathPrefix = `Workspace.${payloadInstanceName}:`;
		const hist = LogService.GetLogHistory();
		const start = math.max(0, historyStart);
		for (let i = hist.size() - 1; i >= start; i--) {
			const e = hist[i];
			if (
				e.messageType === Enum.MessageType.MessageError &&
				string.sub(e.message, 1, payloadPathPrefix.size()) === payloadPathPrefix
			) {
				errMsg = e.message;
				break;
			}
		}
	}
	return remapPayloadLines(errMsg, userLines, payloadInstanceName);
}

function execute(code: string, options?: ExecuteOptions): ExecuteResult {
	if (!code || code === "") {
		return { success: false, error: "code is required" };
	}
	const userLines = countLines(code);
	const instrumented = LuauGuard.instrumentLuau(code);
	const originalWrapped = buildWrapper(code, PAYLOAD_INSTANCE_NAME, options);
	const guardedWrapped = instrumented.ok
		? buildWrapper(instrumented.code, PAYLOAD_INSTANCE_NAME, options)
		: undefined;
	let guardWarning: string | undefined = instrumented.ok
		? undefined
		: `Runaway guard skipped: could not instrument source (${instrumented.reason}); ran original code unchanged.`;

	const runModuleWithFallback = (): WrapperResult => {
		if (guardedWrapped !== undefined) {
			const [okGuarded, guardedResult] = pcall(() => runViaModuleScript(guardedWrapped, userLines));
			if (okGuarded) return guardedResult as unknown as WrapperResult;
			// Rewritten module failed to compile; retry original unchanged.
			const [okOrig, origResult] = pcall(() => runViaModuleScript(originalWrapped, userLines));
			if (okOrig) {
				guardWarning = `Runaway guard skipped: rewritten code failed to compile (${tostring(guardedResult)}); ran original code unchanged.`;
				return origResult as unknown as WrapperResult;
			}
			// Original also failed to compile: surface the original's compile error without guard warning.
			guardWarning = undefined;
			error(origResult, 0);
		}
		const [okOrig, origResult] = pcall(() => runViaModuleScript(originalWrapped, userLines));
		if (okOrig) return origResult as unknown as WrapperResult;
		guardWarning = undefined;
		error(origResult, 0);
	};

	let [success, result] = pcall(() => {
		if (guardedWrapped !== undefined) {
			const [fn, compileError] = loadstring(guardedWrapped);
			if (fn) {
				return fn() as unknown as WrapperResult;
			}
			if (isLoadstringUnavailable(compileError)) {
				return runModuleWithFallback();
			}
			// Rewritten source failed to compile; check whether the original compiles.
			const [origFn, origCompileError] = loadstring(originalWrapped);
			if (origFn) {
				guardWarning = `Runaway guard skipped: rewritten code failed to compile (${remapPayloadLines(tostring(compileError), userLines)}); ran original code unchanged.`;
				return origFn() as unknown as WrapperResult;
			}
			if (isLoadstringUnavailable(origCompileError)) {
				return runModuleWithFallback();
			}
			guardWarning = undefined;
			error(`Compile error: ${remapPayloadLines(tostring(origCompileError), userLines)}`, 0);
		}
		const [origFn, origCompileError] = loadstring(originalWrapped);
		if (!origFn) {
			if (isLoadstringUnavailable(origCompileError)) {
				return runModuleWithFallback();
			}
			guardWarning = undefined;
			error(`Compile error: ${remapPayloadLines(tostring(origCompileError), userLines)}`, 0);
		}
		return origFn() as unknown as WrapperResult;
	});

	// loadstring can throw (not return nil) when ServerScriptService.
	// LoadStringEnabled is false; treat that as a second-chance fallback.
	if (!success && isLoadstringUnavailable(result)) {
		[success, result] = pcall(() => runModuleWithFallback());
	}

	if (!success) {
		return {
			success: false,
			error: tostring(result),
			output: [],
			message: "Code execution failed",
		};
	}

	const r = result as unknown as WrapperResult;
	const capturedOutput = r.output as unknown as string[] | undefined;
	const output = capturedOutput !== undefined ? capturedOutput : ([] as string[]);
	if (r.ok === true) {
		return {
			success: true,
			returnValue: r.value !== undefined ? formatReturnValue(r.value) : undefined,
			output,
			message: guardWarning !== undefined
				? `Code executed successfully (${guardWarning})`
				: "Code executed successfully",
			...(guardWarning !== undefined ? { guardWarning } : {}),
		};
	}
	return {
		success: false,
		error: r.value !== undefined ? tostring(r.value) : "(unknown error)",
		output,
		message: guardWarning !== undefined
			? `Code execution failed (${guardWarning})`
			: "Code execution failed",
		...(guardWarning !== undefined ? { guardWarning } : {}),
	};
}

export = {
	DEFAULT_MAX_RUN_SECONDS,
	DEFAULT_MAX_UNYIELDABLE_SECONDS,
	DEFAULT_SLICE_SECONDS,
	MAX_ALLOWED_RUN_SECONDS,
	WRAPPER_LINE_OFFSET,
	buildWrapper,
	countLines,
	execute,
	formatReturnValue,
	recoverPayloadRequireError,
	remapPayloadLines,
};
