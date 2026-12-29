/* eslint-disable */
// Luau lexer and targeted syntactic rewriter for execute_luau's runaway guard.
// Inserts a zero-newline check statement at the start of every loop body
// (while, numeric/generic for, repeat) and every runtime function body,
// preserving user source lines, comments, strings, long strings, interpolated
// strings (including nested expressions), type annotations, generics,
// if-expressions, attributes (@native), and --!strict style directives.

const GUARD_CHECK_SNIPPET = " __mcp_guard_c -= 1; if __mcp_guard_c <= 0 then __mcp_guard_check() end; ";

type TokenKind =
	| "ident"
	| "number"
	| "string"
	| "interp_begin"
	| "interp_mid"
	| "interp_end"
	| "symbol";

interface Token {
	kind: TokenKind;
	value: string;
	start: number;
	finish: number;
}

type InstrumentResult =
	| { ok: true; code: string; insertions: number }
	| { ok: false; reason: string };

const BYTE_TAB = 9;
const BYTE_LF = 10;
const BYTE_VT = 11;
const BYTE_FF = 12;
const BYTE_CR = 13;
const BYTE_SPACE = 32;
const BYTE_DQUOTE = 34;
const BYTE_SQUOTE = 39;
const BYTE_DASH = 45;
const BYTE_DOT = 46;
const BYTE_SLASH = 47;
const BYTE_0 = 48;
const BYTE_9 = 57;
const BYTE_COLON = 58;
const BYTE_LT = 60;
const BYTE_EQ = 61;
const BYTE_GT = 62;
const BYTE_A = 65;
const BYTE_B = 66;
const BYTE_E = 69;
const BYTE_F = 70;
const BYTE_X = 88;
const BYTE_Z = 90;
const BYTE_LBRACKET = 91;
const BYTE_BACKSLASH = 92;
const BYTE_RBRACKET = 93;
const BYTE_UNDERSCORE = 95;
const BYTE_BACKTICK = 96;
const BYTE_a = 97;
const BYTE_b = 98;
const BYTE_e = 101;
const BYTE_f = 102;
const BYTE_u = 117;
const BYTE_x = 120;
const BYTE_z = 122;
const BYTE_LBRACE = 123;
const BYTE_RBRACE = 125;
const BYTE_TILDE = 126;
const BYTE_PLUS = 43;
const BYTE_STAR = 42;
const BYTE_PERCENT = 37;
const BYTE_CARET = 94;

function byteAt(source: string, index: number, length: number): number {
	if (index < 1 || index > length) return -1;
	const [b] = string.byte(source, index);
	return b !== undefined ? b : -1;
}

function isWhitespace(b: number): boolean {
	return b === BYTE_SPACE || b === BYTE_TAB || b === BYTE_LF || b === BYTE_CR || b === BYTE_VT || b === BYTE_FF;
}

function isDigit(b: number): boolean {
	return b >= BYTE_0 && b <= BYTE_9;
}

function isHexDigit(b: number): boolean {
	return isDigit(b) || (b >= BYTE_A && b <= BYTE_F) || (b >= BYTE_a && b <= BYTE_f);
}

function isIdentStart(b: number): boolean {
	return (b >= BYTE_A && b <= BYTE_Z) || (b >= BYTE_a && b <= BYTE_z) || b === BYTE_UNDERSCORE;
}

function isIdentPart(b: number): boolean {
	return isIdentStart(b) || isDigit(b);
}

// Checks for `[=*[` starting at `pos`. Returns the number of `=` signs, or -1 if not a long opener.
function matchLongOpen(source: string, pos: number, length: number): number {
	if (byteAt(source, pos, length) !== BYTE_LBRACKET) return -1;
	let i = pos + 1;
	while (byteAt(source, i, length) === BYTE_EQ) {
		i++;
	}
	if (byteAt(source, i, length) === BYTE_LBRACKET) {
		return i - pos - 1;
	}
	return -1;
}

// Scans from `startPos` (first byte after `[=*[`) to immediately after matching `]=*]`.
// Returns -1 if unclosed before EOF.
function scanLongClose(source: string, startPos: number, eqCount: number, length: number): number {
	let i = startPos;
	while (i <= length) {
		if (byteAt(source, i, length) === BYTE_RBRACKET) {
			let eq = 0;
			while (eq < eqCount && byteAt(source, i + 1 + eq, length) === BYTE_EQ) {
				eq++;
			}
			if (eq === eqCount && byteAt(source, i + 1 + eqCount, length) === BYTE_RBRACKET) {
				return i + 2 + eqCount;
			}
		}
		i++;
	}
	return -1;
}

function scanShortString(source: string, startPos: number, quote: number, length: number): number {
	let i = startPos + 1;
	while (i <= length) {
		const b = byteAt(source, i, length);
		if (b === quote) return i + 1;
		if (b === BYTE_LF || b === BYTE_CR) return -1;
		if (b === BYTE_BACKSLASH) {
			i++;
			if (i > length) return -1;
			const nextByte = byteAt(source, i, length);
			if (nextByte === BYTE_CR && byteAt(source, i + 1, length) === BYTE_LF) {
				i += 2;
			} else if (nextByte === BYTE_z) {
				i++;
				while (i <= length && isWhitespace(byteAt(source, i, length))) {
					i++;
				}
			} else {
				i++;
			}
			continue;
		}
		i++;
	}
	return -1;
}

// Scans an interpolated string segment starting after `` ` `` or `}`.
// Returns { nextPos, endedWithBrace } or undefined on error.
function scanInterpSegment(
	source: string,
	contentStart: number,
	length: number,
): { nextPos: number; endedWithBrace: boolean } | undefined {
	let i = contentStart;
	while (i <= length) {
		const b = byteAt(source, i, length);
		if (b === BYTE_BACKTICK) {
			return { nextPos: i + 1, endedWithBrace: false };
		}
		if (b === BYTE_LBRACE) {
			return { nextPos: i + 1, endedWithBrace: true };
		}
		if (b === BYTE_LF || b === BYTE_CR) {
			return undefined;
		}
		if (b === BYTE_BACKSLASH) {
			i++;
			if (i > length) return undefined;
			const nextByte = byteAt(source, i, length);
			if (nextByte === BYTE_CR && byteAt(source, i + 1, length) === BYTE_LF) {
				i += 2;
			} else if (nextByte === BYTE_z) {
				i++;
				while (i <= length && isWhitespace(byteAt(source, i, length))) {
					i++;
				}
			} else if (nextByte === BYTE_u && byteAt(source, i + 1, length) === BYTE_LBRACE) {
				// Unicode escape \u{...}: must not be mistaken for an interpolation brace.
				i += 2;
				while (i <= length && byteAt(source, i, length) !== BYTE_RBRACE) {
					const ub = byteAt(source, i, length);
					if (ub === BYTE_LF || ub === BYTE_CR) return undefined;
					i++;
				}
				if (i > length) return undefined;
				i++; // consume '}'
			} else {
				i++;
			}
			continue;
		}
		i++;
	}
	return undefined;
}

function scanNumber(source: string, startPos: number, length: number): number {
	let i = startPos;
	const first = byteAt(source, i, length);
	const second = byteAt(source, i + 1, length);
	if (first === BYTE_0 && (second === BYTE_x || second === BYTE_X)) {
		i += 2;
		while (i <= length && (isHexDigit(byteAt(source, i, length)) || byteAt(source, i, length) === BYTE_UNDERSCORE)) {
			i++;
		}
		return i;
	}
	if (first === BYTE_0 && (second === BYTE_b || second === BYTE_B)) {
		i += 2;
		while (i <= length) {
			const b = byteAt(source, i, length);
			if (b === BYTE_0 || b === BYTE_0 + 1 || b === BYTE_UNDERSCORE) {
				i++;
			} else {
				break;
			}
		}
		return i;
	}
	while (i <= length && (isDigit(byteAt(source, i, length)) || byteAt(source, i, length) === BYTE_UNDERSCORE)) {
		i++;
	}
	if (byteAt(source, i, length) === BYTE_DOT && byteAt(source, i + 1, length) !== BYTE_DOT) {
		i++;
		while (i <= length && (isDigit(byteAt(source, i, length)) || byteAt(source, i, length) === BYTE_UNDERSCORE)) {
			i++;
		}
	}
	const exp = byteAt(source, i, length);
	if (exp === BYTE_e || exp === BYTE_E) {
		i++;
		const sign = byteAt(source, i, length);
		if (sign === BYTE_PLUS || sign === BYTE_DASH) i++;
		while (i <= length && (isDigit(byteAt(source, i, length)) || byteAt(source, i, length) === BYTE_UNDERSCORE)) {
			i++;
		}
	}
	return i;
}

function tokenize(source: string): { ok: true; tokens: Token[] } | { ok: false; reason: string } {
	const length = source.size();
	const tokens: Token[] = [];
	const interpBraceDepths: number[] = [];
	let i = 1;

	while (i <= length) {
		const b = byteAt(source, i, length);
		if (isWhitespace(b)) {
			i++;
			continue;
		}

		// Comments: `--[=*[...]=*]` or `--...\n` (including `--!strict`, `--!native`, etc.)
		if (b === BYTE_DASH && byteAt(source, i + 1, length) === BYTE_DASH) {
			const eqCount = matchLongOpen(source, i + 2, length);
			if (eqCount >= 0) {
				const after = scanLongClose(source, i + 4 + eqCount, eqCount, length);
				if (after < 0) return { ok: false, reason: "unterminated long comment" };
				i = after;
			} else {
				i += 2;
				while (i <= length && byteAt(source, i, length) !== BYTE_LF) {
					i++;
				}
			}
			continue;
		}

		// Short strings
		if (b === BYTE_DQUOTE || b === BYTE_SQUOTE) {
			const after = scanShortString(source, i, b, length);
			if (after < 0) return { ok: false, reason: "unterminated string literal" };
			tokens.push({ kind: "string", value: string.sub(source, i, after - 1), start: i, finish: after - 1 });
			i = after;
			continue;
		}

		// Long strings `[=*[...]=*]`
		if (b === BYTE_LBRACKET) {
			const eqCount = matchLongOpen(source, i, length);
			if (eqCount >= 0) {
				const after = scanLongClose(source, i + 2 + eqCount, eqCount, length);
				if (after < 0) return { ok: false, reason: "unterminated long string" };
				tokens.push({ kind: "string", value: string.sub(source, i, after - 1), start: i, finish: after - 1 });
				i = after;
				continue;
			}
		}

		// Interpolated string start
		if (b === BYTE_BACKTICK) {
			const seg = scanInterpSegment(source, i + 1, length);
			if (seg === undefined) return { ok: false, reason: "unterminated interpolated string" };
			if (seg.endedWithBrace) {
				interpBraceDepths.push(0);
				tokens.push({ kind: "interp_begin", value: "`...{", start: i, finish: seg.nextPos - 1 });
			} else {
				tokens.push({ kind: "string", value: string.sub(source, i, seg.nextPos - 1), start: i, finish: seg.nextPos - 1 });
			}
			i = seg.nextPos;
			continue;
		}

		// Braces inside interpolated expressions
		if (b === BYTE_LBRACE && interpBraceDepths.size() > 0) {
			interpBraceDepths[interpBraceDepths.size() - 1]++;
			tokens.push({ kind: "symbol", value: "{", start: i, finish: i });
			i++;
			continue;
		}
		if (b === BYTE_RBRACE && interpBraceDepths.size() > 0) {
			const topIdx = interpBraceDepths.size() - 1;
			if (interpBraceDepths[topIdx] > 0) {
				interpBraceDepths[topIdx]--;
				tokens.push({ kind: "symbol", value: "}", start: i, finish: i });
				i++;
				continue;
			}
			interpBraceDepths.pop();
			const seg = scanInterpSegment(source, i + 1, length);
			if (seg === undefined) return { ok: false, reason: "unterminated interpolated string" };
			if (seg.endedWithBrace) {
				interpBraceDepths.push(0);
				tokens.push({ kind: "interp_mid", value: "}...{", start: i, finish: seg.nextPos - 1 });
			} else {
				tokens.push({ kind: "interp_end", value: "}...`", start: i, finish: seg.nextPos - 1 });
			}
			i = seg.nextPos;
			continue;
		}

		// Identifiers / keywords
		if (isIdentStart(b)) {
			const start = i;
			i++;
			while (i <= length && isIdentPart(byteAt(source, i, length))) {
				i++;
			}
			tokens.push({ kind: "ident", value: string.sub(source, start, i - 1), start, finish: i - 1 });
			continue;
		}

		// Numbers (including `.5`)
		if (isDigit(b) || (b === BYTE_DOT && isDigit(byteAt(source, i + 1, length)))) {
			const start = i;
			const after = scanNumber(source, i, length);
			tokens.push({ kind: "number", value: string.sub(source, start, after - 1), start, finish: after - 1 });
			i = after;
			continue;
		}

		// Multi-character operators
		const b2 = byteAt(source, i + 1, length);
		const b3 = byteAt(source, i + 2, length);
		if (b === BYTE_DOT && b2 === BYTE_DOT) {
			if (b3 === BYTE_DOT) {
				tokens.push({ kind: "symbol", value: "...", start: i, finish: i + 2 });
				i += 3;
				continue;
			}
			if (b3 === BYTE_EQ) {
				tokens.push({ kind: "symbol", value: "..=", start: i, finish: i + 2 });
				i += 3;
				continue;
			}
			tokens.push({ kind: "symbol", value: "..", start: i, finish: i + 1 });
			i += 2;
			continue;
		}
		if (b === BYTE_SLASH && b2 === BYTE_SLASH) {
			if (b3 === BYTE_EQ) {
				tokens.push({ kind: "symbol", value: "//=", start: i, finish: i + 2 });
				i += 3;
				continue;
			}
			tokens.push({ kind: "symbol", value: "//", start: i, finish: i + 1 });
			i += 2;
			continue;
		}
		if (
			(b === BYTE_EQ && b2 === BYTE_EQ) ||
			(b === BYTE_TILDE && b2 === BYTE_EQ) ||
			(b === BYTE_LT && b2 === BYTE_EQ) ||
			(b === BYTE_GT && b2 === BYTE_EQ) ||
			(b === BYTE_COLON && b2 === BYTE_COLON) ||
			(b === BYTE_DASH && b2 === BYTE_GT) ||
			(b === BYTE_PLUS && b2 === BYTE_EQ) ||
			(b === BYTE_DASH && b2 === BYTE_EQ) ||
			(b === BYTE_STAR && b2 === BYTE_EQ) ||
			(b === BYTE_SLASH && b2 === BYTE_EQ) ||
			(b === BYTE_PERCENT && b2 === BYTE_EQ) ||
			(b === BYTE_CARET && b2 === BYTE_EQ)
		) {
			tokens.push({ kind: "symbol", value: string.sub(source, i, i + 1), start: i, finish: i + 1 });
			i += 2;
			continue;
		}

		// Single-character symbol
		tokens.push({ kind: "symbol", value: string.sub(source, i, i), start: i, finish: i });
		i++;
	}

	if (interpBraceDepths.size() > 0) {
		return { ok: false, reason: "unterminated interpolated string" };
	}
	return { ok: true, tokens };
}

const RESERVED_KEYWORDS: Record<string, boolean> = {
	and: true,
	break: true,
	do: true,
	else: true,
	elseif: true,
	end: true,
	false: true,
	for: true,
	function: true,
	if: true,
	in: true,
	local: true,
	nil: true,
	not: true,
	or: true,
	repeat: true,
	return: true,
	then: true,
	true: true,
	until: true,
	while: true,
};

// Tokens after which an `if` keyword begins an if-expression (which has no `end`),
// rather than an if-statement.
const EXPR_PREFIX_SYMBOLS: Record<string, boolean> = {
	"=": true,
	"+=": true,
	"-=": true,
	"*=": true,
	"/=": true,
	"//=": true,
	"%=": true,
	"^=": true,
	"..=": true,
	"(": true,
	"[": true,
	"{": true,
	",": true,
	"+": true,
	"-": true,
	"*": true,
	"/": true,
	"//": true,
	"%": true,
	"^": true,
	"..": true,
	"#": true,
	"==": true,
	"~=": true,
	"<": true,
	"<=": true,
	">": true,
	">=": true,
};

const EXPR_PREFIX_KEYWORDS: Record<string, boolean> = {
	return: true,
	and: true,
	or: true,
	not: true,
	if: true,
	elseif: true,
	while: true,
	until: true,
	in: true,
};

function isExprPrefixToken(tok: Token | undefined): boolean {
	if (tok === undefined) return false;
	if (tok.kind === "interp_begin" || tok.kind === "interp_mid") return true;
	if (tok.kind === "symbol") return EXPR_PREFIX_SYMBOLS[tok.value] === true;
	if (tok.kind === "ident") return EXPR_PREFIX_KEYWORDS[tok.value] === true;
	return false;
}

function isIdentName(tok: Token | undefined): boolean {
	return tok !== undefined && tok.kind === "ident" && RESERVED_KEYWORDS[tok.value] !== true;
}

function isSymbol(tok: Token | undefined, sym: string): boolean {
	return tok !== undefined && tok.kind === "symbol" && tok.value === sym;
}

function isKeyword(tok: Token | undefined, kw: string): boolean {
	return tok !== undefined && tok.kind === "ident" && tok.value === kw;
}

// Skips a balanced delimited sequence starting at `idx` where tokens[idx] is `openSym`
// (`(`, `[`, `{`, or `<`). Respects nested `(`, `[`, `{`, and `<` (only when openSym is `<`).
// Returns the index immediately AFTER the matching close token, or -1 if unclosed.
function skipBalanced(tokens: Token[], startIdx: number, openSym: string, closeSym: string): number {
	const count = tokens.size();
	if (startIdx >= count || !isSymbol(tokens[startIdx], openSym)) return -1;
	const trackAngles = openSym === "<";
	const delims: string[] = [closeSym];
	let i = startIdx + 1;
	while (i < count && delims.size() > 0) {
		const tok = tokens[i];
		if (trackAngles && isKeyword(tok, "typeof") && i + 1 < count && isSymbol(tokens[i + 1], "(")) {
			const afterTypeof = skipBalanced(tokens, i + 1, "(", ")");
			if (afterTypeof < 0) return -1;
			i = afterTypeof;
			continue;
		}
		if (tok.kind === "symbol") {
			const expected = delims[delims.size() - 1];
			if (tok.value === expected) {
				delims.pop();
				i++;
				continue;
			}
			if (tok.value === "(") {
				delims.push(")");
			} else if (tok.value === "[") {
				delims.push("]");
			} else if (tok.value === "{") {
				delims.push("}");
			} else if (trackAngles && tok.value === "<") {
				delims.push(">");
			} else if (tok.value === ")" || tok.value === "]" || tok.value === "}") {
				return -1;
			}
		}
		i++;
	}
	return delims.size() === 0 ? i : -1;
}

// Parses a Luau SimpleType starting at `idx`. Returns the next index, or -1 on syntax error.
function skipSimpleType(tokens: Token[], startIdx: number): number {
	const count = tokens.size();
	if (startIdx >= count) return -1;
	let i = startIdx;
	const tok = tokens[i];

	// Singleton literal types: nil, true, false, "str"
	if (tok.kind === "string" || isKeyword(tok, "nil") || isKeyword(tok, "true") || isKeyword(tok, "false")) {
		i++;
		if (i < count && isSymbol(tokens[i], "?")) i++;
		return i;
	}

	// typeof(...)
	if (isKeyword(tok, "typeof") && i + 1 < count && isSymbol(tokens[i + 1], "(")) {
		i = skipBalanced(tokens, i + 1, "(", ")");
		if (i < 0) return -1;
		if (i < count && isSymbol(tokens[i], "?")) i++;
		return i;
	}

	// Table type: { ... }
	if (isSymbol(tok, "{")) {
		i = skipBalanced(tokens, i, "{", "}");
		if (i < 0) return -1;
		if (i < count && isSymbol(tokens[i], "?")) i++;
		return i;
	}

	// Generic function type: <T, U...>(...) -> ReturnType
	if (isSymbol(tok, "<")) {
		i = skipBalanced(tokens, i, "<", ">");
		if (i < 0 || i >= count || !isSymbol(tokens[i], "(")) return -1;
		i = skipBalanced(tokens, i, "(", ")");
		if (i < 0 || i >= count || !isSymbol(tokens[i], "->")) return -1;
		return skipReturnType(tokens, i + 1);
	}

	// Parenthesized type, function type `(...) -> ReturnType`, or tuple type pack `(...)`
	if (isSymbol(tok, "(")) {
		i = skipBalanced(tokens, i, "(", ")");
		if (i < 0) return -1;
		if (i < count && isSymbol(tokens[i], "->")) {
			return skipReturnType(tokens, i + 1);
		}
		if (i < count && isSymbol(tokens[i], "?")) i++;
		return i;
	}

	// Named type: Ident (. Ident)* (< TypeArgs >)? ?
	if (tok.kind === "ident" && (RESERVED_KEYWORDS[tok.value] !== true)) {
		i++;
		while (i + 1 < count && isSymbol(tokens[i], ".") && isIdentName(tokens[i + 1])) {
			i += 2;
		}
		if (i < count && isSymbol(tokens[i], "<")) {
			i = skipBalanced(tokens, i, "<", ">");
			if (i < 0) return -1;
		}
		if (i < count && isSymbol(tokens[i], "?")) i++;
		return i;
	}

	return -1;
}

// Parses a Luau Type (union/intersection, including leading `|` or `&`).
function skipType(tokens: Token[], startIdx: number): number {
	const count = tokens.size();
	let i = startIdx;
	if (i < count && (isSymbol(tokens[i], "|") || isSymbol(tokens[i], "&"))) {
		i++;
	}
	i = skipSimpleType(tokens, i);
	if (i < 0) return -1;
	while (i < count && (isSymbol(tokens[i], "|") || isSymbol(tokens[i], "&"))) {
		i = skipSimpleType(tokens, i + 1);
		if (i < 0) return -1;
	}
	return i;
}

// Parses a Luau ReturnType after `:` on a function header or `->` in a function type.
function skipReturnType(tokens: Token[], startIdx: number): number {
	const count = tokens.size();
	if (startIdx >= count) return -1;
	// Variadic type pack: `...Type`
	if (isSymbol(tokens[startIdx], "...")) {
		return skipType(tokens, startIdx + 1);
	}
	// Generic type pack: `Ident...`
	if (isIdentName(tokens[startIdx]) && startIdx + 1 < count && isSymbol(tokens[startIdx + 1], "...")) {
		return startIdx + 2;
	}
	return skipType(tokens, startIdx);
}

type FrameKind =
	| "while_cond"
	| "for_head"
	| "loop_block"
	| "repeat_block"
	| "func_block"
	| "type_func_block"
	| "do_block"
	| "if_stmt_cond"
	| "if_stmt_body"
	| "if_stmt_else"
	| "if_expr_cond"
	| "if_expr_then"
	| "("
	| "["
	| "{"
	| "interp";

function hasTypeFunc(stack: FrameKind[]): boolean {
	for (let i = 0; i < stack.size(); i++) {
		if (stack[i] === "type_func_block") return true;
	}
	return false;
}

function isBlockEndFrame(frame: FrameKind): boolean {
	return (
		frame === "loop_block" ||
		frame === "func_block" ||
		frame === "type_func_block" ||
		frame === "do_block" ||
		frame === "if_stmt_body" ||
		frame === "if_stmt_else"
	);
}

function instrumentLuau(source: string, snippet = GUARD_CHECK_SNIPPET): InstrumentResult {
	const lexed = tokenize(source);
	if (!lexed.ok) {
		return { ok: false, reason: lexed.reason };
	}
	const tokens = lexed.tokens;
	const count = tokens.size();
	const insertions: number[] = []; // 1-based byte offset AFTER which to insert `snippet`
	const stack: FrameKind[] = [];

	let prevTok: Token | undefined;
	let prevPrevTok: Token | undefined;
	let prevWasIfExprElse = false;

	const advancePrev = (tok: Token | undefined) => {
		prevPrevTok = prevTok;
		prevTok = tok;
		prevWasIfExprElse = false;
	};

	let i = 0;
	while (i < count) {
		const tok = tokens[i];
		const top = stack.size() > 0 ? stack[stack.size() - 1] : undefined;

		// Grouping delimiters & interpolated string boundaries
		if (tok.kind === "interp_begin") {
			stack.push("interp");
			advancePrev(tok);
			i++;
			continue;
		}
		if (tok.kind === "interp_mid") {
			if (top !== "interp") return { ok: false, reason: "mismatched interpolated string" };
			advancePrev(tok);
			i++;
			continue;
		}
		if (tok.kind === "interp_end") {
			if (top !== "interp") return { ok: false, reason: "mismatched interpolated string end" };
			stack.pop();
			advancePrev(tok);
			i++;
			continue;
		}
		if (tok.kind === "symbol") {
			if (tok.value === "(" || tok.value === "[" || tok.value === "{") {
				stack.push(tok.value as FrameKind);
				advancePrev(tok);
				i++;
				continue;
			}
			if (tok.value === ")" || tok.value === "]" || tok.value === "}") {
				const expected = tok.value === ")" ? "(" : tok.value === "]" ? "[" : "{";
				if (top !== expected) {
					return { ok: false, reason: `mismatched '${tok.value}'` };
				}
				stack.pop();
				advancePrev(tok);
				i++;
				continue;
			}
			advancePrev(tok);
			i++;
			continue;
		}

		// Keywords (ignore member access like `.end` / `:end` just in case)
		const afterDotOrColon = isSymbol(prevTok, ".") || isSymbol(prevTok, ":");
		if (tok.kind === "ident" && !afterDotOrColon) {
			const kw = tok.value;

			if (kw === "while") {
				stack.push("while_cond");
				advancePrev(tok);
				i++;
				continue;
			}

			if (kw === "for") {
				stack.push("for_head");
				advancePrev(tok);
				i++;
				continue;
			}

			if (kw === "do") {
				if (top === "while_cond" || top === "for_head") {
					stack.pop();
					if (!hasTypeFunc(stack)) {
						insertions.push(tok.finish);
					}
					stack.push("loop_block");
				} else {
					stack.push("do_block");
				}
				advancePrev(undefined);
				i++;
				continue;
			}

			if (kw === "repeat") {
				if (!hasTypeFunc(stack)) {
					insertions.push(tok.finish);
				}
				stack.push("repeat_block");
				advancePrev(undefined);
				i++;
				continue;
			}

			if (kw === "until") {
				if (top !== "repeat_block") {
					return { ok: false, reason: "unexpected 'until'" };
				}
				stack.pop();
				advancePrev(tok);
				i++;
				continue;
			}

			if (kw === "if") {
				const isIfExpr =
					prevWasIfExprElse ||
					top === "if_expr_then" ||
					isExprPrefixToken(prevTok);
				stack.push(isIfExpr ? "if_expr_cond" : "if_stmt_cond");
				advancePrev(tok);
				i++;
				continue;
			}

			if (kw === "then") {
				if (top === "if_stmt_cond") {
					stack[stack.size() - 1] = "if_stmt_body";
					advancePrev(undefined);
					i++;
					continue;
				}
				if (top === "if_expr_cond") {
					stack[stack.size() - 1] = "if_expr_then";
					advancePrev(tok);
					i++;
					continue;
				}
				return { ok: false, reason: "unexpected 'then'" };
			}

			if (kw === "elseif") {
				if (top === "if_stmt_body") {
					stack[stack.size() - 1] = "if_stmt_cond";
					advancePrev(tok);
					i++;
					continue;
				}
				if (top === "if_expr_then") {
					stack[stack.size() - 1] = "if_expr_cond";
					advancePrev(tok);
					i++;
					continue;
				}
				return { ok: false, reason: "unexpected 'elseif'" };
			}

			if (kw === "else") {
				if (top === "if_stmt_body") {
					stack[stack.size() - 1] = "if_stmt_else";
					advancePrev(undefined);
					i++;
					continue;
				}
				if (top === "if_expr_then") {
					stack.pop();
					prevPrevTok = prevTok;
					prevTok = tok;
					prevWasIfExprElse = true;
					i++;
					continue;
				}
				return { ok: false, reason: "unexpected 'else'" };
			}

			if (kw === "end") {
				if (top === undefined || !isBlockEndFrame(top)) {
					return { ok: false, reason: "unexpected 'end'" };
				}
				stack.pop();
				advancePrev(tok);
				i++;
				continue;
			}

			if (kw === "function") {
				// Detect Luau compile-time `type function Name(...) ... end` declarations.
				const isTypeFunc =
					isKeyword(prevTok, "type") &&
					!isExprPrefixToken(prevPrevTok) &&
					!isSymbol(prevPrevTok, ".") &&
					!isSymbol(prevPrevTok, ":") &&
					!isSymbol(prevPrevTok, "::") &&
					isIdentName(tokens[i + 1]);

				let j = i + 1;
				// Optional function name: Ident (. Ident)* (: Ident)?
				if (j < count && isIdentName(tokens[j])) {
					j++;
					while (j + 1 < count && isSymbol(tokens[j], ".") && isIdentName(tokens[j + 1])) {
						j += 2;
					}
					if (j + 1 < count && isSymbol(tokens[j], ":") && isIdentName(tokens[j + 1])) {
						j += 2;
					}
				}
				// Optional generic type parameters: `<T, U...>`
				if (j < count && isSymbol(tokens[j], "<")) {
					j = skipBalanced(tokens, j, "<", ">");
					if (j < 0) return { ok: false, reason: "malformed function generic parameters" };
				}
				// Parameter list: `(...)`
				if (j >= count || !isSymbol(tokens[j], "(")) {
					return { ok: false, reason: "expected '(' in function header" };
				}
				j = skipBalanced(tokens, j, "(", ")");
				if (j < 0) return { ok: false, reason: "unclosed function parameter list" };

				// Optional return type annotation: `: ReturnType`
				if (j < count && isSymbol(tokens[j], ":")) {
					j = skipReturnType(tokens, j + 1);
					if (j < 0) return { ok: false, reason: "malformed function return type" };
				}

				const headerEndToken = tokens[j - 1];
				if (!isTypeFunc && !hasTypeFunc(stack)) {
					insertions.push(headerEndToken.finish);
				}
				stack.push(isTypeFunc ? "type_func_block" : "func_block");
				advancePrev(undefined);
				i = j;
				continue;
			}
		}

		advancePrev(tok);
		i++;
	}

	if (stack.size() > 0) {
		return { ok: false, reason: `unclosed '${stack[stack.size() - 1]}'` };
	}

	if (insertions.size() === 0) {
		return { ok: true, code: source, insertions: 0 };
	}

	// Splice snippets into the original source without altering any existing bytes or newlines.
	const parts: string[] = [];
	let cursor = 1;
	for (let k = 0; k < insertions.size(); k++) {
		const pos = insertions[k];
		if (pos >= cursor) {
			parts.push(string.sub(source, cursor, pos));
		}
		parts.push(snippet);
		cursor = pos + 1;
	}
	if (cursor <= source.size()) {
		parts.push(string.sub(source, cursor));
	}
	return { ok: true, code: parts.join(""), insertions: insertions.size() };
}

export = {
	GUARD_CHECK_SNIPPET,
	instrumentLuau,
};
