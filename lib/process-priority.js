'use strict';

const os = require('node:os');
const { execFile } = require('node:child_process');

const PRIORITY_NORMAL = os.constants?.priority?.PRIORITY_NORMAL ?? 0;
const POWERSHELL_PATH = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const PRIORITY_HEAL_TIMEOUT_MS = 10_000;

const WINDOWS_PRIORITY_HEAL_SCRIPT = [
  "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';",
  '$targetPid = [int]$env:MHU_HEAL_PID;',
  'if ($targetPid -le 0) { exit 1 }',
  '$src = @"',
  'using System;',
  'using System.Collections.Generic;',
  'using System.Runtime.InteropServices;',
  'public static class MhuPriorityHealer {',
  '  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
  '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);',
  '  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint GetPriorityClass(IntPtr h);',
  '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetPriorityClass(IntPtr h, uint cls);',
  '  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);',
  '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool Process32First(IntPtr snap, ref PROCESSENTRY32 pe);',
  '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool Process32Next(IntPtr snap, ref PROCESSENTRY32 pe);',
  '  [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr h, int infoClass, out int info, int len, out int retLen);',
  '  [DllImport("ntdll.dll")] public static extern int NtSetInformationProcess(IntPtr h, int infoClass, ref int info, int len);',
  '  [StructLayout(LayoutKind.Sequential)] public struct PROCESSENTRY32 {',
  '    public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;',
  '    public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;',
  '    public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;',
  '  }',
  '  static List<int> FindChildren(int parentPid) {',
  '    var result = new List<int>();',
  '    IntPtr snap = CreateToolhelp32Snapshot(2, 0);',
  '    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return result;',
  '    try {',
  '      var pe = new PROCESSENTRY32 { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };',
  '      if (Process32First(snap, ref pe)) {',
  '        do {',
  '          if ((int)pe.th32ParentProcessID == parentPid && (int)pe.th32ProcessID != parentPid) result.Add((int)pe.th32ProcessID);',
  '        } while (Process32Next(snap, ref pe));',
  '      }',
  '    } finally { CloseHandle(snap); }',
  '    return result;',
  '  }',
  '  static bool HealHandle(IntPtr h, bool healCpu, out int ioBefore, out int ioAfter, out int pageBefore, out int pageAfter) {',
  '    ioBefore = -1; ioAfter = -1; pageBefore = -1; pageAfter = -1;',
  '    int ret = 0;',
  '    bool changed = false;',
  '    if (healCpu) {',
  '      uint cls = GetPriorityClass(h);',
  '      if (cls == 0x4000 || cls == 0x40) { if (SetPriorityClass(h, 0x20)) changed = true; }',
  '    }',
  '    if (NtQueryInformationProcess(h, 33, out ioBefore, 4, out ret) == 0) {',
  '      ioAfter = ioBefore;',
  '      if (ioBefore >= 0 && ioBefore < 2) {',
  '        int targetIo = 2;',
  '        if (NtSetInformationProcess(h, 33, ref targetIo, 4) == 0) {',
  '          NtQueryInformationProcess(h, 33, out ioAfter, 4, out ret);',
  '          if (ioAfter != ioBefore) changed = true;',
  '        }',
  '      }',
  '    }',
  '    if (NtQueryInformationProcess(h, 39, out pageBefore, 4, out ret) == 0) {',
  '      pageAfter = pageBefore;',
  '      if (pageBefore >= 0 && pageBefore < 5) {',
  '        int targetPage = 5;',
  '        if (NtSetInformationProcess(h, 39, ref targetPage, 4) == 0) {',
  '          NtQueryInformationProcess(h, 39, out pageAfter, 4, out ret);',
  '          if (pageAfter != pageBefore) changed = true;',
  '        }',
  '      }',
  '    }',
  '    return changed;',
  '  }',
  '  public static string HealTree(int rootPid) {',
  '    int ioBefore = -1, ioAfter = -1, pageBefore = -1, pageAfter = -1, childrenHealed = 0;',
  '    int selfPid = System.Diagnostics.Process.GetCurrentProcess().Id;',
  '    IntPtr hRoot = OpenProcess(0x0600, false, rootPid);',
  '    if (hRoot != IntPtr.Zero) {',
  '      try { HealHandle(hRoot, true, out ioBefore, out ioAfter, out pageBefore, out pageAfter); }',
  '      finally { CloseHandle(hRoot); }',
  '    }',
  '    foreach (int childPid in FindChildren(rootPid)) {',
  '      if (childPid == selfPid) continue;',
  '      IntPtr hChild = OpenProcess(0x0600, false, childPid);',
  '      if (hChild == IntPtr.Zero) continue;',
  '      try {',
  '        int cIo0, cIo1, cPg0, cPg1;',
  '        if (HealHandle(hChild, true, out cIo0, out cIo1, out cPg0, out cPg1)) childrenHealed++;',
  '      } finally { CloseHandle(hChild); }',
  '    }',
  '    return string.Format("{{\\"ioBefore\\":{0},\\"ioAfter\\":{1},\\"pageBefore\\":{2},\\"pageAfter\\":{3},\\"childrenHealed\\":{4}}}", ioBefore, ioAfter, pageBefore, pageAfter, childrenHealed);',
  '  }',
  '}',
  '"@;',
  'Add-Type -TypeDefinition $src;',
  '[MhuPriorityHealer]::HealTree($targetPid)'
].join('\n');

function defaultWindowsPriorityRunner(pid, { timeoutMs = PRIORITY_HEAL_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      POWERSHELL_PATH,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_PRIORITY_HEAL_SCRIPT],
      {
        windowsHide: true,
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        encoding: 'utf8',
        env: { ...process.env, MHU_HEAL_PID: String(pid) }
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout || '').replace(/^\uFEFF/, '').trim());
          resolve(parsed);
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    );
    child.unref?.();
  });
}

async function healWindowsProcessPriority({
  pid = process.pid,
  platform = process.platform,
  getPriority = os.getPriority,
  setPriority = os.setPriority,
  runner = defaultWindowsPriorityRunner,
  onHealed = null,
  forceIoHeal = false
} = {}) {
  if (platform !== 'win32') {
    return { platform, skipped: true, healed: false };
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { platform, pid, skipped: true, healed: false };
  }

  let cpuBefore = null;
  let cpuAfter = null;
  let cpuHealed = false;
  try {
    cpuBefore = getPriority(pid);
    cpuAfter = cpuBefore;
  } catch {
    return { platform, pid, skipped: true, healed: false };
  }

  const cpuBelowNormal = Number.isFinite(cpuBefore) && cpuBefore > PRIORITY_NORMAL;
  if (!cpuBelowNormal && !forceIoHeal) {
    return {
      platform,
      pid,
      cpuBefore,
      cpuAfter,
      cpuHealed: false,
      ioBefore: null,
      ioAfter: null,
      pageBefore: null,
      pageAfter: null,
      ioHealed: false,
      pageHealed: false,
      childrenHealed: 0,
      healed: false
    };
  }

  if (cpuBelowNormal) {
    try {
      setPriority(pid, PRIORITY_NORMAL);
      cpuAfter = getPriority(pid);
      cpuHealed = cpuAfter <= PRIORITY_NORMAL && cpuAfter !== cpuBefore;
    } catch {}
  }

  let ioBefore = null;
  let ioAfter = null;
  let pageBefore = null;
  let pageAfter = null;
  let childrenHealed = 0;
  let ioHealFailed = false;

  if (typeof runner === 'function') {
    try {
      const nativeResult = await runner(pid);
      if (nativeResult && typeof nativeResult === 'object') {
        if (Number.isInteger(nativeResult.ioBefore)) ioBefore = nativeResult.ioBefore;
        if (Number.isInteger(nativeResult.ioAfter)) ioAfter = nativeResult.ioAfter;
        if (Number.isInteger(nativeResult.pageBefore)) pageBefore = nativeResult.pageBefore;
        if (Number.isInteger(nativeResult.pageAfter)) pageAfter = nativeResult.pageAfter;
        if (Number.isInteger(nativeResult.childrenHealed) && nativeResult.childrenHealed > 0) {
          childrenHealed = nativeResult.childrenHealed;
        }
      }
    } catch {
      ioHealFailed = true;
    }
  }

  const ioHealed = Number.isInteger(ioBefore) && Number.isInteger(ioAfter) && ioAfter > ioBefore;
  const pageHealed = Number.isInteger(pageBefore) && Number.isInteger(pageAfter) && pageAfter > pageBefore;
  const healed = Boolean(cpuHealed || ioHealed || pageHealed || childrenHealed > 0);
  const result = {
    platform,
    pid,
    cpuBefore,
    cpuAfter,
    cpuHealed,
    ioBefore,
    ioAfter,
    ioHealed,
    pageBefore,
    pageAfter,
    pageHealed,
    childrenHealed,
    ioHealFailed,
    healed
  };

  if (healed && typeof onHealed === 'function') {
    try { onHealed(result); } catch {}
  }

  return result;
}

module.exports = {
  PRIORITY_NORMAL,
  WINDOWS_PRIORITY_HEAL_SCRIPT,
  healWindowsProcessPriority
};
