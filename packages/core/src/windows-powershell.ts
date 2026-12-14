/**
 * Starting Windows PowerShell (powershell.exe, version 5.1) from Soldeck, on Windows only.
 *
 * A program started from PowerShell 7 (pwsh) inherits pwsh's PSModulePath, which lists PowerShell 7's
 * own modules first. Windows PowerShell then finds those, cannot load them, and fails with "The 'Get-Acl'
 * command was found in the module 'Microsoft.PowerShell.Security', but the module could not be loaded".
 * So every powershell.exe Soldeck starts gets only Windows PowerShell's own modules folder.
 */
import { win32 } from 'node:path';
import { windowsSystemRoot } from './windows-system-root.mjs';

/** The Windows folder, by the one rule every program Soldeck starts from it uses (windows-system-root.mjs). */
export { windowsSystemRoot };

/** powershell.exe by its full path, so another program called powershell earlier on PATH is never run. */
export function windowsPowerShellProgram(systemRoot: string = windowsSystemRoot()): string {
  return win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * The environment for powershell.exe: `env` with PSModulePath set to Windows PowerShell's own modules
 * folder (whatever spelling of the name it had is replaced; Windows names are not case-sensitive).
 */
export function windowsPowerShellEnvironment(
  env: Record<string, string | undefined> = process.env,
  systemRoot: string = windowsSystemRoot(env),
): NodeJS.ProcessEnv {
  const clean: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.toLowerCase() !== 'psmodulepath') clean[name] = value;
  }
  clean.PSModulePath = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  return clean as NodeJS.ProcessEnv;
}
