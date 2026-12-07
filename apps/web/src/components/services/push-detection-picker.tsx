import { useId } from 'react';
import type { DeploymentSourceConfig } from '@soldeck/core';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';

type PushDetection = NonNullable<DeploymentSourceConfig['pushDetection']>;

export function initialPushDetection(config?: DeploymentSourceConfig): PushDetection {
  if (config?.pushDetection) return config.pushDetection;
  const alreadyDetecting = config?.githubInstallationId && (config.automaticDeploy !== false || config.webhookMode === 'candidate');
  return alreadyDetecting ? 'webhook' : 'poll';
}

export function PushDetectionPicker({ value, onChange }: {
  value: PushDetection;
  onChange(value: PushDetection): void;
}) {
  const id = useId();
  return (
    <div className="grid gap-1">
      <label htmlFor={id} className="font-medium">Deployment detection</label>
      <NativeSelect id={id} value={value} aria-describedby={`${id}-description`}
        onChange={event => onChange(event.target.value === 'webhook' ? 'webhook' : 'poll')}>
        <NativeSelectOption value="poll">Poll branch every 5 minutes</NativeSelectOption>
        <NativeSelectOption value="webhook">GitHub App webhook</NativeSelectOption>
      </NativeSelect>
      <p id={`${id}-description`} className="text-xs text-muted-foreground">
        {value === 'poll'
          ? 'A running Soldeck worker checks GitHub every 5 minutes and deploys the latest branch tip when it changes.'
          : 'GitHub sends signed pushes to your configured webhook receiver. The receiver needs a public HTTPS address.'}
      </p>
    </div>
  );
}
