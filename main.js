const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

/**
 * Load project `.env` into `process.env` (Electron does not do this automatically).
 * Keys already set in the environment are left unchanged (same as dotenv default).
 */
function loadLocalEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    let text = fs.readFileSync(envPath, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    for (let line of text.split(/\r?\n/)) {
      line = line.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key) {
        // Project `.env` should win over inherited shell vars (e.g. empty APP_PASSWORD in IDE).
        process.env[key] = val;
      }
    }
  } catch {
    // ignore missing or unreadable .env
  }
}

loadLocalEnv();

const winEmbed = require('./win-embed');

/** @type {BrowserWindow | null} */
let mainWindow = null;

/** @type {{ hwnd: unknown, child: import('child_process').ChildProcess | null } | null} */
let embedState = null;

/** @type {{ x: number, y: number, width: number, height: number } | null} */
let lastSlotBounds = null;

/** Polls for Snipping / Win+Shift+S and hides the native embed when display-affinity is not honored by the OS. */
let embedCaptureSuppressionTimer = null;
/** @type {boolean} */
let embedHiddenForCapture = false;
/** Last `Date.now()` when a capture threat was seen (`shouldHide…` was true). Used to debounce show. */
let captureSuppressLastThreatAt = 0;

/** Require this many ms with no capture threat before showing the embed again (avoids hide/show flicker). */
const CAPTURE_SUPPRESS_RELEASE_MS = 850;

/** Poll fast enough to catch Win+Shift+S / PrintScreen transitions even when focus stays on this app. */
const CAPTURE_SUPPRESS_POLL_MS = 50;

/** Throttle `SetWindowDisplayAffinity` re-walk when host/embed capture flags disagree (AnyDesk, …). */
let lastEmbedCapturePolicyRepairAt = 0;
const EMBED_CAPTURE_POLICY_REPAIR_MS = 400;

/**
 * Brief delay after embed attach before `SW_HIDE` on policy mismatch so WDA/injection
 * can settle (avoids a flash of permanent-looking blank).
 */
const EMBED_POST_ATTACH_GRACE_MS = 700;

/** @type {number} */
let embedMountedAt = 0;

let workspaceUnlocked = false;

/** Mirrors `BrowserWindow.setContentProtection`; used when `isContentProtected()` is unavailable. */
let mainContentProtectionEnabled = true;

/**
 * @returns {boolean}
 */
function isMainContentProtectionOn() {
  if (!mainWindow) return mainContentProtectionEnabled;
  if (typeof mainWindow.isContentProtected === 'function') {
    try {
      return !!mainWindow.isContentProtected();
    } catch {
      // ignore
    }
  }
  return mainContentProtectionEnabled;
}

/**
 * Apply Electron host protection and keep the native embed aligned (WDA + refresh, or cleared).
 * @param {boolean} enabled
 */
function applyMainWindowContentProtection(enabled) {
  mainContentProtectionEnabled = !!enabled;
  if (mainWindow) {
    mainWindow.setContentProtection(mainContentProtectionEnabled);
  }
  syncEmbedContentProtectionWithMain();
}

/** Re-run embed Win32 policy when host `setContentProtection` changes. */
function syncEmbedContentProtectionWithMain() {
  if (!embedState?.hwnd) return;
  const on = isMainContentProtectionOn();
  try {
    winEmbed.configureEmbedContentMirroring(embedState.hwnd, on);
  } catch {
    // ignore
  }
  if (!on) {
    captureSuppressLastThreatAt = 0;
    showEmbedAfterCaptureIfNeeded();
  }
}

function getExpectedPassword() {
  return process.env.APP_PASSWORD != null ? String(process.env.APP_PASSWORD) : 'secret';
}

function verifyPassword(input) {
  const expected = getExpectedPassword();
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(input ?? ''), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Keep the renderer embed slot in sync with the native overlay: same visibility for
 * capture suppression, teardown, and successful attach.
 * @param {boolean} visible
 * @param {'capture' | 'cleared' | 'active'} reason
 */
function notifyEmbedPairVisibility(visible, reason) {
  if (!mainWindow?.webContents) return;
  try {
    mainWindow.webContents.send('embed-pair-visibility', { visible: !!visible, reason });
  } catch {
    // ignore
  }
}

function hideEmbedForCaptureIfNeeded() {
  if (!embedState?.hwnd || embedHiddenForCapture) return;
  embedHiddenForCapture = true;
  winEmbed.setEmbedVisibleForScreenCapture(embedState.hwnd, false);
  notifyEmbedPairVisibility(false, 'capture');
}

function showEmbedAfterCaptureIfNeeded() {
  if (!embedState?.hwnd || !embedHiddenForCapture) return;
  embedHiddenForCapture = false;
  winEmbed.setEmbedVisibleForScreenCapture(
    embedState.hwnd,
    true,
    isMainContentProtectionOn()
  );
  applyEmbedLayout();
  notifyEmbedPairVisibility(true, 'active');
}

/**
 * @param {{ restoreAfterCapture?: boolean }} [opts]
 * When `restoreAfterCapture` is false (e.g. `clearEmbed`), do not reshow the native
 * embed — `embedState` is still set for a moment and a restore would flash before teardown.
 */
function stopEmbedCaptureSuppressionTimer(opts = {}) {
  const restore = opts.restoreAfterCapture !== false;
  if (embedCaptureSuppressionTimer) {
    clearInterval(embedCaptureSuppressionTimer);
    embedCaptureSuppressionTimer = null;
  }
  captureSuppressLastThreatAt = 0;
  lastEmbedCapturePolicyRepairAt = 0;
  if (restore) {
    try {
      showEmbedAfterCaptureIfNeeded();
    } catch {
      // ignore
    }
  } else {
    embedHiddenForCapture = false;
  }
}

function tickEmbedCaptureSuppression() {
  if (!embedState?.hwnd || !mainWindow) return;
  const parentBuf = mainWindow.getNativeWindowHandle();
  const parentHwnd = winEmbed.hwndFromElectronHandle(parentBuf);
  if (!parentHwnd) return;

  const now = Date.now();

  let policyMismatch = false;
  try {
    policyMismatch = winEmbed.isEmbedCapturePolicyWeakerThanHost(parentHwnd, embedState.hwnd);
  } catch {
    policyMismatch = false;
  }
  if (policyMismatch && now - lastEmbedCapturePolicyRepairAt >= EMBED_CAPTURE_POLICY_REPAIR_MS) {
    lastEmbedCapturePolicyRepairAt = now;
    try {
      winEmbed.reapplyEmbeddedCaptureExclusion(embedState.hwnd);
    } catch {
      // ignore
    }
  }

  // Chromium capturer count (WebRTC / getDisplayMedia). Native Zoom/Teams capture
  // often leaves this false; win-embed also detects meeting share UI by window title.
  let webContentsCaptured = false;
  try {
    const wc = mainWindow.webContents;
    if (wc && typeof wc.isBeingCaptured === 'function') {
      webContentsCaptured = !!wc.isBeingCaptured();
    }
  } catch {
    webContentsCaptured = false;
  }

  const hostContentProtection = isMainContentProtectionOn();
  const heuristicCapture =
    webContentsCaptured ||
    winEmbed.shouldHideEmbeddedForScreenCapture(parentHwnd, embedState.hwnd);

  const pastPostAttachGrace =
    embedMountedAt > 0 && now - embedMountedAt >= EMBED_POST_ATTACH_GRACE_MS;

  let injectBroken = false;
  try {
    const h = embedState.hwnd;
    injectBroken = winEmbed.isAffinityInjectBrokenForEmbedHwnd(
      typeof h === 'number' ? h : Number(h)
    );
  } catch {
    injectBroken = false;
  }

  // With `setContentProtection(true)`, hide the native embed when its subtree still lacks
  // capture exclude — unless remote injection already failed (WPM 998 / no user32 base):
  // then policy would read "leak" forever while we can never fix it, so do not `SW_HIDE`.
  const wantHide =
    heuristicCapture ||
    (hostContentProtection && policyMismatch && pastPostAttachGrace && !injectBroken);

  if (wantHide) {
    captureSuppressLastThreatAt = now;
    hideEmbedForCaptureIfNeeded();
    return;
  }

  if (!embedHiddenForCapture) return;

  if (now - captureSuppressLastThreatAt >= CAPTURE_SUPPRESS_RELEASE_MS) {
    captureSuppressLastThreatAt = 0;
    showEmbedAfterCaptureIfNeeded();
  }
}

function startEmbedCaptureSuppressionTimer() {
  stopEmbedCaptureSuppressionTimer();
  captureSuppressLastThreatAt = 0;
  embedCaptureSuppressionTimer = setInterval(tickEmbedCaptureSuppression, CAPTURE_SUPPRESS_POLL_MS);
}

function clearEmbed() {
  stopEmbedCaptureSuppressionTimer({ restoreAfterCapture: false });
  embedMountedAt = 0;
  const state = embedState;
  embedState = null;
  if (!state) return;
  try {
    winEmbed.shutdownEmbedded(state);
  } catch {
    // ignore
  }
  notifyEmbedPairVisibility(false, 'cleared');
}

function applyEmbedLayout() {
  if (!embedState?.hwnd || !mainWindow) return;

  const parentBuf = mainWindow.getNativeWindowHandle();
  const parentHwnd = winEmbed.hwndFromElectronHandle(parentBuf);
  if (!parentHwnd) return;
  const parentClient = winEmbed.getClientSize(parentHwnd);

  if (lastSlotBounds) {
    const { x, y, width, height } = lastSlotBounds;
    winEmbed.moveEmbedded(embedState.hwnd, parentHwnd, x, y, width, height);
  } else {
    winEmbed.moveEmbedded(embedState.hwnd, parentHwnd, 0, 0, parentClient.w, parentClient.h);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 720,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'login.html'));

  // OS-level capture exclusion on the host; native embed is mirrored in win-embed + tick below.
  applyMainWindowContentProtection(true);

  mainWindow.on('resize', applyEmbedLayout);
  // Owned overlay windows live in screen coordinates, so dragging the host shifts
  // the slot's screen position even though the renderer-reported client coords
  // don't change. Re-apply the layout on every move tick.
  mainWindow.on('move', applyEmbedLayout);
  mainWindow.on('moved', applyEmbedLayout);

  // Detach / terminate the embed while the native host HWND still exists.
  // Relying only on `before-quit` can run too late — the owned app would stay on screen.
  mainWindow.on('close', () => {
    clearEmbed();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  clearEmbed();
});

ipcMain.handle('unlock-workspace', (event, password) => {
  if (!verifyPassword(password)) {
    return { ok: false };
  }
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) {
    return { ok: false };
  }
  workspaceUnlocked = true;
  win.loadFile(path.join(__dirname, 'renderer', 'host.html'));
  return { ok: true };
});

ipcMain.handle('is-workspace-unlocked', () => workspaceUnlocked);

ipcMain.handle('get-embed-defaults', () => ({
  exePath: process.env.EXE_PATH ?? '',
  cliArgs: process.env.EXE_ARGS ?? ''
}));

ipcMain.handle('set-content-protection', (_event, enabled) => {
  if (!mainWindow) return { ok: false, error: 'No window' };
  applyMainWindowContentProtection(!!enabled);
  return { ok: true, enabled: isMainContentProtectionOn() };
});

ipcMain.handle('get-content-protection', () => ({
  ok: true,
  enabled: isMainContentProtectionOn()
}));

function parseCliArgs(cliArgs) {
  if (cliArgs == null) return [];
  const s = String(cliArgs).trim();
  if (!s) return [];
  const parts = s.match(/[^\s"]+|"[^"]*"/g);
  return (parts || []).map((t) => t.replace(/^"|"$/g, ''));
}

ipcMain.handle('start-embedded-app', async (_event, payload) => {
  if (!mainWindow) return { ok: false, error: 'No window' };

  clearEmbed();
  lastSlotBounds = null;

  const exePath =
    payload && typeof payload === 'object' && payload.exePath != null
      ? String(payload.exePath).trim()
      : typeof payload === 'string'
        ? String(payload).trim()
        : '';
  const cliArgs =
    payload && typeof payload === 'object' && payload.cliArgs != null ? payload.cliArgs : '';

  const target =
    exePath ||
    process.env.EXE_PATH ||
    // cmd.exe keeps the same PID as the console window; many .exe launchers exit immediately.
    'C:\\Windows\\System32\\cmd.exe';

  const argv = parseCliArgs(cliArgs);
  const finalArgv =
    argv.length > 0
      ? argv
      : target.toLowerCase().endsWith('\\cmd.exe') || target.toLowerCase() === 'cmd.exe'
        ? ['/k']
        : [];

  try {
    const parentBuf = mainWindow.getNativeWindowHandle();
    const { child, hwnd } = await winEmbed.spawnAndEmbed(parentBuf, target, finalArgv, {
      mirrorContentProtection: isMainContentProtectionOn()
    });
    embedState = { child, hwnd };
    embedMountedAt = Date.now();
    applyEmbedLayout();
    startEmbedCaptureSuppressionTimer();
    const mountedHwnd = hwnd;
    for (const delay of [0, 120, 400, 1000, 2200]) {
      setTimeout(() => {
        if (!embedState || embedState.hwnd !== mountedHwnd) return;
        try {
          winEmbed.reapplyEmbeddedCaptureExclusion(mountedHwnd);
        } catch {
          // ignore
        }
      }, delay);
    }
    notifyEmbedPairVisibility(true, 'active');
    mainWindow.webContents.send('embed-state', { ok: true, path: target });
    return { ok: true, path: target };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    mainWindow.webContents.send('embed-state', { ok: false, error: message });
    return { ok: false, error: message };
  }
});

ipcMain.on('embed-slot-bounds', (_event, bounds) => {
  if (!bounds || typeof bounds !== 'object') return;
  const x = Number(bounds.x);
  const y = Number(bounds.y);
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  if ([x, y, width, height].some((n) => Number.isNaN(n))) return;
  lastSlotBounds = { x, y, width, height };
  applyEmbedLayout();
});
