// Where Windows is, by one rule for every program Soldeck starts from it by full path (taskkill,
// PowerShell, icacls, whoami, the browser opener). Plain JavaScript with no imports beyond Node, so
// the parent guard (scripts/soldeck/parent-guard.mjs), which runs before anything else is loaded,
// uses the same rule as the TypeScript code.
import { win32 } from 'node:path';

/**
 * The Windows folder: `SystemRoot` (in any spelling: a copied environment is case-sensitive), else
 * `windir`, else `C:\Windows`. Empty values count as missing.
 */
export function windowsSystemRoot(env = process.env) {
  const lookup = name => {
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() === name && typeof value === 'string' && value.trim()) return value.trim();
    }
    return undefined;
  };
  return lookup('systemroot') ?? lookup('windir') ?? 'C:\\Windows';
}

/** `<Windows>\System32\<name>.exe`, so a program of the same name earlier on PATH is never the one that runs. */
export function windowsSystem32Program(name, env = process.env) {
  return win32.join(windowsSystemRoot(env), 'System32', `${name}.exe`);
}
