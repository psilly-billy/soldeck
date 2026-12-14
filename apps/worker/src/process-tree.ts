/**
 * Stopping a program and everything it started, on every platform. Used by the infrastructure
 * commands and by the Google sign-in (gcloud-sign-in.ts).
 */
import { spawnSync, type ChildProcess } from 'node:child_process';
import { win32 } from 'node:path';
import { windowsPowerShellEnvironment, windowsPowerShellProgram, windowsSystemRoot } from '../../../packages/core/src/windows-powershell';

/**
 * Runs a system program to its end and says how it ended (`status` is null when it could not run or was cut off).
 * `env` replaces the environment when given.
 */
export type StopProgramRunner = (
  file: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv,
) => { status: number | null };

const runStopProgram: StopProgramRunner = (file, args, timeoutMs, env) =>
  spawnSync(file, args, { stdio: 'ignore', windowsHide: true, timeout: timeoutMs, ...(env ? { env } : {}) });

/** How long a program gets to stop by itself (POSIX) before it is killed. */
export const PROCESS_STOP_GRACE_MS = 10_000;

/**
 * The PowerShell that stops a process and everything it started, when taskkill cannot. A process
 * counts as started by another only if it was created after it, because Windows reuses process
 * numbers and keeps the number of a parent that has ended.
 */
function powershellTreeStop(pid: number) {
  return [
    `$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CreationDate)`,
    `$root = $all | Where-Object { $_.ProcessId -eq ${pid} }`,
    'if (-not $root) { exit 1 }',
    '$tree = New-Object System.Collections.ArrayList; [void]$tree.Add($root); $i = 0',
    'while ($i -lt $tree.Count) { $p = $tree[$i]; foreach ($c in $all) { if ($c.ParentProcessId -eq $p.ProcessId -and $c.CreationDate -ge $p.CreationDate -and $c.ProcessId -ne $p.ProcessId) { [void]$tree.Add($c) } }; $i++ }',
    '$failed = 0',
    'for ($j = $tree.Count - 1; $j -ge 0; $j--) { try { Stop-Process -Id $tree[$j].ProcessId -Force -ErrorAction Stop } catch { if (Get-Process -Id $tree[$j].ProcessId -ErrorAction SilentlyContinue) { $failed++ } } }',
    'exit $failed',
  ].join('; ');
}

/**
 * Stops a command and everything it started.
 *
 * - Windows: ending the program alone leaves the provider it started running, with the access token in
 *   its environment and the working folder locked. `taskkill /T /F` ends the whole tree; it is
 *   started from the Windows folder, so a PATH without it does not matter, and it gets ten seconds.
 *   If it cannot run or fails, PowerShell finds the tree and stops it; then the program itself is ended.
 * - Elsewhere: the program receives SIGTERM and stops its provider itself; if it is still running after
 *   `PROCESS_STOP_GRACE_MS`, it receives SIGKILL.
 */
export function stopProcessTree(
  child: Pick<ChildProcess, 'pid' | 'kill'> & Partial<Pick<ChildProcess, 'exitCode' | 'signalCode'>>,
  platform: NodeJS.Platform = process.platform,
  run: StopProgramRunner = runStopProgram,
  systemRoot: string = windowsSystemRoot(),
): void {
  if (platform === 'win32') {
    if (child.pid !== undefined) {
      const attempt = (file: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => {
        try {
          return (env ? run(file, args, timeoutMs, env) : run(file, args, timeoutMs)).status === 0;
        } catch {
          return false;
        }
      };
      const pid = String(child.pid);
      if (!attempt(win32.join(systemRoot, 'System32', 'taskkill.exe'), ['/pid', pid, '/T', '/F'], 10_000)) {
        // Only Windows PowerShell's own modules: started from PowerShell 7 it could not load Get-CimInstance.
        attempt(windowsPowerShellProgram(systemRoot),
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', powershellTreeStop(child.pid)], 30_000,
          windowsPowerShellEnvironment(process.env, systemRoot));
      } else {
        return;
      }
    }
    child.kill();
    return;
  }
  child.kill('SIGTERM');
  const escalate = setTimeout(() => {
    if ((child.exitCode ?? null) === null && (child.signalCode ?? null) === null) child.kill('SIGKILL');
  }, PROCESS_STOP_GRACE_MS);
  escalate.unref?.();
}
