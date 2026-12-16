/**
 * "Database setup" of a Blueprint launch: what the launch does once the database exists (the logical
 * database and user, the secrets it fills and the variable the main service reads each one as, the
 * plain variables), and what it costs. Names only: the server never sends a value it generates.
 */
import type { BlueprintSetupPreview } from '@soldeck/core';

export function BlueprintSetupNote({ setup }: { setup: BlueprintSetupPreview }) {
  return (
    <section className="grid gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs" data-testid="blueprint-setup">
      <h3 className="font-semibold text-foreground">Database setup</h3>
      <p className="text-muted-foreground">{setup.notes[0]}</p>
      <div className="grid gap-1">
        <span className="font-medium text-foreground">Secrets it fills ({setup.service} reads each as)</span>
        <ul className="grid gap-1">
          {setup.secrets.map(secret => (
            <li key={secret.name} className="grid gap-0.5">
              <span><span className="font-mono text-foreground">{secret.name}</span> → <span className="font-mono">{secret.variable}</span></span>
              <span className="text-[11px] text-muted-foreground">{secret.value}</span>
            </li>
          ))}
        </ul>
      </div>
      {setup.variables.length > 0 && (
        <div className="grid gap-1">
          <span className="font-medium text-foreground">Plain variables on {setup.service}</span>
          <ul className="grid gap-0.5">
            {setup.variables.map(variable => (
              <li key={variable.name}><span className="font-mono text-foreground">{variable.name}</span> = {variable.value}</li>
            ))}
          </ul>
        </div>
      )}
      <ul className="grid list-disc gap-1 pl-4 text-muted-foreground">
        {setup.notes.slice(1).map(note => <li key={note}>{note}</li>)}
      </ul>
    </section>
  );
}
