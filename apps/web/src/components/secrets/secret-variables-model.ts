/** What the Secret binding form checks and sends for the chosen variable names (secret-variable-fields.tsx). */
import {
  secretEnvVarName, secretVariableName, workloadEnvClash, workloadEnvVarNameProblem, type SecretEnvWorkload,
} from '@soldeck/core';

/** The chosen names to send: bound workloads only, empty fields (the default) left out. */
export function secretVariablesForRequest(boundWorkloads: readonly string[], variables: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(boundWorkloads.flatMap(workload => {
    const name = (variables[workload] ?? '').trim();
    return name ? [[workload, name] as const] : [];
  }));
}

/**
 * The first problem with the chosen names, or null: the server's own name rule, and a name the
 * workload already has (a plain variable or another bound Secret). `workloads` and `secrets` are
 * what the page knows of the environment; the server checks again. `previous`: the stored Secret
 * when it is edited. As on the server, only bindings that are new or whose variable name changes
 * are checked for a clash, so a clash stored before the check existed does not block the form.
 */
export function secretVariablesProblem(
  secretName: string,
  boundWorkloads: readonly string[],
  variables: Readonly<Record<string, string>>,
  workloads: readonly SecretEnvWorkload[],
  secrets: readonly { name: string; boundWorkloads?: unknown; variables?: unknown }[],
  previous?: { boundWorkloads?: unknown; variables?: unknown },
): string | null {
  const chosen = secretVariablesForRequest(boundWorkloads, variables);
  for (const workload of boundWorkloads) {
    const name = chosen[workload];
    if (name !== undefined && name !== secretEnvVarName(secretName)) {
      const problem = workloadEnvVarNameProblem(name);
      if (problem) return problem;
    }
  }
  const self = { name: secretName, boundWorkloads: [...boundWorkloads], variables: chosen };
  const others = secrets.filter(secret => secret.name !== secretName);
  const previouslyBound = Array.isArray(previous?.boundWorkloads) ? previous.boundWorkloads as unknown[] : [];
  const unchanged = (workload: string) => previouslyBound.includes(workload)
    && secretVariableName(self, workload) === secretVariableName({ name: secretName, variables: previous?.variables }, workload);
  for (const workload of workloads) {
    if (!boundWorkloads.includes(workload.name) || unchanged(workload.name)) continue;
    const clash = workloadEnvClash(workload, [...others, self], 'secret');
    if (clash) return clash;
  }
  return null;
}

/** The variable each bound workload sees the Secret under, in workload order. */
export function secretVariablesByWorkload(secret: { name: string; boundWorkloads?: unknown; variables?: unknown }):
  { workload: string; variable: string }[] {
  const bound = Array.isArray(secret.boundWorkloads) ? secret.boundWorkloads.filter((item): item is string => typeof item === 'string') : [];
  return [...new Set(bound)].sort().map(workload => ({ workload, variable: secretVariableName(secret, workload) }));
}

/**
 * The variable name to show for the Secret as a whole: the one every bound workload sees, the default
 * when it is bound to none, or null when the workloads see it under different names.
 */
export function sharedSecretVariable(secret: { name: string; boundWorkloads?: unknown; variables?: unknown }): string | null {
  const names = new Set(secretVariablesByWorkload(secret).map(entry => entry.variable));
  if (names.size === 0) return secretEnvVarName(secret.name);
  return names.size === 1 ? [...names][0]! : null;
}
