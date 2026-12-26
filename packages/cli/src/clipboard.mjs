import { spawn } from 'node:child_process';

const POWERSHELL_SCRIPT =
  '$b=New-Object byte[] 65536;$ms=New-Object IO.MemoryStream;$s=[Console]::OpenStandardInput();' +
  'while(($n=$s.Read($b,0,$b.Length)) -gt 0){$ms.Write($b,0,$n)};' +
  'Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString($ms.ToArray()))';

function runPipe(command, args, text, env, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['pipe', 'ignore', 'pipe'], env, windowsHide: true });
    } catch (error) {
      resolve({ ok: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    let settled = false;
    let stderr = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore kill failure
      }
      finish({ ok: false, error: 'timeout' });
    }, timeoutMs);
    child.on('error', (error) => finish({ ok: false, error: error.message }));
    if (child.stderr) child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, error: `exit ${code}${stderr ? `: ${stderr.trim().slice(0, 200)}` : ''}` });
    });
    if (child.stdin) {
      child.stdin.on('error', () => {
        // EPIPE when the tool exits before reading stdin; the close handler reports it.
      });
      child.stdin.end(text, 'utf8');
    }
  });
}

export function clipboardCandidates(platform = process.platform) {
  if (platform === 'win32') {
    return [
      ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SCRIPT]],
      ['pwsh', ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SCRIPT]],
      ['clip.exe', []],
    ];
  }
  if (platform === 'darwin') return [['pbcopy', []]];
  return [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ];
}

/**
 * Copy text to the system clipboard using only built-in OS tools.
 * Returns { copied: boolean, command?: string, error?: string }.
 */
export async function copyToClipboard(text, { env = process.env, platform = process.platform, timeoutMs = 8000 } = {}) {
  let lastError = '没有可用的剪贴板工具';
  for (const [command, args] of clipboardCandidates(platform)) {
    const result = await runPipe(command, args, text, env, timeoutMs);
    if (result.ok) return { copied: true, command };
    lastError = result.error ?? lastError;
  }
  return { copied: false, error: lastError };
}
