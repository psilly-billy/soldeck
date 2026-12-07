'use client';

import { useId } from 'react';
import { useSensitivePreferences } from '@/components/sensitive';
import { Panel } from '@/components/workspace/primitives';

function SettingSwitch({
  checked,
  onChange,
  title,
  description,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  title: string;
  description: string;
}) {
  const labelId = useId();
  const descriptionId = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="grid min-w-0 gap-1">
        <span id={labelId} className="text-sm font-medium text-foreground">{title}</span>
        <span id={descriptionId} className="text-xs leading-relaxed text-muted-foreground">{description}</span>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={descriptionId}
        onClick={() => onChange(!checked)}
        className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
          checked ? 'border-primary bg-primary' : 'border-border bg-muted'
        }`}
      >
        <span
          aria-hidden="true"
          className={`pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform ${
            checked ? 'translate-x-4' : 'translate-x-0.5'
          }`}
        />
      </button>
    </div>
  );
}

/** Browser-local screen-privacy switches for `/settings`. */
export function PrivacySettings() {
  const { hideSensitive, hideProjectIds, setHideSensitive, setHideProjectIds } = useSensitivePreferences();
  return (
    <Panel className="grid gap-4 p-4 sm:p-5">
      <div className="grid gap-4">
        <SettingSwitch
          checked={hideSensitive}
          onChange={setHideSensitive}
          title="Hide sensitive details"
          description="Blurs email addresses, account and organisation IDs, local file paths, database addresses and GitHub account names. Click any blurred value to show it."
        />
        <div className="border-t border-border pt-4">
          <SettingSwitch
            checked={hideProjectIds}
            onChange={setHideProjectIds}
            title="Also hide project IDs"
            description="Blurs GCP project IDs across Soldeck and removes them from page titles in the browser tab."
          />
        </div>
      </div>
      <p className="border-t border-border pt-3 text-xs leading-relaxed text-muted-foreground">
        This is for screenshots and people looking at your screen, not a security feature. Values are still loaded
        by the page, and anyone using this browser can show them. Saved in this browser only.
      </p>
    </Panel>
  );
}
