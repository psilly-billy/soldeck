import type { Metadata } from 'next';
import Script from 'next/script';
import type { ReactNode } from 'react';
import { DM_Sans, Geist_Mono } from 'next/font/google';
import { AppShell } from '@/components/app-shell';
import { OverrideDialogHost } from '@/components/override-dialog';
import { ChangeWaitHost } from '@/components/change-wait';
import { SensitiveProvider } from '@/components/sensitive';
import { readServerSensitivePreferences } from '@/lib/sensitive-server';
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

export default async function RootLayout({ children }: { children: ReactNode }) {
  const initialSensitivePreferences = await readServerSensitivePreferences();
  return <html lang="en" suppressHydrationWarning className={`${sans.variable} ${mono.variable}`}>
    <body>
      <Script id="soldeck-theme-init" strategy="beforeInteractive">{themeInitScript}</Script>
      <SensitiveProvider initialPreferences={initialSensitivePreferences}>
        <AppShell>{children}</AppShell>
        <OverrideDialogHost />
        <ChangeWaitHost />
      </SensitiveProvider>
    </body>
  </html>;
}
