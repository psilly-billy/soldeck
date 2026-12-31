'use client';

/**
 * The service form's "Firewall rules" section: ordered allow/block rules by IP address/range or
 * country, an "Everything else" default, and an optional per-address requests-per-minute limit.
 *
 * Enforced by Google Cloud Armor on the environment's load balancer. Only enabled when the service
 * has at least one domain and the signed-in Google account holds `compute.securityPolicies.create`
 * (though a stored firewall can always be removed).
 */
import { useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Shield, Trash2, X } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import { Field, InlineAlert } from '@/components/workspace/primitives';
import type { FirewallAction } from '../../../../../packages/core/src/service-firewall';
import {
  EMPTY_FIREWALL_VALUES,
  FIREWALL_LIMITS,
  FIREWALL_RUN_APP_NOTE,
  createEmptyFirewallRule,
  firewallCountryName,
  firewallOtherwiseProblem,
  firewallRateLimitProblem,
  firewallRuleInlineProblem,
  hasFirewallSettings,
  moveFirewallRule,
  searchFirewallCountries,
  type FirewallFormValues,
  type FirewallRuleRow,
} from './firewall-rules-model';

function CountryPicker({
  ruleIndex,
  selected,
  disabled,
  onChange,
}: {
  ruleIndex: number;
  selected: readonly string[];
  disabled: boolean;
  onChange: (next: string[]) => void;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const atLimit = selected.length >= FIREWALL_LIMITS.maxCountriesPerRule;
  const matches = !disabled && !atLimit && (open || query.trim() !== '')
    ? searchFirewallCountries(query, selected).slice(0, 50)
    : [];

  function addCountry(code: string) {
    if (selected.includes(code) || selected.length >= FIREWALL_LIMITS.maxCountriesPerRule) return;
    onChange([...selected, code]);
    setQuery('');
    setOpen(false);
  }

  function removeCountry(code: string) {
    onChange(selected.filter(item => item !== code));
  }

  return (
    <div className="grid gap-2">
      {selected.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label={`Selected countries for rule ${ruleIndex + 1}`}>
          {selected.map(code => {
            const name = firewallCountryName(code);
            return (
              <li
                key={code}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-0.5 text-xs font-medium text-foreground"
                data-testid={`firewall-rule-${ruleIndex}-country-${code}`}
              >
                <span>{name}</span>
                {!disabled && (
                  <button
                    type="button"
                    aria-label={`Remove ${name}`}
                    className="rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    onClick={() => removeCountry(code)}
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className="relative">
        <Input
          value={query}
          disabled={disabled || atLimit}
          aria-label={`Search countries for rule ${ruleIndex + 1}`}
          placeholder={atLimit ? `Maximum of ${FIREWALL_LIMITS.maxCountriesPerRule} countries selected` : 'Search countries by name…'}
          autoComplete="off"
          data-testid={`firewall-rule-${ruleIndex}-country-search`}
          onFocus={() => setOpen(true)}
          onBlur={() => {
            // Defer close so clicking a country option completes before the list unmounts.
            setTimeout(() => setOpen(false), 120);
          }}
          onChange={event => {
            setQuery(event.target.value);
            setOpen(true);
          }}
        />
        {open && !disabled && !atLimit && (
          <div
            role="listbox"
            aria-label={`Matching countries for rule ${ruleIndex + 1}`}
            className="mt-1 max-h-40 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-sm"
            data-testid={`firewall-rule-${ruleIndex}-country-options`}
          >
            {matches.length === 0 ? (
              <p className="px-2 py-1.5 text-xs text-muted-foreground">No matching countries.</p>
            ) : (
              matches.map(country => (
                <button
                  key={country.code}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="flex w-full items-center rounded-md px-2 py-1.5 text-left text-xs text-popover-foreground hover:bg-muted"
                  onMouseDown={event => {
                    // Prevent blur from closing the list before selection fires.
                    event.preventDefault();
                    addCountry(country.code);
                  }}
                  onClick={() => addCountry(country.code)}
                >
                  {country.name}
                </button>
              ))
            )}
          </div>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        Choose up to {FIREWALL_LIMITS.maxCountriesPerRule} countries ({selected.length} of {FIREWALL_LIMITS.maxCountriesPerRule} selected).
      </p>
    </div>
  );
}

export function FirewallRulesSection({
  values,
  hasDomains,
  domainsOnly,
  internal,
  hadFirewall,
  clearedNotice,
  deniedReason,
  cdnConflictReason = null,
  disabled,
  onChange,
}: {
  values: FirewallFormValues;
  /** True when the form currently has at least one domain entered. */
  hasDomains: boolean;
  /** True when "Only answer on these domains" is turned on. */
  domainsOnly: boolean;
  /** An Internal service cannot have domains or firewall rules. */
  internal: boolean;
  /** True when the service already has stored firewall rules, which can always be removed. */
  hadFirewall: boolean;
  /** True when clearing the last domain automatically cleared the firewall rules. */
  clearedNotice: boolean;
  /** Why the account may not create or change firewall rules (`firewallGate`), or null. */
  deniedReason: string | null;
  /** Why firewall rules cannot be combined with caching right now, or null. */
  cdnConflictReason?: string | null;
  disabled?: boolean;
  onChange: (next: FirewallFormValues) => void;
}) {
  const nextRuleId = useRef(values.rules.length);

  if (internal) return null;

  const hasSettings = hasFirewallSettings(values);
  const permissionBlocked = deniedReason !== null;
  const cdnBlocked = cdnConflictReason !== null;
  const controlsDisabled = Boolean(disabled) || !hasDomains || permissionBlocked || cdnBlocked;
  const otherwiseProblem = hasDomains ? firewallOtherwiseProblem(values) : null;
  const rateLimitProblem = hasDomains ? firewallRateLimitProblem(values.rateLimit) : null;

  function updateRule(index: number, patch: Partial<FirewallRuleRow>) {
    onChange({
      ...values,
      rules: values.rules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)),
    });
  }

  function addRule() {
    if (values.rules.length >= FIREWALL_LIMITS.maxRules) return;
    const id = `rule-new-${++nextRuleId.current}`;
    onChange({
      ...values,
      rules: [...values.rules, createEmptyFirewallRule(id)],
    });
  }

  function removeRule(index: number) {
    onChange({
      ...values,
      rules: values.rules.filter((_, i) => i !== index),
    });
  }

  function moveRule(index: number, delta: -1 | 1) {
    onChange({
      ...values,
      rules: moveFirewallRule(values.rules, index, index + delta),
    });
  }

  return (
    <section
      aria-label="Firewall rules"
      data-testid="firewall-rules-section"
      className="grid gap-3.5 rounded-xl border border-border/80 bg-muted/15 p-3.5 sm:col-span-2"
    >
      <div className="grid gap-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
            <Shield className="size-3.5 text-muted-foreground" aria-hidden="true" />
            Firewall rules
            <span className="font-normal text-muted-foreground">(optional)</span>
          </h3>
          {(permissionBlocked || cdnBlocked) && (hadFirewall || cdnBlocked) && hasSettings && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              data-testid="firewall-remove-all"
              onClick={() => onChange(EMPTY_FIREWALL_VALUES)}
            >
              Remove firewall rules
            </Button>
          )}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Allow or block requests to your domains by IP address, address range or country, and optionally limit requests per
          address. Enforced by Google Cloud Armor on the load balancer.
        </p>
      </div>

      {clearedNotice && (
        <p className="text-xs leading-relaxed text-muted-foreground" role="status" data-testid="firewall-cleared-notice">
          Firewall rules were cleared when the last domain was removed. Save changes to remove them in Google Cloud.
        </p>
      )}

      {!hasDomains && (
        <p className="text-xs leading-relaxed text-muted-foreground" data-testid="firewall-no-domains">
          Add at least one domain above to set firewall rules.
        </p>
      )}

      {permissionBlocked && (
        <p className="text-xs leading-relaxed text-muted-foreground" data-testid="firewall-denied">
          {deniedReason}
          {hadFirewall && hasSettings ? ' You can still remove the existing firewall rules.' : ''}
        </p>
      )}

      {cdnBlocked && (
        <p className="text-xs leading-relaxed text-muted-foreground" data-testid="firewall-cdn-conflict">
          {cdnConflictReason}
        </p>
      )}

      {permissionBlocked && hadFirewall && !hasSettings && (
        <p className="text-xs leading-relaxed text-muted-foreground" role="status" data-testid="firewall-removed-notice">
          Firewall rules will be removed when you save changes.
        </p>
      )}

      {hasDomains && hasSettings && !domainsOnly && (
        <InlineAlert tone="warning" title="Your run.app address skips these rules">
          <span data-testid="firewall-run-app-warning">{FIREWALL_RUN_APP_NOTE}</span>
        </InlineAlert>
      )}

      <div className={cn('grid gap-3', controlsDisabled && 'opacity-65')}>
        {values.rules.length > 0 && (
          <div className="grid gap-2.5">
            <p className="text-xs leading-relaxed text-muted-foreground">
              Rules are tried in order from top to bottom. The first rule that matches decides; blocked requests get a 403 answer.
            </p>
            <ol className="grid gap-2.5">
              {values.rules.map((rule, index) => {
                const inlineProblem = hasDomains ? firewallRuleInlineProblem(rule) : null;
                return (
                  <li
                    key={rule.id}
                    data-testid={`firewall-rule-${index}`}
                    className="grid gap-2.5 rounded-lg border border-border bg-card p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-medium text-muted-foreground">Rule {index + 1}</span>
                        <NativeSelect
                          aria-label={`Rule ${index + 1} action`}
                          value={rule.action}
                          disabled={controlsDisabled}
                          data-testid={`firewall-rule-${index}-action`}
                          onChange={event => updateRule(index, { action: event.target.value as FirewallAction })}
                        >
                          <NativeSelectOption value="allow">Allow</NativeSelectOption>
                          <NativeSelectOption value="block">Block</NativeSelectOption>
                        </NativeSelect>
                        <NativeSelect
                          aria-label={`Rule ${index + 1} kind`}
                          value={rule.match}
                          disabled={controlsDisabled}
                          data-testid={`firewall-rule-${index}-match`}
                          onChange={event => {
                            const nextMatch = event.target.value === 'country' ? 'country' : 'ip';
                            updateRule(index, { match: nextMatch });
                          }}
                        >
                          <NativeSelectOption value="ip">Addresses</NativeSelectOption>
                          <NativeSelectOption value="country">Countries</NativeSelectOption>
                        </NativeSelect>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Move rule ${index + 1} up`}
                          disabled={controlsDisabled || index === 0}
                          onClick={() => moveRule(index, -1)}
                        >
                          <ArrowUp className="size-3.5" aria-hidden="true" />
                        </Button>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Move rule ${index + 1} down`}
                          disabled={controlsDisabled || index === values.rules.length - 1}
                          onClick={() => moveRule(index, 1)}
                        >
                          <ArrowDown className="size-3.5" aria-hidden="true" />
                        </Button>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Remove rule ${index + 1}`}
                          disabled={controlsDisabled}
                          onClick={() => removeRule(index)}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>

                    {rule.match === 'ip' ? (
                      <div className="grid gap-1.5">
                        <Textarea
                          rows={2}
                          value={rule.rangesText}
                          spellCheck={false}
                          autoCapitalize="none"
                          autoCorrect="off"
                          disabled={controlsDisabled}
                          aria-label={`Rule ${index + 1} addresses and ranges`}
                          aria-invalid={inlineProblem !== null || undefined}
                          placeholder={'203.0.113.7\n198.51.100.0/24'}
                          className="font-mono text-[13px]"
                          data-testid={`firewall-rule-${index}-ranges`}
                          onChange={event => updateRule(index, { rangesText: event.target.value })}
                        />
                        <p className="text-xs text-muted-foreground">
                          Comma or line separated, up to {FIREWALL_LIMITS.maxRangesPerRule}. Enter an address like{' '}
                          <span className="font-mono">203.0.113.7</span> or a range like{' '}
                          <span className="font-mono">198.51.100.0/24</span> (IPv4 or IPv6).
                        </p>
                      </div>
                    ) : (
                      <CountryPicker
                        ruleIndex={index}
                        selected={rule.countries}
                        disabled={controlsDisabled}
                        onChange={countries => updateRule(index, { countries })}
                      />
                    )}

                    {inlineProblem && (
                      <p className="text-xs text-destructive" data-testid={`firewall-rule-${index}-error`}>
                        {inlineProblem}
                      </p>
                    )}
                  </li>
                );
              })}
            </ol>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={controlsDisabled || values.rules.length >= FIREWALL_LIMITS.maxRules}
            data-testid="firewall-add-rule"
            onClick={addRule}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Add rule
          </Button>
          {values.rules.length >= FIREWALL_LIMITS.maxRules && (
            <span className="text-xs text-muted-foreground">
              Maximum of {FIREWALL_LIMITS.maxRules} rules reached.
            </span>
          )}
        </div>

        <div className="grid items-start gap-3 sm:grid-cols-2">
          <Field
            label="Everything else"
            hint={otherwiseProblem
              ? <span className="text-destructive" data-testid="firewall-otherwise-error">{otherwiseProblem}</span>
              : 'What happens to a request no rule above matches. Blocked requests get a 403 answer.'}
          >
            <NativeSelect
              aria-label="Everything else"
              value={values.otherwise}
              disabled={controlsDisabled}
              aria-invalid={otherwiseProblem !== null || undefined}
              data-testid="firewall-otherwise"
              onChange={event => onChange({ ...values, otherwise: event.target.value as FirewallAction })}
            >
              <NativeSelectOption value="allow">Allow</NativeSelectOption>
              <NativeSelectOption value="block">Block</NativeSelectOption>
            </NativeSelect>
          </Field>

          <Field
            label="Limit requests per address"
            optional
            hint={rateLimitProblem
              ? <span className="text-destructive" data-testid="firewall-rate-limit-error">{rateLimitProblem}</span>
              : `Requests a minute one client address may make (${FIREWALL_LIMITS.minRateLimit} to ${FIREWALL_LIMITS.maxRateLimit.toLocaleString('en-US')}). Extra requests get a 429 answer until the minute ends.`}
          >
            <Input
              type="number"
              inputMode="numeric"
              min={FIREWALL_LIMITS.minRateLimit}
              max={FIREWALL_LIMITS.maxRateLimit}
              step={1}
              placeholder="No limit"
              value={values.rateLimit}
              disabled={controlsDisabled}
              aria-invalid={rateLimitProblem !== null || undefined}
              className="font-mono text-[13px]"
              data-testid="firewall-rate-limit"
              onChange={event => onChange({ ...values, rateLimit: event.target.value })}
            />
          </Field>
        </div>
      </div>
    </section>
  );
}
