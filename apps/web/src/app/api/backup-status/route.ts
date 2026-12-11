import { apiRoute } from '../../../api-route';
import { soldeckFolder } from '../../../migration-backup';
import { readBackupStatus } from '../../../../../../scripts/soldeck/backup-files';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The Status page's backup line: the newest backup of the database Soldeck uses (file, kind, age) and what to
 * warn about (scripts/soldeck/backup-policy.ts). Read from the backups folder only; nothing is changed.
 */
export const GET = apiRoute(() => Response.json(readBackupStatus({ rootDir: soldeckFolder(), env: process.env })));
