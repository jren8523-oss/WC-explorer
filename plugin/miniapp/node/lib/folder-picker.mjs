import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError } from './util.mjs';

// 使用 Windows 现代文件夹选择对话框（IFileOpenDialog + FOS_PICKFOLDERS），失败时退回 FolderBrowserDialog。
export const PS_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [System.Text.Encoding]::UTF8
$title = $env:WCE_PICK_TITLE
$init = $env:WCE_PICK_INIT
$code = @"
using System;
using System.Runtime.InteropServices;
public static class MpFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] private class FileOpenDialog { }
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int alignment);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
    void GetResults(IntPtr ppenum);
    void GetSelectedItems(IntPtr ppsai);
  }
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
  private static extern int SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);
  public static string Pick(string title, string initial) {
    var dlg = (IFileOpenDialog)new FileOpenDialog();
    try {
      uint opts;
      dlg.GetOptions(out opts);
      opts |= 0x00000020u | 0x00000040u | 0x00000010u;
      dlg.SetOptions(opts);
      if (!string.IsNullOrEmpty(title)) dlg.SetTitle(title);
      if (!string.IsNullOrEmpty(initial)) {
        try {
          Guid iid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
          IShellItem item;
          if (SHCreateItemFromParsingName(initial, IntPtr.Zero, ref iid, out item) == 0 && item != null) dlg.SetFolder(item);
        } catch { }
      }
      int hr = dlg.Show(IntPtr.Zero);
      if (hr != 0) return null;
      IShellItem result;
      dlg.GetResult(out result);
      string path;
      result.GetDisplayName(0x80058000u, out path);
      return path;
    } finally {
      Marshal.ReleaseComObject(dlg);
    }
  }
}
"@
$picked = $null
$modernOk = $false
try {
  Add-Type -TypeDefinition $code -Language CSharp
  $modernOk = $true
} catch { $modernOk = $false }
if ($env:WCE_PICK_SELFTEST -eq '1') {
  if ($modernOk) { [Console]::Out.Write('SELFTEST_MODERN_OK') } else { [Console]::Out.Write('SELFTEST_MODERN_FAIL') }
  exit 0
}
if ($modernOk) {
  try { $picked = [MpFolderPicker]::Pick($title, $init) } catch { $modernOk = $false }
  if ($modernOk) { if ($picked) { [Console]::Out.Write($picked) }; exit 0 }
}
# 回退：经典 FolderBrowserDialog
try {
  Add-Type -AssemblyName System.Windows.Forms
try { Add-Type -AssemblyName System.Drawing } catch { }
  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
  $dlg.Description = $title
  $dlg.ShowNewFolderButton = $true
  if ($init -and (Test-Path -LiteralPath $init)) { $dlg.SelectedPath = $init }
  $owner = New-Object System.Windows.Forms.Form
  $owner.TopMost = $true
  $owner.ShowInTaskbar = $false
  $owner.StartPosition = 'Manual'
  $owner.Location = New-Object System.Drawing.Point(-32000, -32000)
  $owner.Size = New-Object System.Drawing.Size(1, 1)
  $owner.Show()
  $r = $dlg.ShowDialog($owner)
  $owner.Close()
  if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }
} catch { [Console]::Error.Write($_.Exception.Message); exit 2 }
`;

let scriptPath = '';

function ensureScript() {
  if (scriptPath) return scriptPath;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wce-pick-'));
  scriptPath = path.join(dir, 'pick.ps1');
  writeFileSync(scriptPath, PS_SCRIPT, 'utf8');
  return scriptPath;
}

export function pickFolder({ title = '选择下载保存目录', initial = '' } = {}) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') { reject(new AppError('UNSUPPORTED', '当前系统不支持选择文件夹', 501)); return; }
    let file;
    try { file = ensureScript(); } catch { reject(new AppError('PICK_FAILED', '无法启动文件夹选择窗口', 500)); return; }
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', file], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, WCE_PICK_TITLE: String(title || ''), WCE_PICK_INIT: String(initial || '') },
      });
    } catch { reject(new AppError('PICK_FAILED', '无法启动文件夹选择窗口', 500)); return; }
    const out = [];
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 10 * 60 * 1000);
    child.stdout.on('data', (d) => out.push(d.toString('utf8')));
    child.stderr.on('data', (d) => { if (err.length < 2000) err += d.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); reject(new AppError('PICK_FAILED', '无法启动文件夹选择窗口', 500)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const text = out.join('').trim();
      if (code === 0 && text) { resolve({ path: text }); return; }
      if (code === 0) { resolve({ path: '' }); return; }
      reject(new AppError('PICK_FAILED', err.trim() ? '无法打开文件夹选择窗口：' + err.trim().slice(0, 120) : '无法打开文件夹选择窗口', 500));
    });
  });
}
