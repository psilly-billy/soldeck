import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Script from 'next/script';
import type { ReactNode } from 'react';
import { DM_Sans, Geist_Mono } from 'next/font/google';
import { AppShell } from '@/components/app-shell';
import { OverrideDialogHost } from '@/components/override-dialog';
import { ChangeWaitHost } from '@/components/change-wait';
import { SensitiveProvider } from '@/components/sensitive';
import { readServerSensitivePreferences } from '@/lib/sensitive-server';
import { NONCE_HEADER } from '@/security-headers';
import './globals.css';

const sans = DM_Sans({ subsets: ['latin'], variable: '--font-dm-sans' });
const mono = Geist_Mono({ subsets: ['latin'], variable: '--font-geist-mono' });

export const metadata: Metadata = {
  title: {
    default: 'Soldeck',
    template: '%s — Soldeck',
  },
  description: 'Deploy, observe, and operate your applications in your own Google Cloud projects.',
};

const themeInitScript = `
(function() {
  try {
    var saved = localStorage.getItem('soldeck-theme');
    var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    if (saved === 'dark' || (!saved && prefersDark)) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  } catch (e) {}
})();
`;

/** The nonce of this request, or undefined outside a request. */
async function requestNonce(): Promise<string | undefined> {
  try {
    return (await headers()).get(NONCE_HEADER) ?? undefined;
  } catch {
    return undefined;
  }
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const initialSensitivePreferences = await readServerSensitivePreferences();
  // The page's Content-Security-Policy lets a script run only with the nonce the proxy made for
  // this request (proxy.ts). Next.js puts it on its own scripts; this inline one needs it too.
  const nonce = await requestNonce();
  return <html lang="en" suppressHydrationWarning className={`${sans.variable} ${mono.variable}`}>
    <body>
      <Script id="soldeck-theme-init" strategy="beforeInteractive" nonce={nonce}>{themeInitScript}</Script>
      <SensitiveProvider initialPreferences={initialSensitivePreferences}>
        <AppShell>{children}</AppShell>
        <OverrideDialogHost />
        <ChangeWaitHost />
      </SensitiveProvider>
    </body>
  </html>;
}
