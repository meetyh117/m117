const koffi = require('koffi');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const DEBUG = process.env.WIN_EMBED_DEBUG !== '0';
function dbg(...args) {
  if (DEBUG) console.log('[win-embed]', ...args);
}

/** Same log line at most once per `intervalMs` (per key) when WIN_EMBED_DEBUG is on. */
const dbgThrottleAt = new Map();
function dbgThrottled(key, intervalMs, ...args) {
  if (!DEBUG) return;
  const now = Date.now();
  const prev = dbgThrottleAt.get(key);
  if (prev != null && now - prev < intervalMs) return;
  dbgThrottleAt.set(key, now);
  dbg(...args);
}

const user32 = koffi.load('user32.dll');
const kernel32 = koffi.load('kernel32.dll');
const psapi = koffi.load('psapi.dll');
const advapi32 = koffi.load('advapi32.dll');
const ntdll = koffi.load('ntdll.dll');

const DWORD = koffi.alias('DWORD', 'uint32_t');
const RECT = koffi.struct('RECT', {
  left: 'int32',
  top: 'int32',
  right: 'int32',
  bottom: 'int32'
});

/** Win32 HWND is an integer handle; koffi cannot cast arbitrary numbers to `void *`, so use `uintptr_t`. */
const HWND = koffi.alias('HWND', 'uintptr_t');

const POINT = koffi.struct('POINT', { x: 'int32', y: 'int32' });

const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const GWLP_HWNDPARENT = -8;
const WS_POPUP = 0x80000000;
const WS_CHILD = 0x40000000;
const WS_VISIBLE = 0x10000000;
const WS_CAPTION = 0x00c00000;
const WS_THICKFRAME = 0x00040000;
const WS_MINIMIZEBOX = 0x00020000;
const WS_MAXIMIZEBOX = 0x00010000;
const WS_SYSMENU = 0x00080000;
const WS_BORDER = 0x00800000;
const WS_DLGFRAME = 0x00400000;
const WS_MINIMIZE = 0x20000000;

const SWP_NOMOVE = 0x0002;
const SWP_NOSIZE = 0x0001;
const SWP_NOZORDER = 0x0004;
const SWP_FRAMECHANGED = 0x0020;
const SWP_NOACTIVATE = 0x0010;

const SW_SHOWNORMAL = 1;
const SW_RESTORE = 9;
const SW_SHOWNOACTIVATE = 4;
const SW_HIDE = 0;

/** @see SetWindowDisplayAffinity — align with Electron `setContentProtection(true)` (Win10 2004+). */
const WDA_NONE = 0x00000000;
const WDA_EXCLUDEFROMCAPTURE = 0x00000011;

const WS_EX_NOACTIVATE = 0x08000000;
const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_APPWINDOW = 0x00040000;
const WS_EX_TOPMOST = 0x00000008;

const GetWindowThreadProcessId = user32.func(
  'uint32 __stdcall GetWindowThreadProcessId(HWND hWnd, _Out_ DWORD *lpdwProcessId)'
);
/** @see GetWindow — GW_OWNER for walking owned top-level windows (popups, dialogs, …). */
const GW_OWNER = 4;
const GetWindow = user32.func('HWND __stdcall GetWindow(HWND hWnd, uint32 uCmd)');
const GetForegroundWindow = user32.func('HWND __stdcall GetForegroundWindow()');
const GetAsyncKeyState = user32.func('int16 __stdcall GetAsyncKeyState(int vKey)');
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(HWND hWnd)');
const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(HWND hwnd, intptr_t lParam)');
const EnumWindows = user32.func(
  'bool __stdcall EnumWindows(EnumWindowsProc *lpEnumFunc, intptr_t lParam)'
);
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(HWND hWnd, _Out_ RECT *lprc)');
const SetParent = user32.func('HWND __stdcall SetParent(HWND hWndChild, HWND hWndNewParent)');
const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(HWND hWnd, int nIndex)');
const SetWindowLongPtrW = user32.func(
  'intptr_t __stdcall SetWindowLongPtrW(HWND hWnd, int nIndex, intptr_t dwNewLong)'
);
const MoveWindow = user32.func(
  'bool __stdcall MoveWindow(HWND hWnd, int32_t X, int32_t Y, int32_t nWidth, int32_t nHeight, int bRepaint)'
);
const GetClientRect = user32.func('bool __stdcall GetClientRect(HWND hWnd, _Out_ RECT *lprc)');
const SetWindowPos = user32.func(
  'bool __stdcall SetWindowPos(HWND hWnd, HWND hWndInsertAfter, int X, int Y, int cx, int cy, uint32 uFlags)'
);
const ShowWindow = user32.func('bool __stdcall ShowWindow(HWND hWnd, int nCmdShow)');
const ClientToScreen = user32.func(
  'bool __stdcall ClientToScreen(HWND hWnd, _Inout_ POINT *lpPoint)'
);
const PostMessageW = user32.func(
  'bool __stdcall PostMessageW(HWND hWnd, uint32 Msg, uintptr_t wParam, intptr_t lParam)'
);
const RedrawWindow = user32.func(
  'bool __stdcall RedrawWindow(HWND hWnd, void *lprcUpdate, void *hrgnUpdate, uint32 flags)'
);
const GetWindowTextW = user32.func(
  'int __stdcall GetWindowTextW(HWND hWnd, _Out_ char16 *lpString, int nMaxCount)'
);
const GetClassNameW = user32.func(
  'int __stdcall GetClassNameW(HWND hWnd, _Out_ char16 *lpClassName, int nMaxCount)'
);
const SetWindowDisplayAffinity = user32.func(
  'bool __stdcall SetWindowDisplayAffinity(HWND hWnd, DWORD dwAffinity)'
);
const GetWindowDisplayAffinity = user32.func(
  'bool __stdcall GetWindowDisplayAffinity(HWND hWnd, _Out_ DWORD *pdwAffinity)'
);
const EnumChildWindows = user32.func(
  'bool __stdcall EnumChildWindows(HWND hWndParent, EnumWindowsProc *lpEnumFunc, intptr_t lParam)'
);
const GetLastError = kernel32.func('uint32 __stdcall GetLastError()');

const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 0x102;

const PROCESS_CREATE_THREAD = 0x0002;
const PROCESS_QUERY_INFORMATION = 0x0400;
const PROCESS_VM_OPERATION = 0x0008;
const PROCESS_VM_WRITE = 0x0020;
const PROCESS_VM_READ = 0x0010;
const PROCESS_SYNCHRONIZE = 0x00100000;
const PROCESS_INJECT_ACCESS =
  PROCESS_CREATE_THREAD |
  PROCESS_QUERY_INFORMATION |
  PROCESS_VM_OPERATION |
  PROCESS_VM_WRITE |
  PROCESS_VM_READ |
  PROCESS_SYNCHRONIZE;

/** Broader access when minimal rights still yield WriteProcessMemory ERROR_NOACCESS (998). */
const PROCESS_ALL_ACCESS = 0x001f0fff;

const PROCESS_TERMINATE = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

const MEM_COMMIT = 0x1000;
const MEM_RESERVE = 0x2000;
const MEM_RELEASE = 0x8000;
const PAGE_READWRITE = 0x04;
const PAGE_EXECUTE_READ = 0x20;
const PAGE_EXECUTE_READWRITE = 0x40;

const INFINITE = 0xffffffff;

const OpenProcess = kernel32.func(
  'void * __stdcall OpenProcess(uint32 dwDesiredAccess, int bInheritHandle, uint32 dwProcessId)'
);
const QueryFullProcessImageNameW = kernel32.func(
  'bool __stdcall QueryFullProcessImageNameW(void * hProcess, uint32 dwFlags, _Inout_ char16 * lpExeName, _Inout_ uint32 * lpdwSize)'
);
const CloseHandle = kernel32.func('int __stdcall CloseHandle(void * hObject)');
const TerminateProcess = kernel32.func('int __stdcall TerminateProcess(void * hProcess, uint32 uExitCode)');
const VirtualAllocEx = kernel32.func(
  'void * __stdcall VirtualAllocEx(void * hProcess, void * lpAddress, size_t dwSize, uint32 flAllocationType, uint32 flProtect)'
);
const VirtualFreeEx = kernel32.func(
  'int __stdcall VirtualFreeEx(void * hProcess, void * lpAddress, size_t dwSize, uint32 dwFreeType)'
);
const WriteProcessMemory = kernel32.func(
  'int __stdcall WriteProcessMemory(void * hProcess, void * lpBaseAddress, void * lpBuffer, size_t nSize, void * lpNumberOfBytesWritten)'
);
const VirtualProtectEx = kernel32.func(
  'int __stdcall VirtualProtectEx(void * hProcess, void * lpAddress, size_t dwSize, uint32 flNewProtect, void * lpflOldProtect)'
);
const CreateRemoteThread = kernel32.func(
  'void * __stdcall CreateRemoteThread(void * hProcess, void * lpThreadAttributes, size_t dwStackSize, void * lpStartAddress, void * lpParameter, uint32 dwCreationFlags, void * lpThreadId)'
);
const WaitForSingleObject = kernel32.func(
  'uint32 __stdcall WaitForSingleObject(void * hHandle, uint32 dwMilliseconds)'
);
const GetExitCodeThread = kernel32.func(
  'bool __stdcall GetExitCodeThread(void * hThread, _Out_ uint32 * lpExitCode)'
);
const GetModuleHandleA = kernel32.func('void * __stdcall GetModuleHandleA(const char * lpModuleName)');
const GetProcAddress = kernel32.func(
  'void * __stdcall GetProcAddress(void * hModule, const char * lpProcName)'
);
const IsWow64Process = kernel32.func(
  'int __stdcall IsWow64Process(void * hProcess, _Out_ int * Wow64Process)'
);
const GetCurrentProcess = kernel32.func('void * __stdcall GetCurrentProcess()');
const GetProcessId = kernel32.func('uint32 __stdcall GetProcessId(void * Process)');
const SetLastError = kernel32.func('void __stdcall SetLastError(uint32 dwErrCode)');
const CreateToolhelp32Snapshot = kernel32.func(
  'void * __stdcall CreateToolhelp32Snapshot(uint32 dwFlags, uint32 th32ProcessID)'
);
const Module32First = kernel32.func('bool __stdcall Module32First(void * hSnapshot, void * lpme)');
const Module32Next = kernel32.func('bool __stdcall Module32Next(void * hSnapshot, void * lpme)');

/** @see EnumProcessModulesEx — required for WOW64: plain EnumProcessModules omits 32-bit modules. */
const LIST_MODULES_32BIT = 0x01;
const LIST_MODULES_64BIT = 0x02;
const LIST_MODULES_ALL = 0x03;

const TH32CS_SNAPMODULE = 0x00000008;
const TH32CS_SNAPMODULE32 = 0x00000010;

/** sizeof(MODULEENTRY32W) on 64-bit Windows (Pack=8). */
const SIZEOF_MODULEENTRY32W_X64 = 1080;
/** sizeof(MODULEENTRY32W) for 32-bit entries (TH32CS_SNAPMODULE32 snapshot from x64). */
const SIZEOF_MODULEENTRY32W_X86 = 1064;

const EnumProcessModulesEx = psapi.func(
  'bool __stdcall EnumProcessModulesEx(void * hProcess, void * lphModule, uint32 cb, _Out_ uint32 * lpcbNeeded, uint32 dwFilterFlag)'
);
const GetModuleBaseNameW = psapi.func(
  'uint32 __stdcall GetModuleBaseNameW(void * hProcess, void * hModule, _Out_ char16 * lpBaseName, uint32 nSize)'
);
const GetModuleFileNameExW = psapi.func(
  'uint32 __stdcall GetModuleFileNameExW(void * hProcess, void * hModule, _Out_ char16 * lpFilename, uint32 nSize)'
);

const OpenProcessToken = advapi32.func(
  'int __stdcall OpenProcessToken(void * ProcessHandle, uint32 DesiredAccess, _Out_ uint64_t * phToken)'
);
const LookupPrivilegeValueA = advapi32.func(
  'int __stdcall LookupPrivilegeValueA(void * lpSystemName, const char * lpName, _Out_ void * lpLuid)'
);
const AdjustTokenPrivileges = advapi32.func(
  'int __stdcall AdjustTokenPrivileges(void * TokenHandle, int DisableAllPrivileges, void * NewState, uint32 BufferLength, void * PreviousState, void * ReturnLength)'
);

const TOKEN_QUERY = 0x0008;
const TOKEN_ADJUST_PRIVILEGES = 0x0020;
const SE_PRIVILEGE_ENABLED = 0x00000002;

/** NTSTATUS 0 */
const STATUS_SUCCESS = 0;

const NtWriteVirtualMemory = ntdll.func(
  'long __stdcall NtWriteVirtualMemory(void * ProcessHandle, void * BaseAddress, void * Buffer, size_t BufferSize, void * NumberOfBytesWritten)'
);

const WM_SIZE = 0x0005;
const WM_PAINT = 0x000f;
const SIZE_RESTORED = 0;
const RDW_INVALIDATE = 0x0001;
const RDW_ERASE = 0x0004;
const RDW_FRAME = 0x0400;
const RDW_ALLCHILDREN = 0x0080;
const RDW_UPDATENOW = 0x0100;

/**
 * Console-app helpers. The visible window for a console process is owned by `conhost.exe`,
 * which on modern Windows is spawned by `csrss.exe` (NOT as a child of the console app).
 * That means descendant-PID enumeration cannot find it. `AttachConsole` + `GetConsoleWindow`
 * gives us the console HWND directly from the spawned PID.
 */
const AttachConsole = kernel32.func('bool __stdcall AttachConsole(uint32 dwProcessId)');
const FreeConsole = kernel32.func('bool __stdcall FreeConsole()');
const GetConsoleWindow = kernel32.func('HWND __stdcall GetConsoleWindow()');

/**
 * @param {Buffer} buf from BrowserWindow.getNativeWindowHandle()
 * @returns {number | null} HWND as integer (0 = invalid)
 */
function hwndFromElectronHandle(buf) {
  if (!buf || buf.length < 4) return null;
  const addr = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0) >>> 0);
  if (addr === 0n) return null;
  return Number(addr);
}

function rectArea(left, top, right, bottom) {
  return Math.max(0, right - left) * Math.max(0, bottom - top);
}

/** @type {Map<number, unknown>} OpenProcess handles keyed by remote PID (reuse during embed). */
const injectionProcessHandleByPid = new Map();

/**
 * Cached `user32.dll` image base resolution per target PID + WOW64 flag.
 * Without this, every `applyDisplayAffinity` on every HWND re-runs EnumProcessModules +
 * Toolhelp32 and spams logs when resolution fails (e.g. protected / restricted targets).
 */
const remoteUser32BaseMemo = new Map();
const REMOTE_USER32_MEMO_OK_MS = 15 * 60 * 1000;
const REMOTE_USER32_MEMO_FAIL_MS = 5 * 60 * 1000;

/** Throttle noisy WPM/NtWrite failure logs from the capture-refresh timer. */
const remoteWriteFailLogged = new Set();

/**
 * Target PIDs where remote `SetWindowDisplayAffinity` injection failed (998, no user32
 * base, …). Main process skips policy-driven `SW_HIDE` for these so the embed stays
 * visible when capture parity cannot be enforced without SeDebug / elevation.
 */
const affinityInjectKnownBrokenPid = new Set();

function markAffinityInjectBroken(pid) {
  const p = Number(pid) >>> 0;
  if (!p || p === (process.pid >>> 0)) return;
  affinityInjectKnownBrokenPid.add(p);
}

function markAffinityInjectBrokenOk(pid) {
  affinityInjectKnownBrokenPid.delete(Number(pid) >>> 0);
}

/**
 * @param {number} embedHwnd
 * @returns {boolean}
 */
function isAffinityInjectBrokenForEmbedHwnd(embedHwnd) {
  const p = getWindowOwnerPid(embedHwnd);
  if (!p) return false;
  return affinityInjectKnownBrokenPid.has(p >>> 0);
}

function closeInjectionProcessHandles() {
  for (const h of injectionProcessHandleByPid.values()) {
    try {
      CloseHandle(h);
    } catch {
      // ignore
    }
  }
  injectionProcessHandleByPid.clear();
  remoteWriteFailLogged.clear();
  remoteUser32BaseMemo.clear();
  dbgThrottleAt.clear();
}

let seDebugPrivilegeAttempted = false;
let seDebugPrivilegeEnabled = false;

/**
 * Enable SeDebugPrivilege on our process token so OpenProcess + cross-process
 * VM writes work against same-session targets (common fix for WPM error 998).
 * @returns {boolean}
 */
function tryEnableSeDebugPrivilege() {
  if (seDebugPrivilegeAttempted) {
    return seDebugPrivilegeEnabled;
  }
  const tokenBuf = Buffer.alloc(8);
  const luid = Buffer.alloc(8);
  const tp = Buffer.alloc(16);
  let hToken = null;
  try {
    const cur = GetCurrentProcess();
    if (!OpenProcessToken(cur, TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, tokenBuf)) {
      dbg('OpenProcessToken(SeDebug) failed err', GetLastError());
      return false;
    }
    hToken = voidStar(tokenBuf.readBigUInt64LE(0));
    if (!hToken) return false;

    if (!LookupPrivilegeValueA(null, 'SeDebugPrivilege', luid)) {
      dbg('LookupPrivilegeValueA(SeDebugPrivilege) failed err', GetLastError());
      return false;
    }

    tp.writeUInt32LE(1, 0);
    luid.copy(tp, 4, 0, 8);
    tp.writeUInt32LE(SE_PRIVILEGE_ENABLED, 12);

    if (!AdjustTokenPrivileges(hToken, 0, tp, 16, null, null)) {
      dbg('AdjustTokenPrivileges(SeDebug) false err', GetLastError());
      return false;
    }
    const gle = Number(GetLastError());
    if (gle !== 0) {
      dbg('AdjustTokenPrivileges(SeDebug) incomplete GetLastError', gle);
      return false;
    }
    seDebugPrivilegeEnabled = true;
    remoteWriteFailLogged.clear();
    affinityInjectKnownBrokenPid.clear();
    closeInjectionProcessHandles();
    dbg('SeDebugPrivilege enabled for capture inject');
    return true;
  } catch (e) {
    dbg('tryEnableSeDebugPrivilege threw', e && e.message ? e.message : e);
    return false;
  } finally {
    seDebugPrivilegeAttempted = true;
    if (hToken) {
      try {
        CloseHandle(hToken);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Write bytes into the target address space (WPM then NtWriteVirtualMemory).
 * Uses koffi.alloc for a stable source buffer — some Electron/V8 buffers confuse FFI.
 * @param {unknown} hProcess
 * @param {unknown} remotePtr
 * @param {Buffer} shellcode
 * @param {Buffer} bytesWritten
 */
function remoteWriteVm(hProcess, remotePtr, shellcode, bytesWritten) {
  const len = shellcode.length;
  /** @type {unknown} */
  let native = null;
  try {
    native = koffi.alloc('uint8_t', len);
    koffi.encode(
      native,
      'uint8_t',
      new Uint8Array(shellcode.buffer, shellcode.byteOffset, len),
      len
    );

    if (WriteProcessMemory(hProcess, remotePtr, native, len, bytesWritten)) return true;

    const ntOut = Buffer.alloc(8);
    const rawNt = NtWriteVirtualMemory(hProcess, remotePtr, native, len, ntOut);
    const st = typeof rawNt === 'bigint' ? Number(rawNt) : rawNt | 0;
    if (st === STATUS_SUCCESS) return true;

    if (!remoteWriteFailLogged.has('ntwrite')) {
      remoteWriteFailLogged.add('ntwrite');
      dbg('NtWriteVirtualMemory failed st', '0x' + (st >>> 0).toString(16));
    }
    return false;
  } finally {
    if (native != null) {
      try {
        koffi.free(native);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * @param {number} hwnd
 * @returns {number}
 */
function getWindowOwnerPid(hwnd) {
  const pid = [0];
  try {
    GetWindowThreadProcessId(hwnd, pid);
  } catch {
    return 0;
  }
  return Number(pid[0]) >>> 0;
}

/**
 * x64 stub: sub rsp,28h / mov rcx,hwnd / mov edx,affinity / mov rax,fn / call rax / add rsp,28h / xor eax,eax / ret
 * Runs inside the window-owning process — required because SetWindowDisplayAffinity
 * returns ERROR_ACCESS_DENIED when called cross-process.
 * @param {bigint | number} hwnd
 * @param {number} affinity
 * @param {bigint | number} fnAddr
 */
/** Normalize koffi void* / number / bigint to BigInt for shellcode packing. */
function ptrToBigInt(p) {
  if (p == null || p === false) return 0n;
  if (typeof p === 'bigint') return BigInt.asUintN(64, p);
  if (typeof p === 'number') {
    if (!Number.isFinite(p)) return 0n;
    return BigInt.asUintN(64, BigInt(Math.trunc(p)));
  }
  if (typeof p === 'string' && /^0x/i.test(p.trim())) return BigInt.asUintN(64, BigInt(p.trim()));
  if (typeof p === 'object' && typeof p?.valueOf === 'function') {
    const v = p.valueOf();
    if (typeof v === 'bigint' || typeof v === 'number' || typeof v === 'string') return ptrToBigInt(v);
  }
  return 0n;
}

/** koffi void* from pointer-ish value (prefer Number when safe). */
function voidStar(p) {
  const b = ptrToBigInt(p);
  if (b === 0n) return null;
  const n = Number(b);
  return Number.isSafeInteger(n) ? n : b;
}

function buildSetAffinityShellcode64(hwnd, affinity, fnAddr) {
  const h = ptrToBigInt(hwnd);
  const f = ptrToBigInt(fnAddr);
  const buf = Buffer.alloc(64);
  let o = 0;
  buf[o++] = 0x48;
  buf[o++] = 0x83;
  buf[o++] = 0xec;
  buf[o++] = 0x28;
  buf[o++] = 0x48;
  buf[o++] = 0xb9;
  buf.writeBigUInt64LE(h, o);
  o += 8;
  buf[o++] = 0xba;
  buf.writeUInt32LE(affinity >>> 0, o);
  o += 4;
  buf[o++] = 0x48;
  buf[o++] = 0xb8;
  buf.writeBigUInt64LE(f, o);
  o += 8;
  buf[o++] = 0xff;
  buf[o++] = 0xd0;
  buf[o++] = 0x48;
  buf[o++] = 0x83;
  buf[o++] = 0xc4;
  buf[o++] = 0x28;
  buf[o++] = 0xc3;
  return buf.subarray(0, o);
}

/**
 * Win32 stdcall: SetWindowDisplayAffinity(HWND, DWORD) — used for WOW64 targets
 * when injecting from 64-bit Electron.
 */
function buildSetAffinityShellcode32(hwnd, affinity, fnAddr32) {
  const buf = Buffer.alloc(32);
  let o = 0;
  buf.writeUInt8(0x68, o++);
  buf.writeUInt32LE(affinity >>> 0, o);
  o += 4;
  buf.writeUInt8(0x68, o++);
  buf.writeUInt32LE(hwnd >>> 0, o);
  o += 4;
  buf.writeUInt8(0xb8, o++);
  buf.writeUInt32LE(fnAddr32 >>> 0, o);
  o += 4;
  buf.writeUInt8(0xff, o++);
  buf.writeUInt8(0xd0, o++);
  buf.writeUInt8(0xc3, o++);
  return buf.subarray(0, o);
}

const ERROR_INSUFFICIENT_BUFFER = 122;

/**
 * @param {Buffer} buf
 * @param {number} pe
 */
function readPeSections(buf, pe) {
  const nsec = buf.readUInt16LE(pe + 6);
  const sizeOpt = buf.readUInt16LE(pe + 20);
  let off = pe + 24 + sizeOpt;
  /** @type {{ virtualAddress: number; sizeOfRawData: number; pointerToRawData: number }[]} */
  const sections = [];
  for (let i = 0; i < nsec; i++) {
    sections.push({
      virtualAddress: buf.readUInt32LE(off + 12),
      sizeOfRawData: buf.readUInt32LE(off + 16),
      pointerToRawData: buf.readUInt32LE(off + 20)
    });
    off += 40;
  }
  return sections;
}

/**
 * @param {{ virtualAddress: number; sizeOfRawData: number; pointerToRawData: number }[]} sections
 * @param {number} rva
 */
function rvaToFileOffset(sections, rva) {
  for (const s of sections) {
    const { virtualAddress: vs, sizeOfRawData: rs, pointerToRawData: raw } = s;
    if (rva >= vs && rva < vs + Math.max(rs, 1)) {
      return raw + (rva - vs);
    }
  }
  return null;
}

/**
 * @param {Buffer} buf
 * @param {string} exportName
 * @returns {number | null} export RVA
 */
function findExportRvaPe32(buf, exportName) {
  const e = buf.readUInt32LE(0x3c);
  if (e <= 0 || e + 120 > buf.length) return null;
  if (buf.toString('ascii', e, e + 4) !== 'PE\0\0') return null;
  const pe = e;
  const opt = pe + 24;
  if (buf.readUInt16LE(opt) !== 0x10b) return null;
  const exportDirRva = buf.readUInt32LE(opt + 96);
  if (!exportDirRva) return null;
  const sections = readPeSections(buf, pe);
  const expOff = rvaToFileOffset(sections, exportDirRva);
  if (expOff == null || expOff + 40 > buf.length) return null;
  const funcsRva = buf.readUInt32LE(expOff + 28);
  const namesRva = buf.readUInt32LE(expOff + 32);
  const ordinalsRva = buf.readUInt32LE(expOff + 36);
  const nbNames = buf.readUInt32LE(expOff + 24);
  if (!nbNames) return null;
  const namesOff = rvaToFileOffset(sections, namesRva);
  const ordOff = rvaToFileOffset(sections, ordinalsRva);
  const funcOff = rvaToFileOffset(sections, funcsRva);
  if (namesOff == null || ordOff == null || funcOff == null) return null;
  for (let i = 0; i < nbNames; i++) {
    const nameRva = buf.readUInt32LE(namesOff + i * 4);
    const nameOff = rvaToFileOffset(sections, nameRva);
    if (nameOff == null) continue;
    let end = nameOff;
    while (end < buf.length && buf[end] !== 0) end++;
    const n = buf.toString('ascii', nameOff, end);
    if (n !== exportName) continue;
    const idx = buf.readUInt16LE(ordOff + i * 2);
    return buf.readUInt32LE(funcOff + idx * 4) >>> 0;
  }
  return null;
}

/** Cached export RVA in SysWOW64\\user32.dll (PE32). */
let cachedWow64SetWindowDisplayAffinityRva = /** @type {number | null | undefined} */ (undefined);

function getWow64SetWindowDisplayAffinityExportRva() {
  if (cachedWow64SetWindowDisplayAffinityRva !== undefined) {
    return cachedWow64SetWindowDisplayAffinityRva;
  }
  try {
    const root = process.env.SystemRoot || 'C:\\Windows';
    const dllPath = path.join(root, 'SysWOW64', 'user32.dll');
    const rva = findExportRvaPe32(fs.readFileSync(dllPath), 'SetWindowDisplayAffinity');
    cachedWow64SetWindowDisplayAffinityRva = rva;
    if (rva == null) dbg('SetWindowDisplayAffinity export not found in SysWOW64 user32');
    return rva;
  } catch (e) {
    dbg('getWow64SetWindowDisplayAffinityExportRva', e && e.message ? e.message : e);
    cachedWow64SetWindowDisplayAffinityRva = null;
    return null;
  }
}

/**
 * True if this module is user32.dll (basename or full path).
 * @param {unknown} hProcess
 * @param {unknown} modPtr
 * @param {Buffer} nameBuf
 * @param {Buffer} pathBuf
 */
function moduleLooksLikeUser32(hProcess, modPtr, nameBuf, pathBuf) {
  try {
    const len = GetModuleBaseNameW(hProcess, modPtr, nameBuf, 260);
    if (len) {
      const name = readUtf16(nameBuf, len).toLowerCase();
      if (name === 'user32.dll') return true;
    }
  } catch {
    // ignore
  }
  try {
    const plen = GetModuleFileNameExW(hProcess, modPtr, pathBuf, 520);
    if (plen) {
      const p = readUtf16(pathBuf, plen).replace(/\//g, '\\').toLowerCase();
      if (p.endsWith('\\user32.dll')) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * Enumerate modules with `EnumProcessModulesEx` and return user32.dll base.
 * @param {unknown} hProcess
 * @param {number} dwFilterFlag  LIST_MODULES_* 
 * @returns {bigint | null}
 */
function tryGetRemoteUser32BaseWithFilter(hProcess, dwFilterFlag) {
  const needed = Buffer.alloc(4);
  try {
    const okProbe = EnumProcessModulesEx(hProcess, null, 0, needed, dwFilterFlag);
    if (!okProbe) {
      const gle = GetLastError();
      if (gle !== ERROR_INSUFFICIENT_BUFFER) {
        dbg('EnumProcessModulesEx probe failed flag', dwFilterFlag, 'gle', gle);
        return null;
      }
    }
  } catch (e) {
    dbg('EnumProcessModulesEx probe threw', e && e.message ? e.message : e);
    return null;
  }
  let cb = needed.readUInt32LE(0);
  if (!cb || cb > 2 * 1024 * 1024) {
    dbg('EnumProcessModulesEx unexpected cb', cb, 'flag', dwFilterFlag);
    return null;
  }
  const mods = Buffer.alloc(cb);
  if (!EnumProcessModulesEx(hProcess, mods, cb, needed, dwFilterFlag)) {
    let gle = 0;
    try {
      gle = Number(GetLastError());
    } catch {
      // ignore
    }
    dbg('EnumProcessModulesEx(full) failed gle', gle, 'flag', dwFilterFlag);
    return null;
  }
  const count = Math.floor(cb / 8);
  const nameBuf = Buffer.alloc(520);
  const pathBuf = Buffer.alloc(1040);
  for (let i = 0; i < count; i++) {
    const mod = mods.readBigUInt64LE(i * 8);
    if (mod === 0n) continue;
    const modPtr = voidStar(mod);
    if (moduleLooksLikeUser32(hProcess, modPtr, nameBuf, pathBuf)) return mod;
  }
  return null;
}

/**
 * Read a NUL-terminated UTF-16 string at `byteOffset` (max `maxChars` code units).
 * @param {Buffer} buf
 * @param {number} byteOffset
 * @param {number} maxChars
 */
function utf16ZStringAt(buf, byteOffset, maxChars) {
  let n = 0;
  while (n < maxChars) {
    const o = byteOffset + n * 2;
    if (o + 1 >= buf.length) break;
    if (buf.readUInt16LE(o) === 0) break;
    n++;
  }
  if (n === 0) return '';
  return Buffer.from(buf.subarray(byteOffset, byteOffset + n * 2)).toString('utf16le');
}

/**
 * Resolve user32.dll base via kernel32 Toolhelp32 snapshot. Some 64-bit targets
 * return an empty or incomplete Psapi module list; Toolhelp32 still succeeds.
 *
 * @param {number} pid
 * @param {boolean} targetIsWow64
 * @returns {bigint | null}
 */
function tryGetRemoteUser32BaseToolhelp(pid, targetIsWow64) {
  const p = pid >>> 0;
  if (!p) return null;
  let flags = TH32CS_SNAPMODULE;
  if (targetIsWow64) flags |= TH32CS_SNAPMODULE32;

  let snap = null;
  try {
    SetLastError(0);
  } catch {
    // ignore
  }
  try {
    snap = CreateToolhelp32Snapshot(flags, p);
  } catch (e) {
    dbgThrottled(`th32-throw:${p}`, 120000, 'CreateToolhelp32Snapshot threw', e && e.message ? e.message : e);
    return null;
  }
  const sbi = ptrToBigInt(snap);
  if (sbi === 0n || sbi === 0xffffffffffffffffn || sbi === 0xffffffffn) {
    let gle = 0;
    try {
      gle = Number(GetLastError());
    } catch {
      // ignore
    }
    dbgThrottled(`th32-snap:${p}:${flags}`, 120000, 'CreateToolhelp32Snapshot failed pid', p, 'gle', gle);
    try {
      if (snap) CloseHandle(snap);
    } catch {
      // ignore
    }
    return null;
  }

  const entrySize = targetIsWow64 ? SIZEOF_MODULEENTRY32W_X86 : SIZEOF_MODULEENTRY32W_X64;
  const modBaseOff = 24;
  const szOff = targetIsWow64 ? 36 : 48;
  const pathOff = targetIsWow64 ? 548 : 560;

  const me = Buffer.alloc(entrySize);
  let first = false;
  try {
    me.writeUInt32LE(entrySize, 0);
    first = !!Module32First(snap, me);
  } catch (e) {
    dbg('Module32First threw', e && e.message ? e.message : e);
    first = false;
  }
  if (!first) {
    try {
      CloseHandle(snap);
    } catch {
      // ignore
    }
    return null;
  }

  while (true) {
    const szMod = utf16ZStringAt(me, szOff, 256).toLowerCase();
    const szPath = utf16ZStringAt(me, pathOff, 260).replace(/\//g, '\\').toLowerCase();
    if (szMod === 'user32.dll' || szPath.endsWith('\\user32.dll')) {
      try {
        CloseHandle(snap);
      } catch {
        // ignore
      }
      return targetIsWow64
        ? BigInt(me.readUInt32LE(modBaseOff) >>> 0)
        : me.readBigUInt64LE(modBaseOff);
    }
    try {
      me.fill(0);
      me.writeUInt32LE(entrySize, 0);
      if (!Module32Next(snap, me)) break;
    } catch {
      break;
    }
  }

  try {
    CloseHandle(snap);
  } catch {
    // ignore
  }
  return null;
}

/**
 * user32.dll base in `hProcess`. WOW64 targets must use the 32-bit module list
 * (`LIST_MODULES_32BIT`); plain EnumProcessModules from 64-bit Electron skips
 * those entries, so SetWindowDisplayAffinity injection could never resolve the DLL.
 *
 * Falls back to **Toolhelp32** when Psapi enumeration yields no user32 (some
 * packaged / restricted 64-bit hosts).
 *
 * @param {unknown} hProcess
 * @param {boolean} targetIsWow64
 * @param {number} [targetPid]  optional; avoids GetProcessId if already known
 * @returns {bigint | null}
 */
function getRemoteUser32Base(hProcess, targetIsWow64, targetPid) {
  let pid = targetPid != null && targetPid > 0 ? targetPid >>> 0 : 0;
  if (!pid) {
    try {
      pid = GetProcessId(hProcess) >>> 0;
    } catch {
      pid = 0;
    }
  }

  const memoKey = `${pid}:${targetIsWow64 ? 1 : 0}`;
  const memo = remoteUser32BaseMemo.get(memoKey);
  const now = Date.now();
  if (memo) {
    if (memo.ok && now - memo.t < REMOTE_USER32_MEMO_OK_MS) {
      return memo.base;
    }
    if (!memo.ok && now - memo.t < REMOTE_USER32_MEMO_FAIL_MS) {
      return null;
    }
  }

  /** @type {number[]} */
  const flagsToTry = targetIsWow64
    ? [LIST_MODULES_32BIT, LIST_MODULES_ALL]
    : [LIST_MODULES_64BIT, 0, LIST_MODULES_ALL];

  for (const flag of flagsToTry) {
    const base = tryGetRemoteUser32BaseWithFilter(hProcess, flag);
    if (base != null) {
      if (DEBUG && flag !== flagsToTry[0]) {
        dbg('getRemoteUser32Base: matched EnumProcessModulesEx flag', flag, 'wow64', targetIsWow64);
      }
      remoteUser32BaseMemo.set(memoKey, { ok: true, base, t: Date.now() });
      return base;
    }
  }

  if (pid) {
    const th = tryGetRemoteUser32BaseToolhelp(pid, targetIsWow64);
    if (th != null) {
      remoteUser32BaseMemo.set(memoKey, { ok: true, base: th, t: Date.now() });
      return th;
    }
  }

  remoteUser32BaseMemo.set(memoKey, { ok: false, t: Date.now() });
  dbgThrottled(
    `u32-base:${memoKey}`,
    120000,
    'user32.dll base unresolved (wow64=',
    targetIsWow64,
    'pid=',
    pid,
    ')'
  );
  return null;
}

/**
 * SetWindowDisplayAffinity VA valid inside `hProcess` (64-bit target).
 * Uses remote user32 base + RVA (local GetProcAddress in *this* process is not
 * reliably the same virtual address in another process when bases differ).
 * @param {unknown} hProcess
 * @param {number} targetPid
 * @returns {bigint | null}
 */
function resolveRemoteSetWindowDisplayAffinity64(hProcess, targetPid) {
  try {
    const mod = GetModuleHandleA('user32.dll');
    if (!mod) return null;
    const proc = GetProcAddress(mod, 'SetWindowDisplayAffinity');
    if (!proc) return null;
    const modB = ptrToBigInt(mod);
    const procB = ptrToBigInt(proc);
    const rva = procB - modB;
    const remoteBase = getRemoteUser32Base(hProcess, false, targetPid);
    if (remoteBase == null) return null;
    return ptrToBigInt(remoteBase) + rva;
  } catch {
    return null;
  }
}

/**
 * @param {number} targetPid
 * @returns {unknown | null}
 */
function getInjectionProcessHandle(targetPid) {
  const pid = targetPid >>> 0;
  if (!pid) return null;
  tryEnableSeDebugPrivilege();
  if (injectionProcessHandleByPid.has(pid)) return injectionProcessHandleByPid.get(pid) ?? null;
  let h = OpenProcess(PROCESS_ALL_ACCESS, 0, pid);
  if (!h) {
    h = OpenProcess(PROCESS_INJECT_ACCESS, 0, pid);
  }
  if (!h) {
    let err = 0;
    try {
      err = Number(GetLastError());
    } catch {
      // ignore
    }
    dbg('OpenProcess failed pid', pid, 'err', err);
    return null;
  }
  injectionProcessHandleByPid.set(pid, h);
  return h;
}

/**
 * @param {number} targetPid
 * @param {number} hwnd
 * @param {number} affinity
 * @returns {boolean}
 */
function injectSetWindowDisplayAffinity(targetPid, hwnd, affinity) {
  const tp = Number(targetPid) >>> 0;
  const settingExclude = (affinity >>> 0) === (WDA_EXCLUDEFROMCAPTURE >>> 0);
  const fail = () => {
    if (settingExclude) markAffinityInjectBroken(tp);
    return false;
  };

  const hProcess = getInjectionProcessHandle(targetPid);
  if (!hProcess) return fail();

  const wow = [0];
  let targetIsWow64 = false;
  try {
    if (IsWow64Process(hProcess, wow)) {
      targetIsWow64 = !!wow[0];
    }
  } catch {
    // assume 64-bit target
  }

  /** @type {Buffer} */
  let rawSc;
  if (targetIsWow64) {
    const exportRva = getWow64SetWindowDisplayAffinityExportRva();
    if (exportRva == null) {
      dbg('WOW64 inject: missing SetWindowDisplayAffinity export RVA');
      return fail();
    }
    const remoteBase = getRemoteUser32Base(hProcess, true, targetPid);
    if (remoteBase == null) return fail();
    const fnAddr = Number(ptrToBigInt(remoteBase) + BigInt(exportRva));
    rawSc = buildSetAffinityShellcode32(hwnd >>> 0, affinity >>> 0, fnAddr >>> 0);
  } else {
    let fnBig = resolveRemoteSetWindowDisplayAffinity64(hProcess, targetPid);
    if (fnBig == null) {
      try {
        const mod = GetModuleHandleA('user32.dll');
        const proc = mod ? GetProcAddress(mod, 'SetWindowDisplayAffinity') : null;
        if (proc) fnBig = ptrToBigInt(proc);
      } catch {
        fnBig = null;
      }
    }
    if (fnBig == null) return fail();
    rawSc = buildSetAffinityShellcode64(hwnd, affinity, fnBig);
  }

  const shellcode = Buffer.alloc(rawSc.length);
  rawSc.copy(shellcode);

  const pageSize = 4096;
  const allocSize = Math.max(pageSize, Math.ceil(shellcode.length / pageSize) * pageSize);

  let remote = null;
  /** @type {unknown | null} */
  let remotePtr = null;
  let thread = null;
  const bytesWritten = Buffer.alloc(8);
  const oldProtect = Buffer.alloc(4);
  try {
    const allocAndWrite = (initialProtect, needExecuteProtect) => {
      const r = VirtualAllocEx(hProcess, null, allocSize, MEM_COMMIT | MEM_RESERVE, initialProtect);
      if (!r) {
        dbg('VirtualAllocEx failed pid', targetPid, 'prot', initialProtect, 'err', GetLastError());
        return null;
      }
      const rp = voidStar(r);
      if (!remoteWriteVm(hProcess, rp, shellcode, bytesWritten)) {
        if (!remoteWriteFailLogged.has(targetPid)) {
          remoteWriteFailLogged.add(targetPid);
          dbg(
            'remoteWriteVm failed pid',
            targetPid,
            'prot',
            initialProtect,
            'gle',
            GetLastError()
          );
        }
        try {
          VirtualFreeEx(hProcess, rp, 0, MEM_RELEASE);
        } catch {
          // ignore
        }
        return null;
      }
      if (needExecuteProtect) {
        if (!VirtualProtectEx(hProcess, rp, allocSize, PAGE_EXECUTE_READ, oldProtect)) {
          dbg('VirtualProtectEx failed pid', targetPid, 'err', GetLastError());
          try {
            VirtualFreeEx(hProcess, rp, 0, MEM_RELEASE);
          } catch {
            // ignore
          }
          return null;
        }
      }
      return { remote: r, remotePtr: rp };
    };

    // RW then RX: avoids WPM ERROR_NOACCESS (998) when the target blocks RWX pages.
    let pair = allocAndWrite(PAGE_READWRITE, true);
    if (!pair) {
      pair = allocAndWrite(PAGE_EXECUTE_READWRITE, false);
    }
    if (!pair) return fail();
    remote = pair.remote;
    remotePtr = pair.remotePtr;

    thread = CreateRemoteThread(hProcess, null, 0, remotePtr, null, 0, null);
    if (!thread) {
      dbg('CreateRemoteThread failed pid', targetPid, 'err', GetLastError());
      return fail();
    }
    const wait = WaitForSingleObject(thread, 4000);
    if (wait !== WAIT_OBJECT_0) {
      dbg('remote SetWindowDisplayAffinity wait', wait === WAIT_TIMEOUT ? 'TIMEOUT' : 'FAILED', 'pid', targetPid);
      return fail();
    }
    const exitCode = Buffer.alloc(4);
    if (!GetExitCodeThread(thread, exitCode)) {
      dbg('GetExitCodeThread failed pid', targetPid);
      return fail();
    }
    const code = exitCode.readUInt32LE(0);
    if (code === 0) {
      dbg(
        'remote SetWindowDisplayAffinity returned FALSE pid',
        targetPid,
        'wow64',
        targetIsWow64,
        'hwnd',
        hwnd
      );
      return fail();
    }
    if (settingExclude) markAffinityInjectBrokenOk(tp);
    return true;
  } catch (e) {
    dbg('injectSetWindowDisplayAffinity threw', e && e.message ? e.message : e);
    return fail();
  } finally {
    try {
      if (thread) CloseHandle(thread);
    } catch {
      // ignore
    }
    try {
      if (remotePtr) VirtualFreeEx(hProcess, remotePtr, 0, MEM_RELEASE);
    } catch {
      // ignore
    }
  }
}

/**
 * Apply display affinity to one HWND (local process or remote inject).
 * @param {number} hwnd
 * @param {number} affinity
 */
function applyDisplayAffinity(hwnd, affinity) {
  if (!hwnd) return false;
  const ownerPid = getWindowOwnerPid(hwnd);
  const selfPid = process.pid >>> 0;

  if (ownerPid === selfPid) {
    try {
      return !!SetWindowDisplayAffinity(hwnd, affinity);
    } catch {
      return false;
    }
  }

  return injectSetWindowDisplayAffinity(ownerPid, hwnd, affinity);
}

/**
 * Collect every descendant HWND of `root`, including children that live in
 * other processes (IME helpers, GPU/composition surfaces, etc). EnumChildWindows
 * already recurses into the full subtree, so a single call is enough.
 * @param {number} root
 * @returns {number[]}
 */
function listDescendantHwnds(root) {
  const out = [];
  try {
    EnumChildWindows(
      root,
      (childHwnd) => {
        if (childHwnd) out.push(childHwnd);
        return true;
      },
      0
    );
  } catch {
    // ignore — best effort
  }
  return out;
}

/**
 * Normalize HWND-like values from koffi (number / bigint) for comparisons.
 * @param {unknown} h
 * @returns {number}
 */
function hwndUint(h) {
  if (h == null || h === false) return 0;
  if (typeof h === 'bigint') {
    const n = Number(BigInt.asUintN(64, h));
    return Number.isFinite(n) ? n : 0;
  }
  const n = Number(h);
  return Number.isFinite(n) ? n : 0;
}

/**
 * @param {number} hwnd
 * @returns {{ ok: true, affinity: number } | { ok: false }}
 */
function tryGetWindowDisplayAffinity(hwnd) {
  const h = hwndUint(hwnd);
  if (!h) return { ok: false };
  const dw = Buffer.alloc(4);
  dw.writeUInt32LE(0, 0);
  try {
    if (!GetWindowDisplayAffinity(h, dw)) return { ok: false };
    return { ok: true, affinity: dw.readUInt32LE(0) >>> 0 };
  } catch {
    return { ok: false };
  }
}

/**
 * Chromium often applies `WDA_EXCLUDEFROMCAPTURE` on a child HWND (e.g. the
 * render surface), not the top-level `BrowserWindow` handle.
 *
 * @param {number} rootHwnd
 * @returns {boolean}
 */
function hwndOrDirectChildHasCaptureExclude(rootHwnd) {
  const h0 = hwndUint(rootHwnd);
  if (!h0) return false;
  const r0 = tryGetWindowDisplayAffinity(h0);
  if (r0.ok && (r0.affinity & WDA_EXCLUDEFROMCAPTURE) !== 0) return true;
  try {
    let found = false;
    EnumChildWindows(h0, (ch) => {
      const c = hwndUint(ch);
      if (!c) return true;
      const r = tryGetWindowDisplayAffinity(c);
      if (r.ok && (r.affinity & WDA_EXCLUDEFROMCAPTURE) !== 0) {
        found = true;
        return false;
      }
      return true;
    }, 0);
    return found;
  } catch {
    return false;
  }
}

/**
 * True when any HWND in the embed's capture tree (root, descendants, owned tops)
 * is visible and either lacks `WDA_EXCLUDEFROMCAPTURE` or we cannot read affinity.
 * Failed reads on foreign processes used to be treated as "fine", which kept
 * `policyMismatch` false while capturers still showed those surfaces.
 *
 * @param {number} embedHwnd
 */
function embedSubtreeNeedsCaptureExcludeRepair(embedHwnd) {
  const tops = listEmbedTopLevelCaptureRoots(embedHwnd);
  for (const top of tops) {
    const root = hwndUint(top);
    if (!root) continue;
    const rRoot = tryGetWindowDisplayAffinity(root);
    if (rRoot.ok) {
      if ((rRoot.affinity & WDA_EXCLUDEFROMCAPTURE) === 0) return true;
    } else {
      let rootVis = false;
      try {
        rootVis = !!IsWindowVisible(root);
      } catch {
        // ignore
      }
      if (rootVis) return true;
    }

    const desc = listDescendantHwnds(root);
    for (const raw of desc) {
      const h = hwndUint(raw);
      if (!h) continue;
      try {
        if (!IsWindowVisible(h)) continue;
      } catch {
        continue;
      }
      const r = tryGetWindowDisplayAffinity(h);
      if (!r.ok || (r.affinity & WDA_EXCLUDEFROMCAPTURE) === 0) return true;
    }
  }
  return false;
}

/**
 * Electron `setContentProtection(true)` sets WDA_EXCLUDEFROMCAPTURE on the host
 * surface. The embedded app is another process; if affinity never applies there
 * (injection failure, new child HWND, …), remote viewers (AnyDesk, TeamViewer, …)
 * often black the host but still show the embed. Treat that mismatch like capture.
 *
 * @param {number} mainHwnd
 * @param {number} embedHwnd
 */
function isEmbedCapturePolicyWeakerThanHost(mainHwnd, embedHwnd) {
  if (!hwndOrDirectChildHasCaptureExclude(mainHwnd)) return false;
  return embedSubtreeNeedsCaptureExcludeRepair(embedHwnd);
}

/**
 * True if walking GW_OWNER from `hwnd` eventually reaches `embedRootHwnd`.
 * Catches owned top-level dialogs and tool windows that are not Win32 children
 * of the main embedded surface (EnumChildWindows never sees them).
 *
 * @param {number} hwnd
 * @param {number} embedRootHwnd
 */
function isOwnedUnderEmbedRoot(hwnd, embedRootHwnd) {
  const root = hwndUint(embedRootHwnd);
  if (!root) return false;
  let o = hwndUint(GetWindow(hwnd, GW_OWNER));
  const seen = new Set();
  while (o) {
    if (o === root) return true;
    if (seen.has(o)) break;
    seen.add(o);
    o = hwndUint(GetWindow(o, GW_OWNER));
  }
  return false;
}

/**
 * Every top-level HWND that should share the same capture exclusion as the
 * embedded main window: the root plus any owned popups/dialogs in its chain.
 *
 * @param {number} embedRootHwnd
 * @returns {number[]}
 */
function listEmbedTopLevelCaptureRoots(embedRootHwnd) {
  const root = hwndUint(embedRootHwnd);
  if (!root) return [];
  /** @type {number[]} */
  const tops = [root];
  try {
    EnumWindows((hwnd, _lParam) => {
      const h = hwndUint(hwnd);
      if (!h || h === root) return true;
      if (!isOwnedUnderEmbedRoot(h, root)) return true;
      tops.push(h);
      return true;
    }, 0);
  } catch {
    // ignore
  }
  return tops;
}

/**
 * Apply or clear capture affinity on one Win32 HWND tree (children, then root).
 * Two passes tolerate EnumChildWindows' unspecified visit order.
 *
 * @param {number} rootHwnd
 * @param {number} affinity
 */
function applyCaptureAffinityToSubtree(rootHwnd, affinity) {
  if (!rootHwnd) return;
  const descendants = listDescendantHwnds(rootHwnd);
  for (let pass = 0; pass < 2; pass++) {
    for (const childHwnd of descendants) {
      applyDisplayAffinity(childHwnd, affinity);
    }
    applyDisplayAffinity(rootHwnd, affinity);
  }
}

/**
 * Exclude the embedded HWND from screen-capture APIs, matching Electron's
 * `setContentProtection(true)` (uses SetWindowDisplayAffinity, Win10 2004+).
 *
 * Multi-surface apps (Sublime Text, VS Code, Chrome, Edge, Office, …) always
 * own IME / popup / GPU swap-chain child windows. SetWindowDisplayAffinity on
 * the root will fail (`ok=false`, GetLastError=ERROR_INVALID_PARAMETER /
 * ERROR_ACCESS_DENIED) while ANY child still has WDA_NONE, so we walk the
 * subtree first and set children before the root. When clearing, we walk the
 * subtree the same way so detach restores the original affinity everywhere.
 *
 * GPU apps often paint through additional **owned top-level** HWNDs (not
 * children of the main frame). Those must be included or they stay visible
 * while the Electron host is excluded from capture.
 *
 * @param {number} hwnd
 * @param {boolean} exclude
 */
function setEmbeddedCaptureExclusion(hwnd, exclude) {
  if (!hwnd) return;
  const affinity = exclude ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE;

  const topRoots = listEmbedTopLevelCaptureRoots(hwnd);
  for (const rootHwnd of topRoots) {
    applyCaptureAffinityToSubtree(rootHwnd, affinity);
  }
}

/**
 * Long-lived embeds (Sublime, VS Code, …) keep spawning new top-level-ish
 * child windows: completion popups, IME composition windows, find dialogs,
 * GPU swap-chain surfaces re-created on resize. Each is born with WDA_NONE,
 * so we re-walk the subtree on a short interval to keep them excluded.
 */
let captureProtectionTimer = null;
let protectedRootHwnd = 0;

function startCaptureProtectionRefresh(hwnd) {
  stopCaptureProtectionRefresh();
  if (!hwnd) return;
  protectedRootHwnd = hwnd;
  captureProtectionTimer = setInterval(() => {
    if (protectedRootHwnd) setEmbeddedCaptureExclusion(protectedRootHwnd, true);
  }, 150);
  if (captureProtectionTimer.unref) captureProtectionTimer.unref();
}

function stopCaptureProtectionRefresh() {
  if (captureProtectionTimer) {
    clearInterval(captureProtectionTimer);
    captureProtectionTimer = null;
  }
  protectedRootHwnd = 0;
}

/** Cached WMI snapshot to avoid spawning PowerShell on every poll tick. */
let processSnapshotCache = {
  at: 0,
  rows: /** @type {{ ProcessId: number; ParentProcessId: number }[] | null} */ (null)
};

function powershellExe() {
  const root = process.env.SystemRoot || 'C:\\Windows';
  return `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

/**
 * All Win32_Process rows (PID + parent + exe). Used to map spawned root PID to
 * descendant processes (e.g. cmd.exe → conhost.exe) that own the console HWND,
 * and to fall back to "find by exe" for single-instance launchers (Sublime, VS Code…)
 * that exit immediately after handing off to a pre-existing process.
 */
function listProcessParentRows() {
  const cmd =
    '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(65001);' +
    '$rows = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,Name;' +
    '$rows | ConvertTo-Json -Compress';
  const out = execFileSync(
    powershellExe(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
    {
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf8'
    }
  );
  const raw = JSON.parse(out);
  const arr = Array.isArray(raw) ? raw : [raw];
  const rows = [];
  for (const row of arr) {
    const pid = Number(row.ProcessId);
    const par = row.ParentProcessId == null ? 0 : Number(row.ParentProcessId);
    if (Number.isFinite(pid) && Number.isFinite(par)) {
      rows.push({
        ProcessId: pid,
        ParentProcessId: par,
        ExecutablePath: row.ExecutablePath ? String(row.ExecutablePath) : '',
        Name: row.Name ? String(row.Name) : ''
      });
    }
  }
  return rows;
}

function getCachedProcessRows(ttlMs) {
  const now = Date.now();
  if (!processSnapshotCache.rows || now - processSnapshotCache.at > ttlMs) {
    processSnapshotCache.at = now;
    try {
      processSnapshotCache.rows = listProcessParentRows();
    } catch {
      processSnapshotCache.rows = null;
    }
  }
  return processSnapshotCache.rows;
}

/**
 * Root PID plus every descendant (children, grandchildren, …).
 * @param {number} rootPid
 * @param {{ ProcessId: number; ParentProcessId: number }[]} rows
 */
function collectDescendantPids(rootPid, rows) {
  const childrenByParent = new Map();
  for (const { ProcessId: pid, ParentProcessId: par } of rows) {
    if (!childrenByParent.has(par)) childrenByParent.set(par, []);
    childrenByParent.get(par).push(pid);
  }
  const out = new Set();
  const queue = [rootPid];
  out.add(rootPid);
  while (queue.length) {
    const p = queue.shift();
    for (const c of childrenByParent.get(p) || []) {
      if (!out.has(c)) {
        out.add(c);
        queue.push(c);
      }
    }
  }
  return out;
}

/**
 * Largest visible top-level window (no owner) whose creating PID is in the set.
 * @param {Set<number>} targetPids
 * @returns {number | null} HWND
 */
function findMainWindowForPidSet(targetPids) {
  /** @type {{ best: number | null, bestArea: number }} */
  const state = { best: null, bestArea: 0 };

  EnumWindows((hwnd, _lParam) => {
    if (!hwnd || !IsWindowVisible(hwnd)) return true;

    const pidOut = [0];
    const tid = GetWindowThreadProcessId(hwnd, pidOut);
    if (!tid || !targetPids.has(pidOut[0])) return true;

    const rc = {};
    if (!GetWindowRect(hwnd, rc)) return true;

    const area = rectArea(rc.left, rc.top, rc.right, rc.bottom);
    if (area > state.bestArea) {
      state.bestArea = area;
      state.best = hwnd;
    }
    return true;
  }, 0);

  return state.best;
}

/**
 * Try to obtain the console window for `pid` directly via the Win32 console API.
 * Electron's main process is a GUI subsystem app with no attached console, so
 * `AttachConsole` will succeed for any console process and is harmless otherwise.
 * The `try/finally` guarantees we detach so we don't leak our process into the
 * child's console.
 *
 * @param {number} pid
 * @returns {number | null} HWND of the console window, or null if `pid` has no console.
 */
function getConsoleWindowForPid(pid) {
  if (!AttachConsole(pid)) return null;
  try {
    const hwnd = Number(GetConsoleWindow());
    return hwnd || null;
  } finally {
    try {
      FreeConsole();
    } catch {
      // ignore
    }
  }
}

/**
 * Find the largest visible top-level window whose owning process executable
 * matches `exePath` (case-insensitive basename match). Used as a fallback when
 * the spawned launcher exits immediately (single-instance apps like Sublime
 * Text, VS Code, Chrome, …) and hands the open command off to a pre-existing
 * process whose PID we never see.
 *
 * @param {string} exePath
 */
function findMainWindowByExe(exePath) {
  const targetBase = path.basename(exePath).toLowerCase();
  if (!targetBase) return null;

  const rows = getCachedProcessRows(400) || [];
  const matchingPids = new Set();
  for (const row of rows) {
    const exe = row.ExecutablePath ? path.basename(row.ExecutablePath).toLowerCase() : '';
    const name = row.Name ? row.Name.toLowerCase() : '';
    if (exe === targetBase || name === targetBase) {
      matchingPids.add(row.ProcessId);
    }
  }
  if (matchingPids.size === 0) return null;
  return findMainWindowForPidSet(matchingPids);
}

function waitForMainWindow(pid, exePath, { timeoutMs = 15000, intervalMs = 150 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        // Console apps (cmd.exe, powershell.exe, ...) — conhost owns the HWND but is
        // not a descendant of the spawned PID, so EnumWindows-by-PID cannot find it.
        const consoleHwnd = getConsoleWindowForPid(pid);
        if (consoleHwnd) {
          dbg('found console window for pid', pid, '→ HWND', consoleHwnd);
          resolve(consoleHwnd);
          return;
        }

        // GUI apps — find the largest visible top-level window owned by the spawned
        // process or any of its descendants (e.g. a launcher that re-execs itself).
        const rows = getCachedProcessRows(400) || [];
        const related = collectDescendantPids(pid, rows);
        const hwnd = findMainWindowForPidSet(related);
        if (hwnd) {
          dbg('found window via descendant PID set', [...related], '→ HWND', hwnd);
          resolve(hwnd);
          return;
        }

        // Single-instance launchers (Sublime, Code, Chrome, ...) re-use an existing
        // process and the spawned PID exits before any window is created in it.
        // Fall back to matching by executable basename.
        if (exePath) {
          const byExe = findMainWindowByExe(exePath);
          if (byExe) {
            dbg('found window via exe-name fallback for', path.basename(exePath), '→ HWND', byExe);
            resolve(byExe);
            return;
          }
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error('Timed out waiting for application window'));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

/**
 * Attach `childHwnd` as an *owned* top-level window of `parentHwnd` (not a
 * Win32 child window). This is the only strategy that works reliably for
 * GPU-accelerated apps (Sublime Text, VS Code, Chrome, Edge, modern Office),
 * because their Skia / D3D swap chain is bound to the original top-level HWND
 * and cannot survive a `SetParent`. As an overlay:
 *
 *   • the swap chain stays valid → the window keeps painting
 *   • owned windows minimize/restore/close with their owner
 *   • owned windows do not appear in the taskbar
 *   • z-order stays above the host but below other apps
 *
 * Frame chrome (caption, thick border, sysmenu, min/max boxes) is stripped so
 * the window looks like a true panel embedded in the host slot.
 *
 * @param {number} childHwnd
 * @param {number} parentHwnd
 */
function attachWindow(childHwnd, parentHwnd) {
  ShowWindow(childHwnd, SW_RESTORE);

  const style = Number(GetWindowLongPtrW(childHwnd, GWL_STYLE));
  const newStyle =
    (style &
      ~(
        WS_CAPTION |
        WS_THICKFRAME |
        WS_MINIMIZEBOX |
        WS_MAXIMIZEBOX |
        WS_SYSMENU |
        WS_BORDER |
        WS_DLGFRAME |
        WS_CHILD |
        WS_MINIMIZE
      )) |
    WS_POPUP |
    WS_VISIBLE;
  SetWindowLongPtrW(childHwnd, GWL_STYLE, newStyle);

  // Hide from taskbar / Alt-Tab; force the window to be treated as a tool window.
  const exStyle = Number(GetWindowLongPtrW(childHwnd, GWL_EXSTYLE));
  const newExStyle = (exStyle & ~WS_EX_APPWINDOW) | WS_EX_TOOLWINDOW;
  SetWindowLongPtrW(childHwnd, GWL_EXSTYLE, newExStyle);

  // Set the *owner* (not the parent). GWLP_HWNDPARENT on a top-level window
  // changes ownership, which is what we want — owned windows live above their
  // owner and follow its lifecycle without being clipped to its client area.
  SetWindowLongPtrW(childHwnd, GWLP_HWNDPARENT, parentHwnd);

  SetWindowPos(
    childHwnd,
    0,
    0,
    0,
    0,
    0,
    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
  );
  ShowWindow(childHwnd, SW_SHOWNOACTIVATE);
  // `SetWindowDisplayAffinity` / refresh is applied from the main process via
  // `configureEmbedContentMirroring` so it stays in sync with `setContentProtection`.
}

function detachWindow(childHwnd) {
  if (!childHwnd) return;
  try {
    const owner = getWindowOwnerPid(childHwnd);
    if (owner) markAffinityInjectBrokenOk(owner);
  } catch {
    // ignore
  }
  try {
    stopCaptureProtectionRefresh();
    // Hide first so the user doesn't see the window jump to a stray location
    // before our owning relationship is dropped.
    ShowWindow(childHwnd, SW_HIDE);
    SetWindowLongPtrW(childHwnd, GWLP_HWNDPARENT, 0);
    setEmbeddedCaptureExclusion(childHwnd, false);
  } catch {
    // Best-effort cleanup
  } finally {
    closeInjectionProcessHandles();
  }
}

/**
 * Tear down an embed: detach from the (possibly still-alive) host HWND, end the
 * spawned child if any, then terminate the window-owning process so single‑instance
 * apps (Sublime, Code, …) do not stay visible after Electron closes.
 *
 * @param {{ hwnd?: number; child?: import('child_process').ChildProcess | null }} state
 */
function shutdownEmbedded(state) {
  if (!state || typeof state !== 'object') return;
  const hwnd = state.hwnd;
  const child = state.child;

  let ownerPid = 0;
  if (hwnd) {
    try {
      ownerPid = getWindowOwnerPid(hwnd);
    } catch {
      // ignore
    }
    try {
      detachWindow(hwnd);
    } catch {
      // ignore
    }
  }

  if (child && !child.killed) {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }

  if (!ownerPid || ownerPid === (process.pid >>> 0)) return;
  tryEnableSeDebugPrivilege();
  let hProc = null;
  try {
    hProc = OpenProcess(PROCESS_TERMINATE, 0, ownerPid);
    if (!hProc) {
      hProc = OpenProcess(PROCESS_ALL_ACCESS, 0, ownerPid);
    }
    if (hProc) {
      TerminateProcess(hProc, 1);
    }
  } catch {
    // ignore — e.g. already exited or access denied
  } finally {
    if (hProc) {
      try {
        CloseHandle(hProc);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Position the overlay over the slot. `(x, y)` is in the parent's CLIENT-area
 * coordinates (which is what the renderer measures via `getBoundingClientRect`),
 * so we convert to screen coords via `ClientToScreen` and use `SetWindowPos`
 * (top-level windows live in screen space).
 *
 * @param {number} childHwnd
 * @param {number} parentHwnd
 * @param {number} x
 * @param {number} y
 * @param {number} w
 * @param {number} h
 */
function moveEmbedded(childHwnd, parentHwnd, x, y, w, h) {
  if (!childHwnd || !parentHwnd) return;
  const iw = Math.max(1, Math.floor(w));
  const ih = Math.max(1, Math.floor(h));
  const pt = { x: Math.floor(x), y: Math.floor(y) };
  ClientToScreen(parentHwnd, pt);
  dbg(
    'moveEmbedded HWND',
    childHwnd,
    'client',
    { x: Math.floor(x), y: Math.floor(y), w: iw, h: ih },
    'screen',
    { x: pt.x, y: pt.y }
  );
  // Do not use SWP_SHOWWINDOW: it forces the HWND visible. Main calls `applyEmbedLayout`
  // on every host move/resize; that would undo `ShowWindow(SW_HIDE)` during capture
  // suppression and cause hide/show flicker.
  SetWindowPos(
    childHwnd,
    0,
    pt.x,
    pt.y,
    iw,
    ih,
    SWP_NOZORDER | SWP_NOACTIVATE
  );
}

/** Read a UTF-16 buffer back into a JS string. */
function readUtf16(buf, charCount) {
  const bytes = Math.max(0, charCount * 2);
  if (bytes <= 0) return '';
  return Buffer.from(buf.buffer, buf.byteOffset, bytes).toString('utf16le');
}

function getWindowTitle(hwnd) {
  const buf = Buffer.alloc(512);
  const n = GetWindowTextW(hwnd, buf, 256);
  return readUtf16(buf, n);
}

function getWindowClass(hwnd) {
  const buf = Buffer.alloc(512);
  const n = GetClassNameW(hwnd, buf, 256);
  return readUtf16(buf, n);
}

/**
 * @param {number} parentHwnd
 * @returns {{ x: number, y: number, w: number, h: number }}
 */
function getClientSize(parentHwnd) {
  const rc = {};
  if (!GetClientRect(parentHwnd, rc)) {
    return { x: 0, y: 0, w: 800, h: 600 };
  }
  return {
    x: rc.left,
    y: rc.top,
    w: rc.right - rc.left,
    h: rc.bottom - rc.top
  };
}

/**
 * Lowercase image basename (e.g. `snippingtool.exe`) for the process that owns `hwnd`.
 * @param {number} hwnd
 * @returns {string}
 */
function getProcessImageBasenameFromHwnd(hwnd) {
  const pidBuf = [0];
  try {
    if (!GetWindowThreadProcessId(hwnd, pidBuf)) return '';
  } catch {
    return '';
  }
  const pid = Number(pidBuf[0]) >>> 0;
  if (!pid) return '';
  let hProc = null;
  try {
    hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!hProc) return '';
    const wide = Buffer.alloc(520 * 2);
    const sizeBuf = Buffer.alloc(4);
    sizeBuf.writeUInt32LE(520, 0);
    if (!QueryFullProcessImageNameW(hProc, 0, wide, sizeBuf)) return '';
    const nchars = Math.min(520, sizeBuf.readUInt32LE(0));
    const full = readUtf16(wide, nchars);
    return path.basename(full).toLowerCase();
  } catch {
    return '';
  } finally {
    if (hProc) {
      try {
        CloseHandle(hProc);
      } catch {
        // ignore
      }
    }
  }
}

function isWinShiftSHotkeyChordHeld() {
  try {
    const winDown = (GetAsyncKeyState(0x5b) & 0x8000) !== 0 || (GetAsyncKeyState(0x5c) & 0x8000) !== 0;
    const shiftDown = (GetAsyncKeyState(0x10) & 0x8000) !== 0;
    const sDown = (GetAsyncKeyState(0x53) & 0x8000) !== 0;
    return winDown && shiftDown && sDown;
  } catch {
    return false;
  }
}

/** VK_SNAPSHOT — Print Screen; Snipping may still leave our HWND focused. */
const VK_SNAPSHOT = 0x2c;

function isPrintScreenKeyIndicator() {
  try {
    const k = GetAsyncKeyState(VK_SNAPSHOT);
    return (k & 0x8000) !== 0 || (k & 1) !== 0;
  } catch {
    return false;
  }
}

/**
 * Win+Shift+S / Snip often shows a topmost shell window while **foreground** stays
 * on the host — detect known snip UI classes/titles.
 *
 * @param {number} mainHwnd
 * @param {number} embedHwnd
 */
/**
 * Processes whose top-level windows often expose an explicit "sharing" / "stop sharing"
 * title while screen capture is active. Zoom/Teams/etc. usually bypass Chromium's
 * `isBeingCaptured()` because they use native DXGI/GDI, not WebRTC.
 *
 * Keep this list tight to avoid hiding the embed whenever these apps are merely focused.
 */
const MEETING_CAPTURE_HOST_EXE = new Set([
  'ms-teams.exe',
  'teams.exe',
  'zoom.exe',
  'zoom.us.exe',
  'cpthost.exe',
  'webexhost.exe',
  'g2mcomm.exe',
  'slack.exe'
]);

/**
 * @param {string} titleLower from GetWindowTextW
 * @returns {boolean}
 */
function titleSuggestsActiveMeetingScreenShare(titleLower) {
  if (!titleLower) return false;
  /** Phrases that usually appear only while a share session is live (toolbar / banner). */
  const strong = [
    'stop sharing',
    'stop share',
    'your screen is being shared',
    'you are screen sharing',
    "you're screen sharing",
    'you are sharing',
    "you're sharing",
    'sharing your screen',
    'sharing this window',
    'shared their screen',
    ' is sharing their screen',
    'sharing paused',
    'sharing will begin',
    'presenting live',
    'you are presenting',
    '画面共有中',
    '공유 중'
  ];
  for (const s of strong) {
    if (titleLower.includes(s)) return true;
  }
  /** Narrower secondary phrases (still restricted to MEETING_CAPTURE_HOST_EXE windows). */
  const secondary = ['screen share', 'window share', 'share screen'];
  for (const s of secondary) {
    if (titleLower.includes(s)) return true;
  }
  return false;
}

/**
 * True when a visible top-level window from a meeting host process has a title
 * consistent with an active screen/window share (native capture path).
 * Cached: full EnumWindows + per-HWND QueryFullProcessImageName is too heavy for 50ms polls.
 */
let meetingShareChromeCache = { at: 0, value: false };
const MEETING_SHARE_CHROME_CACHE_MS = 250;

function computeMeetingScreenShareChromePresent() {
  let found = false;
  try {
    EnumWindows((hwnd, _lParam) => {
      const h = hwndUint(hwnd);
      if (!h || !IsWindowVisible(h)) return true;
      const exe = getProcessImageBasenameFromHwnd(h);
      if (!MEETING_CAPTURE_HOST_EXE.has(exe)) return true;
      let title = '';
      try {
        title = getWindowTitle(h).toLowerCase();
      } catch {
        return true;
      }
      if (titleSuggestsActiveMeetingScreenShare(title)) {
        found = true;
        return false;
      }
      return true;
    }, 0);
  } catch {
    return false;
  }
  return found;
}

function isMeetingScreenShareChromePresent() {
  const now = Date.now();
  if (now - meetingShareChromeCache.at < MEETING_SHARE_CHROME_CACHE_MS) {
    return meetingShareChromeCache.value;
  }
  const value = computeMeetingScreenShareChromePresent();
  meetingShareChromeCache = { at: now, value };
  return value;
}

/** Throttle EnumWindows for OBS / ShareX style recording indicators. */
let desktopRecordChromeCache = { at: 0, value: false };
const DESKTOP_RECORD_CHROME_CACHE_MS = 250;

/**
 * True when OBS (or similar) has a visible window whose title indicates active
 * recording/streaming/replay. Catches the common case where our app stays
 * foreground while a display capturer runs in the background.
 */
function computeDesktopRecordChromePresent() {
  let found = false;
  try {
    EnumWindows((hwnd, _lParam) => {
      const h = hwndUint(hwnd);
      if (!h || !IsWindowVisible(h)) return true;
      const exe = getProcessImageBasenameFromHwnd(h);
      let title = '';
      try {
        title = getWindowTitle(h).toLowerCase();
      } catch {
        return true;
      }
      const t = title.replace(/^\u200e+/, '').trimStart();

      if (exe === 'obs64.exe' || exe === 'obs32.exe' || exe === 'obs.exe') {
        if (
          t.startsWith('recording:') ||
          t.startsWith('live:') ||
          t.startsWith('replay:') ||
          t.includes(' — replay') ||
          t.includes(' - replay')
        ) {
          found = true;
          return false;
        }
        return true;
      }

      if (exe === 'sharex.exe') {
        if (t.includes('screen record') || t.includes('screenrec') || t.startsWith('recording')) {
          found = true;
          return false;
        }
        return true;
      }

      if (exe === 'discord.exe') {
        if (
          t.includes('you are streaming') ||
          t.includes('stream kit') ||
          (t.includes('live on') && t.includes('discord'))
        ) {
          found = true;
          return false;
        }
        return true;
      }

      return true;
    }, 0);
  } catch {
    return false;
  }
  return found;
}

function isDesktopRecordChromePresent() {
  const now = Date.now();
  if (now - desktopRecordChromeCache.at < DESKTOP_RECORD_CHROME_CACHE_MS) {
    return desktopRecordChromeCache.value;
  }
  const value = computeDesktopRecordChromePresent();
  desktopRecordChromeCache = { at: now, value };
  return value;
}

function isSnipLikeOverlayPresent(mainHwnd, embedHwnd) {
  const main = hwndUint(mainHwnd);
  const emb = hwndUint(embedHwnd);
  let found = false;
  try {
    EnumWindows((hwnd, _lParam) => {
      const h = hwndUint(hwnd);
      if (!h || h === main || h === emb) return true;
      try {
        if (!IsWindowVisible(h)) return true;
        const ex = Number(GetWindowLongPtrW(h, GWL_EXSTYLE));
        const top = (ex & WS_EX_TOPMOST) !== 0;
        let cls = '';
        let title = '';
        try {
          cls = getWindowClass(h).toLowerCase();
          title = getWindowTitle(h).toLowerCase();
        } catch {
          return true;
        }

        const strongClass =
          cls.includes('screensketch') ||
          cls.includes('snippingtool') ||
          cls.includes('screenclipping') ||
          cls.includes('ms-screenclip');

        const titledSnip =
          title.includes('snipping tool') ||
          title.includes('screen clipping') ||
          title.includes('screen snip') ||
          title.includes('snip & sketch');

        if (strongClass || titledSnip) {
          found = true;
          return false;
        }
        if (top && cls.includes('applicationframewindow') && (title.includes('snip') || title.includes('clip'))) {
          found = true;
          return false;
        }
      } catch {
        return true;
      }
      return true;
    }, 0);
  } catch {
    return false;
  }
  return found;
}

/**
 * When `SetWindowDisplayAffinity` is ignored (Win11 + cross-process overlays, GPU
 * surfaces, Snipping Tool capture path, …), temporarily hiding the embed is the
 * only reliable way to keep it off screenshots.
 *
 * @param {number} mainHwnd  Electron BrowserWindow native HWND
 * @param {number} embedHwnd  Embedded top-level HWND
 * @returns {boolean}  true → caller should hide the embed
 */
function shouldHideEmbeddedForScreenCapture(mainHwnd, embedHwnd) {
  if (isWinShiftSHotkeyChordHeld()) return true;
  if (isPrintScreenKeyIndicator()) return true;
  if (isSnipLikeOverlayPresent(mainHwnd, embedHwnd)) return true;
  if (isMeetingScreenShareChromePresent()) return true;
  if (isDesktopRecordChromePresent()) return true;

  let fg = 0;
  try {
    fg = hwndUint(GetForegroundWindow());
  } catch {
    return false;
  }
  if (!fg) return false;
  const main = hwndUint(mainHwnd);
  const emb = hwndUint(embedHwnd);
  if (fg === main || fg === emb) return false;

  const exe = getProcessImageBasenameFromHwnd(fg);
  /** @type {Set<string>} */
  const captureExes = new Set([
    'screenclip.exe',
    'ms-screenclip.exe',
    'snippingtool.exe',
    'snippingsketch.exe',
    'xboxgamebar.exe',
    'gamebar.exe',
    'gamebarftserver.exe',
    'obs64.exe',
    'obs32.exe',
    'obs.exe',
    'sharex.exe',
    'fraps.exe',
    'bandicam.exe',
    'bdcam.exe',
    'xsplit.core.exe',
    'xsplit_broadcaster.exe',
    'streamlabs obs.exe',
    'streamlabs obs32.exe',
    'nvidia share.exe',
    'nvidia geforce overlay.exe',
    'amdow.exe',
    'raptr.exe'
  ]);
  if (captureExes.has(exe)) return true;

  let cls = '';
  let title = '';
  try {
    cls = getWindowClass(fg).toLowerCase();
    title = getWindowTitle(fg).toLowerCase();
  } catch {
    // ignore
  }
  if (cls.includes('screensketch') || cls.includes('snippingtool')) return true;
  if (exe === 'shellexperiencehost.exe' && (title.includes('clip') || title.includes('snip'))) {
    return true;
  }
  return false;
}

/**
 * @param {number} embedHwnd
 * @param {boolean} visible
 * @param {boolean} [applyAffinityWhenShowing=true] When false, only `ShowWindow` (host `setContentProtection(false)`).
 */
function setEmbedVisibleForScreenCapture(embedHwnd, visible, applyAffinityWhenShowing = true) {
  if (!embedHwnd) return;
  /** Owned GPU / dialog HWNDs are not always hidden with the primary frame. */
  const roots = listEmbedTopLevelCaptureRoots(embedHwnd);
  const seq = visible ? roots : [...roots].reverse();
  for (const h of seq) {
    if (!h) continue;
    try {
      ShowWindow(h, visible ? SW_SHOWNOACTIVATE : SW_HIDE);
    } catch {
      // ignore
    }
  }
  if (visible && applyAffinityWhenShowing) {
    try {
      setEmbeddedCaptureExclusion(embedHwnd, true);
    } catch {
      // ignore
    }
  }
}

function reapplyEmbeddedCaptureExclusion(embedHwnd) {
  if (!embedHwnd) return;
  try {
    setEmbeddedCaptureExclusion(embedHwnd, true);
  } catch {
    // ignore
  }
}

/**
 * Match the embedded HWND tree to Electron `BrowserWindow.setContentProtection`.
 * When `enabled` is true: apply `WDA_EXCLUDEFROMCAPTURE` (plus periodic refresh).
 * When false: clear affinity and stop refresh (same as turning host protection off).
 *
 * @param {number} embedHwnd
 * @param {boolean} enabled
 */
function configureEmbedContentMirroring(embedHwnd, enabled) {
  if (!embedHwnd) return;
  if (enabled) {
    setEmbeddedCaptureExclusion(embedHwnd, true);
    startCaptureProtectionRefresh(embedHwnd);
  } else {
    stopCaptureProtectionRefresh();
    setEmbeddedCaptureExclusion(embedHwnd, false);
  }
}

module.exports = {
  hwndFromElectronHandle,
  shutdownEmbedded,
  isEmbedCapturePolicyWeakerThanHost,
  isAffinityInjectBrokenForEmbedHwnd,
  reapplyEmbeddedCaptureExclusion,
  configureEmbedContentMirroring,
  spawnAndEmbed(parentHwndBuffer, exePath, args = [], options = {}) {
    const parentHwnd = hwndFromElectronHandle(parentHwndBuffer);
    if (parentHwnd == null || parentHwnd === 0) throw new Error('Invalid parent window handle');

    const child = spawn(exePath, args, {
      detached: false,
      stdio: 'ignore',
      windowsHide: false
    });

    if (!child.pid) {
      throw new Error('Failed to start process');
    }

    processSnapshotCache.rows = null;
    processSnapshotCache.at = 0;

    dbg('spawned', exePath, 'args', args, 'pid', child.pid);

    return waitForMainWindow(child.pid, exePath).then((hwnd) => {
      const beforeRect = {};
      GetWindowRect(hwnd, beforeRect);
      dbg(
        'attaching HWND',
        hwnd,
        'class',
        JSON.stringify(getWindowClass(hwnd)),
        'title',
        JSON.stringify(getWindowTitle(hwnd)),
        'beforeRect',
        beforeRect
      );

      attachWindow(hwnd, parentHwnd);

      const client = getClientSize(parentHwnd);
      dbg('parent client size', client);
      moveEmbedded(hwnd, parentHwnd, 0, 0, client.w, client.h);

      const afterRect = {};
      GetWindowRect(hwnd, afterRect);
      const childClient = {};
      GetClientRect(hwnd, childClient);
      dbg(
        'after attach windowRect',
        afterRect,
        'clientRect',
        childClient,
        'visible',
        IsWindowVisible(hwnd)
      );

      const mirror = options.mirrorContentProtection !== false;
      configureEmbedContentMirroring(hwnd, mirror);

      return { child, hwnd, parentHwnd };
    });
  },
  moveEmbedded,
  detachWindow,
  getClientSize,
  shouldHideEmbeddedForScreenCapture,
  setEmbedVisibleForScreenCapture
};
