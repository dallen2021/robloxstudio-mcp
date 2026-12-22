import { execFile, spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { playtestProcessRole, studioPlaceFile } from './playtest-processes.js';

const execFileAsync = promisify(execFile);

const MAX_CHAIN_DEPTH = 8;
const DISABLED_ENV_VALUE = /^(0|off|false)$/iu;
const STUDIO_COMMAND_PATTERN = /(?:^|\/)RobloxStudio(?:\s|$)/u;
const NON_STUDIO_HELPER_PATTERN = /RobloxStudio(?:Installer|Launcher|Updater)/iu;
const PLACE_ID_ARG_PATTERN = /(?:^|\s)--?placeId\s+(\d+)\b/iu;

export interface MacosProcessEntry {
  pid: number;
  ppid: number;
  command: string;
}

export interface MacosEditInstanceHint {
  instanceId: string;
  placeName?: string;
  dataModelName?: string;
  placeId?: number;
}

export interface MacosAppState {
  isHidden: boolean;
  isActive: boolean;
  windows: string[];
}

export interface MacosPreflightSnapshot {
  axTrusted: boolean;
  frontPid: number | null;
  apps: Record<string, MacosAppState>;
}

export interface MacosWatcherSummary {
  hiddenPids: number[];
  focusRestored: number;
  userSwitchedApp: boolean;
  error?: string;
}

export const DEFAULT_POST_READY_GRACE_MS = 4_000;
/** How long after a test window held focus macOS may still hand focus to Finder by itself. */
export const FINDER_FALLBACK_WINDOW_MS = 1_000;
/** How long a test window may ignore a plain hide before System Events is asked to do it. */
export const SLOW_HIDE_FALLBACK_MS = 2_000;

export interface MacosBackgroundGuardReport {
  status: 'not_darwin' | 'disabled' | 'not_needed' | 'skipped' | 'accessibility_missing' | 'active' | 'error';
  reason?: string;
  message?: string;
  editPid?: number;
  savedFrontmostPid?: number | null;
  hiddenPids?: number[];
  focusRestored?: number;
  userSwitchedApp?: boolean;
  graceMs?: number;
}

export interface MacosBackgroundGuardHandle {
  readonly isActive: boolean;
  stop(): Promise<MacosBackgroundGuardReport>;
  keepForGrace(graceMs: number, onStopped?: () => void): MacosBackgroundGuardReport;
}

export interface MacosBackgroundAdapter {
  platform: NodeJS.Platform;
  listProcesses(): Promise<MacosProcessEntry[]>;
  preflight(candidatePids: number[], queryWindows: boolean): Promise<MacosPreflightSnapshot>;
  startWatcher(options: {
    editPid: number;
    editWasHidden: boolean;
    savedFrontmostPid: number | null;
    preexistingDescendants: number[];
    maxDurationMs: number;
  }): Promise<{ stop(): Promise<MacosWatcherSummary> }>;
}

export function isMacosBackgroundPlaytestDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return DISABLED_ENV_VALUE.test((env.ROBLOX_STUDIO_BACKGROUND_PLAYTEST ?? '').trim());
}

export function parseMacosPsOutput(stdout: string): MacosProcessEntry[] {
  const entries: MacosProcessEntry[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0) continue;
    entries.push({ pid, ppid, command: match[3] });
  }
  return entries;
}

export function isMacosStudioCommand(command: string): boolean {
  return STUDIO_COMMAND_PATTERN.test(command) && !NON_STUDIO_HELPER_PATTERN.test(command);
}

/**
 * Returns every Roblox Studio process that is a descendant of `editPid`
 * (Server is a child of edit Studio; clients are children of the Server).
 * Never matches by app name alone, so other agents' Studios are untouched.
 */
export function findMacosDescendantStudioPids(editPid: number, processes: MacosProcessEntry[]): number[] {
  const byPid = new Map<number, MacosProcessEntry>();
  for (const entry of processes) {
    byPid.set(entry.pid, entry);
  }
  const descendants: number[] = [];
  for (const entry of processes) {
    if (entry.pid === editPid || !isMacosStudioCommand(entry.command)) continue;
    let current: MacosProcessEntry | undefined = entry;
    const seen = new Set<number>([entry.pid]);
    for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
      const parentPid = current.ppid;
      if (parentPid === editPid) {
        descendants.push(entry.pid);
        break;
      }
      if (parentPid <= 1 || seen.has(parentPid)) break;
      seen.add(parentPid);
      const parent = byPid.get(parentPid);
      if (!parent || !isMacosStudioCommand(parent.command)) break;
      current = parent;
    }
  }
  return descendants;
}

function stripRbxlExt(name: string): string {
  return name.replace(/\.rbxlx?$/iu, '');
}

export function matchesMacosStudioWindowTitle(title: string, instanceNames: string[]): boolean {
  const trimmed = title.trim();
  if (!trimmed) return false;
  const suffix = ' - Roblox Studio';
  let basenameFromPath: string | undefined;
  if (trimmed.endsWith(suffix)) {
    const prefix = trimmed.slice(0, -suffix.length);
    if (prefix.startsWith('/')) {
      basenameFromPath = path.posix.basename(prefix);
    }
  }
  for (const rawName of instanceNames) {
    const name = rawName.trim();
    if (!name) continue;
    if (
      trimmed === `${name}${suffix}` ||
      trimmed.startsWith(`${name} - `) ||
      trimmed.startsWith(`${name} (`)
    ) {
      return true;
    }
    if (basenameFromPath !== undefined) {
      if (
        basenameFromPath === name ||
        stripRbxlExt(basenameFromPath) === stripRbxlExt(name)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function findMacosEditStudioCandidates(processes: MacosProcessEntry[]): MacosProcessEntry[] {
  const studioPids = new Set(processes.filter((p) => isMacosStudioCommand(p.command)).map((p) => p.pid));
  return processes.filter((p) =>
    isMacosStudioCommand(p.command) &&
    playtestProcessRole(p.command) === undefined &&
    !studioPids.has(p.ppid),
  );
}

export function findMacosEditStudioPid(
  instance: MacosEditInstanceHint,
  processes: MacosProcessEntry[],
  windowTitlesByPid: ReadonlyMap<number, string[]>,
  managedPid?: number,
): number | undefined {
  if (managedPid !== undefined) {
    const managed = processes.find((p) => p.pid === managedPid && isMacosStudioCommand(p.command));
    if (managed) return managed.pid;
  }

  const candidates = findMacosEditStudioCandidates(processes);
  if (candidates.length === 0) return undefined;

  const names = [instance.dataModelName ?? '', instance.placeName ?? '']
    .map((n) => n.trim())
    .filter((n, idx, all) => n.length > 0 && all.indexOf(n) === idx);

  // 1. Match by command-line --localPlaceFile / --placeId when present.
  const cmdMatches = candidates.filter((proc) => {
    if (instance.placeId && instance.placeId > 0) {
      const m = PLACE_ID_ARG_PATTERN.exec(proc.command);
      if (m && Number(m[1]) === instance.placeId) return true;
    }
    const file = studioPlaceFile(proc.command);
    if (file !== undefined) {
      const base = path.posix.basename(file);
      return names.some((name) => {
        const lower = name.toLowerCase();
        return base === lower || stripRbxlExt(base) === stripRbxlExt(lower);
      });
    }
    return false;
  });
  if (cmdMatches.length === 1) return cmdMatches[0].pid;

  // 2. Match by window title (covers places opened via `open -a` AppleEvent).
  if (names.length > 0) {
    const titleMatches = candidates.filter((proc) => {
      const titles = windowTitlesByPid.get(proc.pid) ?? [];
      return titles.some((title) => matchesMacosStudioWindowTitle(title, names));
    });
    if (titleMatches.length === 1) return titleMatches[0].pid;
    if (titleMatches.length > 1) return undefined;
  }

  return undefined;
}

/**
 * Pure state machine for background test-window hiding and focus restoration.
 * Mirrors the live JXA watcher logic so every focus/hide edge case can be
 * verified deterministically in offline Jest tests.
 */
export class MacosBackgroundGuardState {
  readonly editPid: number;
  readonly editWasHidden: boolean;
  readonly savedFrontmostPid: number | null;
  private readonly preexisting: Set<number>;
  private readonly testPids = new Set<number>();
  private readonly hidden = new Set<number>();
  private userSwitched = false;
  private restoredCount = 0;
  private restoringFocusUntil = 0;
  private lastTestFocusAt = Number.NEGATIVE_INFINITY;
  private lastLookAt = Number.NEGATIVE_INFINITY;
  private readonly finderPid: number | null;

  constructor(
    editPid: number,
    savedFrontmostPid: number | null,
    preexistingDescendants: number[] = [],
    options: { editWasHidden?: boolean; finderPid?: number | null } = {},
  ) {
    this.finderPid = options.finderPid ?? null;
    this.editPid = editPid;
    this.editWasHidden = Boolean(options.editWasHidden);
    this.savedFrontmostPid = savedFrontmostPid !== editPid ? savedFrontmostPid : null;
    this.preexisting = new Set(preexistingDescendants);
  }

  get trackedTestPids(): number[] {
    return [...this.testPids];
  }

  get hiddenPids(): number[] {
    return [...this.hidden];
  }

  get focusRestored(): number {
    return this.restoredCount;
  }

  get userSwitchedApp(): boolean {
    return this.userSwitched;
  }

  /** Updates descendant set from a process snapshot and returns newly discovered PIDs to hide. */
  onProcessSnapshot(processes: MacosProcessEntry[], currentFrontPid: number | null, nowMs: number): {
    hidePids: number[];
    restoreFocusPid?: number;
  } {
    const descendants = findMacosDescendantStudioPids(this.editPid, processes);
    const hidePids: number[] = [];
    for (const pid of descendants) {
      if (this.preexisting.has(pid)) continue;
      if (!this.testPids.has(pid)) {
        this.testPids.add(pid);
        this.hidden.add(pid);
        hidePids.push(pid);
      }
    }
    const focusAction = this.handleFrontmost(currentFrontPid, nowMs);
    if (focusAction.hidePid !== undefined && !hidePids.includes(focusAction.hidePid)) {
      hidePids.push(focusAction.hidePid);
    }
    return { hidePids, restoreFocusPid: focusAction.restoreFocusPid };
  }

  /** Called when macOS reports an app activated (`NSWorkspaceDidActivateApplicationNotification`). */
  onAppActivated(
    pid: number | null,
    nowMs: number,
    recentClick = false,
  ): { hidePid?: number; restoreFocusPid?: number } {
    return this.handleFrontmost(pid, nowMs, recentClick);
  }

  /** Called when macOS reports an app unhidden (`NSWorkspaceDidUnhideApplicationNotification`). */
  onAppUnhidden(pid: number): { hidePid?: number } {
    if (this.testPids.has(pid)) {
      this.hidden.add(pid);
      return { hidePid: pid };
    }
    if (pid === this.editPid && this.editWasHidden) {
      return { hidePid: pid };
    }
    return {};
  }

  private handleFrontmost(frontPid: number | null, nowMs: number, recentClick = false): {
    hidePid?: number;
    restoreFocusPid?: number;
  } {
    // A slow app can hold a look up, so "recent" counts from the previous look.
    const previousLookAt = this.lastLookAt;
    this.lastLookAt = nowMs;
    if (frontPid === null || frontPid <= 0) return {};
    if (this.testPids.has(frontPid)) {
      this.hidden.add(frontPid);
      this.lastTestFocusAt = nowMs;
      if (!this.userSwitched && this.savedFrontmostPid !== null && this.savedFrontmostPid !== frontPid) {
        this.restoredCount++;
        this.restoringFocusUntil = nowMs + 150;
        return { hidePid: frontPid, restoreFocusPid: this.savedFrontmostPid };
      }
      return { hidePid: frontPid };
    }
    // Playtest start can raise the edit Studio itself while it was not frontmost
    // at start. Restore focus like a test process (and re-hide it if it was
    // hidden before) without treating it as a user app switch.
    if (frontPid === this.editPid) {
      this.lastTestFocusAt = nowMs;
      const hidePid = this.editWasHidden ? this.editPid : undefined;
      if (!this.userSwitched && this.savedFrontmostPid !== null && this.savedFrontmostPid !== frontPid) {
        this.restoredCount++;
        this.restoringFocusUntil = nowMs + 150;
        return { hidePid, restoreFocusPid: this.savedFrontmostPid };
      }
      return { hidePid };
    }
    // macOS falls back to Finder when the active test window is hidden. Without
    // a click that is not the user's choice, so give focus back.
    if (
      frontPid === this.finderPid &&
      !this.userSwitched &&
      !recentClick &&
      this.savedFrontmostPid !== null &&
      this.savedFrontmostPid !== frontPid &&
      previousLookAt - this.lastTestFocusAt <= FINDER_FALLBACK_WINDOW_MS
    ) {
      this.restoredCount++;
      this.restoringFocusUntil = nowMs + 150;
      return { restoreFocusPid: this.savedFrontmostPid };
    }
    if (
      this.savedFrontmostPid !== null &&
      frontPid !== this.savedFrontmostPid &&
      nowMs > this.restoringFocusUntil
    ) {
      // Another app (not our saved frontmost app, not editPid, and not a test
      // Studio we started) became frontmost: the user switched apps themselves.
      this.userSwitched = true;
    }
    return {};
  }
}

// Preflight JXA script: checks Accessibility without prompting, reads frontmost
// app PID, and queries isHidden/isActive (+ window titles when requested) for
// candidate Studio PIDs. Uses public AppKit/ApplicationServices/System Events only.
const MACOS_PREFLIGHT_JXA = String.raw`
ObjC.import("AppKit");
ObjC.import("Foundation");
ObjC.import("ApplicationServices");
ObjC.import("CoreGraphics");

const env = $.NSProcessInfo.processInfo.environment;
function isObjcNil(v) {
  return !v || (typeof v.isNil === "function" && v.isNil());
}
function getEnv(name) {
  const val = env.objectForKey(name);
  return !isObjcNil(val) ? ObjC.unwrap(val) : "";
}

const axTrusted = Boolean($.AXIsProcessTrusted());
const ws = $.NSWorkspace.sharedWorkspace;
const front = ws.frontmostApplication;
const frontPid = !isObjcNil(front) ? Number(front.processIdentifier) : null;
const queryWindows = getEnv("MCP_BG_QUERY_WINDOWS") === "1";
const rawPids = getEnv("MCP_BG_CANDIDATE_PIDS");
const pids = rawPids ? rawPids.split(",").map((s) => Number(s)).filter((n) => Number.isFinite(n) && n > 0) : [];

const apps = {};
// Accessibility only lists windows on the current Space, and a background Studio
// usually sits on another one. The window server lists every Space (titles need
// Screen Recording permission); Accessibility stays as the fallback.
const cgTitles = {};
if (queryWindows && pids.length > 0) {
  try {
    const list = ObjC.deepUnwrap(ObjC.castRefToObject(
      $.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID),
    ));
    for (const w of list) {
      if (!w.kCGWindowName) continue;
      const key = String(w.kCGWindowOwnerPID);
      (cgTitles[key] = cgTitles[key] || []).push(String(w.kCGWindowName));
    }
  } catch (e) {}
}
let se = null;
if (axTrusted && queryWindows && pids.length > 0) {
  try { se = Application("System Events"); } catch (e) { se = null; }
}

for (const pid of pids) {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (isObjcNil(app) || app.isTerminated) continue;
  let windows = cgTitles[String(pid)] || [];
  if (se && windows.length === 0) {
    try {
      const procs = se.processes.whose({ unixId: pid })();
      if (procs.length > 0) {
        const names = procs[0].windows.name();
        if (Array.isArray(names)) windows = names.map((n) => String(n));
      }
    } catch (e) {}
  }
  apps[String(pid)] = {
    isHidden: Boolean(app.isHidden),
    isActive: Boolean(app.isActive),
    windows,
  };
}

JSON.stringify({ axTrusted, frontPid, apps });
`;

// Persistent JXA watcher: stays resident during multiplayer_playtest start so
// newly spawned child Studios are hidden within milliseconds via NSWorkspace
// notifications + 50ms parentage refresh, with zero repeated osascript spawns.
const MACOS_WATCHER_JXA = String.raw`
ObjC.import("AppKit");
ObjC.import("Foundation");
ObjC.import("ApplicationServices");

ObjC.bindFunction("kill", ["int", ["int", "int"]]);

const env = $.NSProcessInfo.processInfo.environment;
function isObjcNil(v) {
  return !v || (typeof v.isNil === "function" && v.isNil());
}
function getEnv(name) {
  const val = env.objectForKey(name);
  return !isObjcNil(val) ? ObjC.unwrap(val) : "";
}

const editPid = Number(getEnv("MCP_BG_EDIT_PID"));
const editWasHidden = getEnv("MCP_BG_EDIT_WAS_HIDDEN") === "1";
const rawSavedFront = Number(getEnv("MCP_BG_SAVED_FRONT_PID"));
const savedFrontmostPid = Number.isFinite(rawSavedFront) && rawSavedFront > 0 && rawSavedFront !== editPid ? rawSavedFront : null;
const parentPid = Number(getEnv("MCP_BG_PARENT_PID"));
const stopFile = getEnv("MCP_BG_STOP_FILE");
const maxDurationMs = Math.max(1000, Number(getEnv("MCP_BG_MAX_MS")) || 60000);
const preexisting = new Set(
  (getEnv("MCP_BG_PREEXISTING_PIDS") || "")
    .split(",")
    .map((s) => Number(s))
    .filter((n) => Number.isFinite(n) && n > 0),
);

const STUDIO_RE = /(?:^|\/)RobloxStudio(?:\s|$)/;
const NON_STUDIO_RE = /RobloxStudio(?:Installer|Launcher|Updater)/i;
const ws = $.NSWorkspace.sharedWorkspace;
const nc = ws.notificationCenter;
const fm = $.NSFileManager.defaultManager;

const testPids = new Set();
const hiddenPids = new Set();
let userSwitchedApp = false;
let focusRestored = 0;
let restoringFocusUntil = 0;
let lastTestFocusAt = 0;
// Start of this and the previous pass: a slow app can hold a pass up, so
// "recent" is judged from the last time the watcher really looked.
let passAt = Date.now();
let previousPassAt = passAt;
const firstHideAt = new Map();
// Studio processes looked up so far. Listing every process takes ps a quarter
// of a second on a busy Mac, so only new Studio pids are ever asked about.
const known = new Map();
let watcherError = undefined;
const startedAt = Date.now();

function runPs(pids) {
  try {
    const task = $.NSTask.alloc.init;
    task.executableURL = $.NSURL.fileURLWithPath("/bin/ps");
    task.arguments = $(["-o", "pid=,ppid=,command=", "-p", pids.join(",")]);
    const pipe = $.NSPipe.pipe;
    task.standardOutput = pipe;
    task.standardError = $.NSPipe.pipe;
    task.launchAndReturnError(null);
    const data = pipe.fileHandleForReading.readDataToEndOfFile;
    task.waitUntilExit;
    const str = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
    return !isObjcNil(str) ? ObjC.unwrap(str) : "";
  } catch (e) {
    watcherError = String(e);
    return "";
  }
}

function isStudioCmd(cmd) {
  return STUDIO_RE.test(cmd) && !NON_STUDIO_RE.test(cmd);
}

function parsePs(stdout) {
  const list = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    list.push({ pid, ppid, command: m[3] });
  }
  return list;
}

function runningStudioPids() {
  const pids = [];
  const apps = ws.runningApplications;
  for (let i = 0; i < apps.count; i++) {
    const app = apps.objectAtIndex(i);
    const url = app.executableURL;
    if (!isObjcNil(url) && ObjC.unwrap(url.lastPathComponent) === "RobloxStudio") pids.push(Number(app.processIdentifier));
  }
  return pids;
}

function learnStudios(extraPid) {
  const running = runningStudioPids();
  if (extraPid && !running.includes(extraPid)) running.push(extraPid);
  let fresh = running.filter((pid) => pid > 0 && pid !== editPid && !known.has(pid));
  // A parent that isn't listed as an app yet is looked up from its child.
  for (let depth = 0; depth < 8 && fresh.length > 0; depth++) {
    const entries = parsePs(runPs(fresh)).filter((entry) => isStudioCmd(entry.command));
    for (const entry of entries) known.set(entry.pid, entry);
    fresh = entries
      .map((entry) => entry.ppid)
      .filter((pid) => pid > 1 && pid !== editPid && !known.has(pid));
  }
}

function findDescendants(byPid, list) {
  const found = [];
  for (const entry of list) {
    if (entry.pid === editPid || !isStudioCmd(entry.command)) continue;
    let cur = entry;
    const seen = new Set([entry.pid]);
    for (let depth = 0; depth < 8; depth++) {
      const ppid = cur.ppid;
      if (ppid === editPid) {
        found.push(entry.pid);
        break;
      }
      if (ppid <= 1 || seen.has(ppid)) break;
      seen.add(ppid);
      const parent = byPid.get(ppid);
      if (!parent || !isStudioCmd(parent.command)) break;
      cur = parent;
    }
  }
  return found;
}

function isFinder(pid) {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  return !isObjcNil(app) && ObjC.unwrap(app.bundleIdentifier) === "com.apple.finder";
}

function beginPass() {
  previousPassAt = passAt;
  passAt = Date.now();
}

function clickedRecently() {
  // kCGEventSourceStateHIDSystemState = 1, kCGEventLeftMouseDown = 1
  return Number($.CGEventSourceSecondsSinceLastEventType(1, 1)) < 0.6 + (Date.now() - previousPassAt) / 1000;
}

function hidePid(pid, trackTest) {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (isObjcNil(app) || app.isTerminated) return;
  if (!app.isHidden) {
    const hid = Boolean(app.hide);
    if (!firstHideAt.has(pid)) firstHideAt.set(pid, Date.now());
    // The next pass simply tries again. System Events waits for the app to
    // answer, which a launching Studio does late, so it is only a last resort.
    if (!hid && !app.isHidden && Date.now() - firstHideAt.get(pid) > ${SLOW_HIDE_FALLBACK_MS}) {
      try {
        const se = Application("System Events");
        const procs = se.processes.whose({ unixId: pid })();
        if (procs.length > 0) procs[0].visible = false;
      } catch (e) {}
    }
  }
  if (trackTest && app.isHidden) {
    hiddenPids.add(pid);
  }
}

function restoreFocus(expectedTestPid) {
  if (userSwitchedApp || savedFrontmostPid === null || savedFrontmostPid === expectedTestPid) return;
  const savedApp = $.NSRunningApplication.runningApplicationWithProcessIdentifier(savedFrontmostPid);
  if (isObjcNil(savedApp) || savedApp.isTerminated) return;
  const afterHide = ws.frontmostApplication;
  if (!isObjcNil(afterHide) && Number(afterHide.processIdentifier) === savedFrontmostPid) {
    focusRestored++;
    return;
  }
  restoringFocusUntil = Date.now() + 150;
  // NSApplicationActivateIgnoringOtherApps (1 << 1)
  savedApp.activateWithOptions(2);
  const after = ws.frontmostApplication;
  if (isObjcNil(after) || Number(after.processIdentifier) !== savedFrontmostPid) {
    try {
      const se = Application("System Events");
      const procs = se.processes.whose({ unixId: savedFrontmostPid })();
      if (procs.length > 0) procs[0].frontmost = true;
    } catch (e) {}
  }
  focusRestored++;
}

function checkFrontmost(frontPid) {
  if (!frontPid || frontPid <= 0) return;
  // Give focus back and leave the hiding to the next pass: hiding an app that
  // is still active makes macOS pick the next app itself, usually Finder.
  if (testPids.has(frontPid)) {
    lastTestFocusAt = Date.now();
    restoreFocus(frontPid);
    if (userSwitchedApp || savedFrontmostPid === null) hidePid(frontPid, true);
    return;
  }
  if (frontPid === editPid) {
    lastTestFocusAt = Date.now();
    restoreFocus(editPid);
    if (editWasHidden) {
      hidePid(editPid, false);
    }
    return;
  }
  // macOS falls back to Finder when the active test window goes away. Without a
  // click that is not the user's choice, so give focus back.
  if (
    !userSwitchedApp && savedFrontmostPid !== null && frontPid !== savedFrontmostPid &&
    previousPassAt - lastTestFocusAt <= ${FINDER_FALLBACK_WINDOW_MS} && isFinder(frontPid) && !clickedRecently()
  ) {
    restoreFocus(frontPid);
    return;
  }
  if (savedFrontmostPid !== null && frontPid !== savedFrontmostPid && Date.now() > restoringFocusUntil) {
    userSwitchedApp = true;
  }
}

function refreshAndEnforce(extraPid) {
  beginPass();
  if (parentPid > 0 && $.kill(parentPid, 0) !== 0) {
    return false; // parent Node server exited; stop cleanly
  }
  learnStudios(extraPid);
  const descendants = findDescendants(known, Array.from(known.values()));
  const front = ws.frontmostApplication;
  const frontPid = !isObjcNil(front) ? Number(front.processIdentifier) : null;
  for (const pid of descendants) {
    if (!preexisting.has(pid)) testPids.add(pid);
  }
  checkFrontmost(frontPid);
  for (const pid of testPids) {
    if (pid !== frontPid) hidePid(pid, true);
  }
  if (editWasHidden) {
    hidePid(editPid, false);
  }
  return true;
}

ObjC.registerSubclass({
  name: "MCPBackgroundPlaytestWatcher",
  methods: {
    "onActivate:": {
      types: ["void", ["id"]],
      implementation: function(note) {
        const info = !isObjcNil(note) ? note.userInfo : null;
        const app = !isObjcNil(info) ? info.objectForKey($.NSWorkspaceApplicationKey) : null;
        const pid = !isObjcNil(app) ? Number(app.processIdentifier) : null;
        if (pid && !testPids.has(pid) && pid !== savedFrontmostPid && pid !== editPid) {
          // Brand-new child may activate before the 50ms poll saw it; check parentage now.
          refreshAndEnforce(pid);
        } else if (pid) {
          beginPass();
          checkFrontmost(pid);
        }
      }
    },
    "onUnhide:": {
      types: ["void", ["id"]],
      implementation: function(note) {
        const info = !isObjcNil(note) ? note.userInfo : null;
        const app = !isObjcNil(info) ? info.objectForKey($.NSWorkspaceApplicationKey) : null;
        const pid = !isObjcNil(app) ? Number(app.processIdentifier) : null;
        if (pid && testPids.has(pid)) {
          hidePid(pid, true);
        } else if (pid && pid === editPid && editWasHidden) {
          hidePid(editPid, false);
        }
      }
    },
    "onLaunch:": {
      types: ["void", ["id"]],
      implementation: function(note) {
        const info = !isObjcNil(note) ? note.userInfo : null;
        const app = !isObjcNil(info) ? info.objectForKey($.NSWorkspaceApplicationKey) : null;
        const pid = !isObjcNil(app) ? Number(app.processIdentifier) : null;
        if (pid && !preexisting.has(pid)) {
          refreshAndEnforce(pid);
        }
      }
    },
    "onTick:": {
      types: ["void", ["id"]],
      implementation: function(timer) {
        const shouldStop =
          (stopFile && fm.fileExistsAtPath(stopFile)) ||
          Date.now() - startedAt >= maxDurationMs;
        const alive = refreshAndEnforce();
        if (shouldStop || !alive) {
          timer.invalidate;
          $.CFRunLoopStop($.CFRunLoopGetCurrent());
        }
      }
    }
  }
});

const observer = $.MCPBackgroundPlaytestWatcher.alloc.init;
nc.addObserverSelectorNameObject(observer, "onActivate:", $.NSWorkspaceDidActivateApplicationNotification, null);
nc.addObserverSelectorNameObject(observer, "onUnhide:", $.NSWorkspaceDidUnhideApplicationNotification, null);
nc.addObserverSelectorNameObject(observer, "onLaunch:", $.NSWorkspaceDidLaunchApplicationNotification, null);
refreshAndEnforce();
$.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(0.05, observer, "onTick:", null, true);
$.CFRunLoopRun();
nc.removeObserver(observer);

JSON.stringify({
  hiddenPids: Array.from(hiddenPids),
  focusRestored,
  userSwitchedApp,
  error: watcherError,
});
`;

function createDefaultMacosAdapter(): MacosBackgroundAdapter {
  return {
    platform: process.platform,
    async listProcesses(): Promise<MacosProcessEntry[]> {
      const { stdout } = await execFileAsync('/bin/ps', ['-axo', 'pid=,ppid=,command='], {
        timeout: 5_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return parseMacosPsOutput(stdout);
    },
    async preflight(candidatePids: number[], queryWindows: boolean): Promise<MacosPreflightSnapshot> {
      const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MACOS_PREFLIGHT_JXA], {
        timeout: 5_000,
        maxBuffer: 2 * 1024 * 1024,
        env: {
          ...process.env,
          MCP_BG_CANDIDATE_PIDS: candidatePids.join(','),
          MCP_BG_QUERY_WINDOWS: queryWindows ? '1' : '0',
        },
      });
      const parsed = JSON.parse(stdout.trim()) as MacosPreflightSnapshot;
      return {
        axTrusted: Boolean(parsed.axTrusted),
        frontPid: typeof parsed.frontPid === 'number' && Number.isFinite(parsed.frontPid) ? parsed.frontPid : null,
        apps: parsed.apps && typeof parsed.apps === 'object' ? parsed.apps : {},
      };
    },
    async startWatcher({ editPid, editWasHidden, savedFrontmostPid, preexistingDescendants, maxDurationMs }) {
      const stopFile = path.join(os.tmpdir(), `rsmcp-bg-stop-${randomUUID()}`);
      const child: ChildProcess = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MACOS_WATCHER_JXA], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          MCP_BG_EDIT_PID: String(editPid),
          MCP_BG_EDIT_WAS_HIDDEN: editWasHidden ? '1' : '0',
          MCP_BG_SAVED_FRONT_PID: savedFrontmostPid !== null ? String(savedFrontmostPid) : '',
          MCP_BG_PARENT_PID: String(process.pid),
          MCP_BG_STOP_FILE: stopFile,
          MCP_BG_MAX_MS: String(maxDurationMs),
          MCP_BG_PREEXISTING_PIDS: preexistingDescendants.join(','),
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
      let exited = false;
      const exitPromise = new Promise<void>((resolve) => {
        child.once('close', () => { exited = true; resolve(); });
        child.once('error', () => { exited = true; resolve(); });
      });

      let stopped = false;
      return {
        async stop(): Promise<MacosWatcherSummary> {
          if (stopped) {
            return { hiddenPids: [], focusRestored: 0, userSwitchedApp: false };
          }
          stopped = true;
          try {
            if (!exited) {
              try { fs.writeFileSync(stopFile, ''); } catch { /* ignore */ }
              await Promise.race([
                exitPromise,
                new Promise<void>((resolve) => setTimeout(resolve, 600)),
              ]);
              if (!exited) {
                try { child.kill('SIGTERM'); } catch { /* ignore */ }
                await Promise.race([
                  exitPromise,
                  new Promise<void>((resolve) => setTimeout(resolve, 300)),
                ]);
              }
              if (!exited) {
                try { child.kill('SIGKILL'); } catch { /* ignore */ }
                await exitPromise;
              }
            }
          } finally {
            try { fs.rmSync(stopFile, { force: true }); } catch { /* ignore */ }
          }
          const trimmed = stdout.trim();
          if (trimmed) {
            try {
              const parsed = JSON.parse(trimmed) as Partial<MacosWatcherSummary>;
              return {
                hiddenPids: Array.isArray(parsed.hiddenPids) ? parsed.hiddenPids.filter((n): n is number => typeof n === 'number') : [],
                focusRestored: typeof parsed.focusRestored === 'number' ? parsed.focusRestored : 0,
                userSwitchedApp: Boolean(parsed.userSwitchedApp),
                ...(typeof parsed.error === 'string' && parsed.error ? { error: parsed.error } : {}),
              };
            } catch {
              // Fall through to stderr reporting below.
            }
          }
          return {
            hiddenPids: [],
            focusRestored: 0,
            userSwitchedApp: false,
            ...(stderr.trim() ? { error: stderr.trim().slice(0, 400) } : {}),
          };
        },
      };
    },
  };
}

export const ACCESSIBILITY_MISSING_MESSAGE =
  'Multiplayer test windows could not be hidden because macOS Accessibility permission is not granted to the MCP host. ' +
  'Grant Accessibility access in System Settings > Privacy & Security > Accessibility to keep background multiplayer tests hidden.';

function noopHandle(report: MacosBackgroundGuardReport): MacosBackgroundGuardHandle {
  return {
    isActive: false,
    async stop() {
      return report;
    },
    keepForGrace() {
      return report;
    },
  };
}

export async function startMacosPlaytestBackgroundGuard(options: {
  instance: MacosEditInstanceHint;
  managedPid?: number;
  getManagedPid?: () => Promise<number | undefined>;
  readyTimeoutMs: number;
  postReadyGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  adapter?: MacosBackgroundAdapter;
}): Promise<MacosBackgroundGuardHandle> {
  const adapter = options.adapter ?? createDefaultMacosAdapter();
  if (adapter.platform !== 'darwin') {
    return noopHandle({ status: 'not_darwin' });
  }
  if (isMacosBackgroundPlaytestDisabled(options.env)) {
    return noopHandle({ status: 'disabled', reason: 'disabled_by_env' });
  }

  try {
    const managedPid = options.managedPid ?? (options.getManagedPid ? await options.getManagedPid() : undefined);
    const processes = await adapter.listProcesses();
    const candidates = findMacosEditStudioCandidates(processes);
    const emptyTitles = new Map<number, string[]>();
    let editPid = findMacosEditStudioPid(options.instance, processes, emptyTitles, managedPid);
    const candidatePids = editPid !== undefined
      ? [editPid]
      : candidates.map((c) => c.pid);

    if (candidatePids.length === 0) {
      return noopHandle({ status: 'skipped', reason: 'edit_process_not_found' });
    }

    const needWindowTitles = editPid === undefined;
    const preflight = await adapter.preflight(candidatePids, needWindowTitles);

    if (editPid === undefined) {
      const titlesByPid = new Map<number, string[]>();
      for (const [pidStr, state] of Object.entries(preflight.apps)) {
        titlesByPid.set(Number(pidStr), state.windows ?? []);
      }
      editPid = findMacosEditStudioPid(options.instance, processes, titlesByPid, managedPid);
      if (editPid === undefined) {
        return noopHandle(preflight.axTrusted
          ? { status: 'skipped', reason: 'edit_process_not_found' }
          : {
            status: 'accessibility_missing',
            reason: 'accessibility_permission_missing',
            message: ACCESSIBILITY_MISSING_MESSAGE,
          });
      }
    }

    const editState = preflight.apps[String(editPid)];
    if (!editState) {
      return noopHandle({ status: 'skipped', reason: 'edit_process_not_found' });
    }

    // Only hide new test windows when the edit Studio was hidden or not frontmost at start.
    const shouldHide = editState.isHidden || !editState.isActive;
    if (!shouldHide) {
      return noopHandle({ status: 'not_needed', reason: 'edit_studio_frontmost', editPid });
    }

    if (!preflight.axTrusted) {
      return noopHandle({
        status: 'accessibility_missing',
        reason: 'accessibility_permission_missing',
        message: ACCESSIBILITY_MISSING_MESSAGE,
        editPid,
      });
    }

    const savedFrontmostPid = preflight.frontPid !== editPid ? preflight.frontPid : null;
    const preexistingDescendants = findMacosDescendantStudioPids(editPid, processes);
    const graceHeadroomMs = Math.max(0, options.postReadyGraceMs ?? DEFAULT_POST_READY_GRACE_MS);
    const watcher = await adapter.startWatcher({
      editPid,
      editWasHidden: editState.isHidden,
      savedFrontmostPid,
      preexistingDescendants,
      maxDurationMs: Math.max(15_000, options.readyTimeoutMs + graceHeadroomMs + 15_000),
    });

    let stopPromise: Promise<MacosBackgroundGuardReport> | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let settledCallback: (() => void) | undefined;

    const doStop = (): Promise<MacosBackgroundGuardReport> => {
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      if (!stopPromise) {
        stopPromise = watcher.stop().then((summary): MacosBackgroundGuardReport => {
          const cb = settledCallback;
          settledCallback = undefined;
          cb?.();
          return summary.error && summary.hiddenPids.length === 0
            ? {
              status: 'error',
              reason: 'watcher_failed',
              message: `Multiplayer test windows could not be hidden: ${summary.error}`,
              editPid,
              savedFrontmostPid,
            }
            : {
              status: 'active',
              editPid,
              savedFrontmostPid,
              hiddenPids: summary.hiddenPids,
              focusRestored: summary.focusRestored,
              userSwitchedApp: summary.userSwitchedApp,
            };
        });
      }
      return stopPromise;
    };

    return {
      isActive: true,
      stop: doStop,
      keepForGrace(graceMs: number, onStopped?: () => void): MacosBackgroundGuardReport {
        if (stopPromise) {
          onStopped?.();
          return { status: 'active', editPid, savedFrontmostPid, graceMs: 0 };
        }
        settledCallback = onStopped;
        const boundedGraceMs = Math.max(0, graceMs);
        graceTimer = setTimeout(() => {
          graceTimer = undefined;
          void doStop();
        }, boundedGraceMs);
        graceTimer.unref?.();
        return {
          status: 'active',
          editPid,
          savedFrontmostPid,
          graceMs: boundedGraceMs,
        };
      },
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const isPermissionError = /not allowed assistive access|-1719|-25211|-1743|Not authorized to send Apple events/iu.test(detail);
    return noopHandle(isPermissionError
      ? {
        status: 'accessibility_missing',
        reason: 'accessibility_permission_missing',
        message: ACCESSIBILITY_MISSING_MESSAGE,
      }
      : {
        status: 'error',
        reason: 'macos_background_error',
        message: `Multiplayer test windows could not be hidden: ${detail}`,
      });
  }
}
