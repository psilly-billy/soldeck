/** Saved OpenTofu plans for tests: a zip archive holding the lock file the plan was made with. */
import { deflateRawSync } from 'node:zlib';

/**
 * A zip archive as OpenTofu writes a plan file: one entry per file, deflated (method 8) or stored
 * (method 0). Only what `lockFileOfPlan` reads is filled in (no CRC).
 */
export function zipOf(entries: Record<string, string>, method: 0 | 8 = 8): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = method === 8 ? deflateRawSync(Buffer.from(text)) : Buffer.from(text);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(Buffer.byteLength(text), 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(Buffer.byteLength(text), 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** A lock file as a plain `tofu init` of another OpenTofu version could have written it: one `h1:` only. */
export const planTimeLock = `provider "registry.opentofu.org/hashicorp/google" {
  version     = "7.21.0"
  constraints = "7.21.0"
  hashes = [
    "h1:WO7dj5jnooQVoMthdFb//syXt3ld2QA9T0hInjT3D64=",
  ]
}
`;
export const planWithLock = (lock = planTimeLock, method: 0 | 8 = 8) =>
  zipOf({ tfplan: 'plan', 'tfconfig/m-/main.tf': 'terraform {}', '.terraform.lock.hcl': lock, tfschemas: 'schemas' }, method);
