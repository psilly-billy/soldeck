import type { Metadata } from 'next';
import { HealthStatus } from '@/components/health-status';
import { BackupStatus } from '@/components/backup-status';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'System health',
};

export default function StatusPage() {
  return (
    <main id="main-content" className="page-content">
      <HealthStatus />
      <BackupStatus />
    </main>
  );
}
