'use client';

import { type InstanceDetails, Section, CopyValue } from './database-panel-parts';

/** The Connect tab: how to reach the instance. The instance facts live on the Overview. */
export function Connect({ details }: { details: InstanceDetails }) {
  return (
    <Section title="Connection details">
      {details.cloudSqlProxyCommand && <CopyValue label="Cloud SQL Auth Proxy command" value={details.cloudSqlProxyCommand} sensitive="Cloud SQL Auth Proxy command" />}
      {details.connectionName && <CopyValue label="Instance connection name" value={details.connectionName} sensitive="connection name" />}
      {details.connectionUrlTemplate && <CopyValue label="Cloud SQL Auth Proxy URL template" value={details.connectionUrlTemplate} sensitive="connection URL" />}
      {details.directPrivateConnectionUrlTemplate ? (
        <CopyValue label="Direct Private-VPC URL template" value={details.directPrivateConnectionUrlTemplate} sensitive="connection URL" />
      ) : (
        <p className="text-xs leading-relaxed text-muted-foreground">
          Direct Private-VPC URL template is unavailable because no private IP address is currently assigned to this instance.
        </p>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        <code className="font-mono">cloud-sql-proxy --private-ip</code> uses Application Default Credentials and requires network reachability to the instance&apos;s private VPC, such as a connected VPC workload, VPN, or Interconnect.
      </p>
      <p className="text-xs leading-relaxed text-muted-foreground">
        The Direct Private-VPC URL template also requires private-network reachability (for example, from a Cloud Run service or job bound to this database&apos;s VPC).
      </p>
    </Section>
  );
}
