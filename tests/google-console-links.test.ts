import { describe, expect, it } from 'vitest';
import { isAccountPage, isGoogleConsoleUrl, withGoogleAccount } from '../packages/core/src/google-console-links';
import { API_OFF_NOTES, APIS_UNREADABLE_NOTE, neededApisOff } from '../packages/core/src/verification-notes';
import {
  GOOGLE_CLOUD_BILLING_CREATE_URL, GOOGLE_CLOUD_FREE_TRIAL_URL, GOOGLE_CLOUD_TERMS_URL,
} from '../packages/core/src/project-creation';
import { neededApisLine } from '../apps/web/src/lib/first-time-setup';

const EMAIL = 'new.user+cloud@example.com';
const ENCODED = 'new.user%2Bcloud%40example.com';

describe('withGoogleAccount: console links open as the signed-in account', () => {
  it.each([
    ['terms', GOOGLE_CLOUD_TERMS_URL, `${GOOGLE_CLOUD_TERMS_URL}?authuser=${ENCODED}`],
    ['free trial', GOOGLE_CLOUD_FREE_TRIAL_URL, `${GOOGLE_CLOUD_FREE_TRIAL_URL}?authuser=${ENCODED}`],
    ['billing create', GOOGLE_CLOUD_BILLING_CREATE_URL, `${GOOGLE_CLOUD_BILLING_CREATE_URL}?authuser=${ENCODED}`],
    ['linked billing', 'https://console.cloud.google.com/billing/linkedaccount?project=acme-prod',
      `https://console.cloud.google.com/billing/linkedaccount?project=acme-prod&authuser=${ENCODED}`],
    ['a resource', 'https://console.cloud.google.com/run/detail/europe-west1/web/metrics?project=acme-prod',
      `https://console.cloud.google.com/run/detail/europe-west1/web/metrics?project=acme-prod&authuser=${ENCODED}`],
    ['the logs query (matrix path, encoded query kept as it is)',
      'https://console.cloud.google.com/logs/query;query=resource.type%3D%22cloudsql_database%22?project=acme-prod',
      `https://console.cloud.google.com/logs/query;query=resource.type%3D%22cloudsql_database%22?project=acme-prod&authuser=${ENCODED}`],
    ['a fragment', 'https://console.cloud.google.com/storage/browser/b?project=p#tab', `https://console.cloud.google.com/storage/browser/b?project=p&authuser=${ENCODED}#tab`],
    ['an authuser already there', 'https://console.cloud.google.com/home?authuser=0&project=p', `https://console.cloud.google.com/home?project=p&authuser=${ENCODED}`],
  ])('%s', (_kind, href, expected) => {
    expect(withGoogleAccount(href, EMAIL)).toBe(expected);
    expect(new URL(expected).searchParams.get('authuser')).toBe(EMAIL);
  });

  it.each([
    'https://github.com/acme/web',
    'https://cloud.google.com/run/docs',
    'http://console.cloud.google.com/billing/create',
    'https://console.cloud.google.com.example.com/billing/create',
    'https://user@console.cloud.google.com/billing/create',
    'https://console.cloud.google.com:8443/billing/create',
    '/projects/abc',
    'not a url',
  ])('leaves any other link as it is: %s', href => {
    expect(withGoogleAccount(href, EMAIL)).toBe(href);
  });

  it.each([null, undefined, '', 'local operator', 'a b@c'])('adds nothing without a known email (%s)', email => {
    expect(withGoogleAccount(GOOGLE_CLOUD_TERMS_URL, email)).toBe(GOOGLE_CLOUD_TERMS_URL);
  });

  it('knows Google console hosts and the pages where the account matters most', () => {
    expect(isGoogleConsoleUrl('https://console.developers.google.com/terms/cloud')).toBe(true);
    expect(isGoogleConsoleUrl('https://evil.example/terms/cloud')).toBe(false);
    expect([GOOGLE_CLOUD_TERMS_URL, GOOGLE_CLOUD_FREE_TRIAL_URL, GOOGLE_CLOUD_BILLING_CREATE_URL,
      'https://console.developers.google.com/terms/generative-language-api'].every(isAccountPage)).toBe(true);
    expect(isAccountPage('https://console.cloud.google.com/run?project=p')).toBe(false);
    expect(isAccountPage('https://console.cloud.google.com/billingfoo')).toBe(false);
  });
});

describe('neededApisOff: what the connection check says about the APIs Soldeck needs', () => {
  it('lists the APIs it reported off, and nothing when none is', () => {
    expect(neededApisOff(['Your Google account has full control in p.', API_OFF_NOTES['run.googleapis.com'], API_OFF_NOTES['sqladmin.googleapis.com']]))
      .toEqual({ off: ['run.googleapis.com', 'sqladmin.googleapis.com'], unknown: false, unreadable: false });
    expect(neededApisOff(['Your Google account has full control in p.'])).toBeNull();
  });

  it('Service Usage off is reported (its own note, or a stored note with Google\'s SERVICE_DISABLED words); a list the account may not read is not', () => {
    const stored = `${APIS_UNREADABLE_NOTE} The Service Usage API has not been used in project p before or it is disabled.`;
    const serviceUsageOff = { off: ['serviceusage.googleapis.com'], unknown: true, unreadable: false };
    expect(neededApisOff([stored])).toEqual(serviceUsageOff);
    expect(neededApisOff([API_OFF_NOTES['serviceusage.googleapis.com']])).toEqual(serviceUsageOff);
    expect(neededApisOff([`${APIS_UNREADABLE_NOTE} Reason: SERVICE_DISABLED.`])).toEqual(serviceUsageOff);
    expect(neededApisOff(["Soldeck could not see which Google Cloud APIs are on in this project (your Google account doesn't have serviceusage.services.list)."]))
      .toBeNull();
  });

  it('a list Google did not give (429, 5xx, no network) is "could not read", not an offer to turn Service Usage on', () => {
    expect(neededApisOff([`${APIS_UNREADABLE_NOTE} Google did not answer in time. Try again in a minute.`]))
      .toEqual({ off: [], unknown: false, unreadable: true });
    expect(neededApisOff([APIS_UNREADABLE_NOTE])).toEqual({ off: [], unknown: false, unreadable: true });
  });

  it('names what the button turns on, Service Usage first when the list cannot be read', () => {
    expect(neededApisLine({ off: ['sqladmin.googleapis.com', 'run.googleapis.com'], unknown: false }))
      .toBe('This turns on Cloud Run and Cloud SQL in this project, one at a time.');
    expect(neededApisLine({ off: [], unknown: true })).toBe(
      'This turns on Service Usage first, so Soldeck can see which APIs are on, then whichever of Cloud Resource Manager, Cloud Storage, Cloud Run, Cloud SQL and Secret Manager are off.');
  });
});

it('a check stored by the previous version, with Soldeck\'s own "Service Usage is turned off" sentence, still offers Service Usage first', () => {
  const notes = [
    'Your Google account has full control in soldeck-project-836733.',
    'Soldeck could not see which Google Cloud APIs are on in this project. The Service Usage API (serviceusage.googleapis.com) is turned off in soldeck-project-836733. Turn it on in APIs, then try again.',
  ];
  expect(neededApisOff(notes)).toMatchObject({ unknown: true, unreadable: false });
});
