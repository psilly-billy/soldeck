'use client';

/**
 * The primary "Deploy" action of the workspace. It opens the one Deploy flow, where the
 * user picks the source (GitHub repository, container image, or template).
 */
import { useId } from 'react';
import Link from 'next/link';
import { Rocket } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { deployHref } from '@/lib/workspace-urls';
import { useProjectAccess } from '@/components/project-access';
import { deployBlockedReason } from './deploy-gates';
import { useWorkspace } from './workspace-context';

export { DEPLOY_PERMISSION, deployBlockedReason } from './deploy-gates';

export function DeployButton({ disconnected = false, size = 'default', label = 'Deploy' }: {
  disconnected?: boolean;
  size?: 'default' | 'sm';
  label?: string;
}) {
  const { target, environment } = useWorkspace();
  const { gate } = useProjectAccess();
  const reasonId = useId();
  const reason = deployBlockedReason({ disconnected, gate });

  if (reason !== null) {
    // A real disabled button, not a Link: it cannot be followed. The wrapper carries the
    // hover text because disabled buttons get no pointer events.
    return (
      <span title={reason} className="inline-flex cursor-not-allowed">
        <Button type="button" size={size} disabled aria-describedby={reasonId}>
          <Rocket aria-hidden="true" /> {label}
        </Button>
        <span id={reasonId} className="sr-only">{reason}</span>
      </span>
    );
  }

  return (
    <Link href={deployHref(target.id, environment.id)} className={buttonVariants({ size })}>
      <Rocket aria-hidden="true" /> {label}
    </Link>
  );
}
