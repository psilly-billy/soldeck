'use client';

/**
 * "Variable name" fields of a Secret's bindings: one per bound Service or Job, showing the default
 * (named after the Secret) as its placeholder. Left empty, the workload gets the default, so a
 * binding nobody renames keeps the variable it always had. Saving a new name is an ordinary change:
 * the preview shows the variable before and after, and an environment that reviews its changes holds it.
 */
import { Input } from '@/components/ui/input';
import { secretEnvVarName } from '@soldeck/core';
import { Field } from '@/components/workspace/primitives';
import { MONO_INPUT } from '@/components/workspace/resource-form-controls';

export function SecretVariableFields({ secretName, boundWorkloads, variables, onChange, disabled }: {
  secretName: string;
  boundWorkloads: readonly string[];
  variables: Readonly<Record<string, string>>;
  onChange: (variables: Record<string, string>) => void;
  disabled: boolean;
}) {
  if (!boundWorkloads.length) return null;
  const fallback = secretName ? secretEnvVarName(secretName) : 'NAME';
  return (
    <div className="grid gap-3 sm:col-span-2" data-testid="secret-variable-fields">
      {[...boundWorkloads].sort().map(workload => (
        <Field
          key={workload}
          label={`Variable name on ${workload}`}
          optional
          hint={<>The name {workload} reads this Secret under. Leave empty for the default, <span className="font-mono">{fallback}</span>.</>}
        >
          <Input
            value={variables[workload] ?? ''}
            onChange={event => onChange({ ...variables, [workload]: event.target.value })}
            placeholder={fallback}
            disabled={disabled}
            maxLength={255}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className={MONO_INPUT}
          />
        </Field>
      ))}
    </div>
  );
}
