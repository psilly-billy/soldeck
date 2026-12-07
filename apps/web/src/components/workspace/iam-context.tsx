'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { CloudTargetIam } from '@soldeck/core';
import { isAbortError } from '@/lib/api';
import { IamClientError, iamRequestJson } from './iam-model';

export interface IamContextValue {
  iam: CloudTargetIam | null;
  loading: boolean;
  checking: boolean;
  loadError: string;
  checkError: string;
  reload: () => Promise<void>;
  runCheck: () => Promise<CloudTargetIam | null>;
}

const IamContext = createContext<IamContextValue | null>(null);

/** "45 seconds", "5 minutes", "4 min 12 s". */
export function formatRetryAfter(seconds: number): string {
  const total = Math.max(1, Math.ceil(seconds));
  if (total < 60) return `${total} second${total === 1 ? '' : 's'}`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return rest === 0 ? `${minutes} minute${minutes === 1 ? '' : 's'}` : `${minutes} min ${rest} s`;
}

/** Poll interval and cap while an automatic or remote access check is in flight. */
const CHECK_POLL_INTERVAL_MS = 2_000;
const CHECK_POLL_MAX_ATTEMPTS = 45;

export function IamProvider({
  targetId,
  disconnected = false,
  autoCheck = false,
  children,
}: {
  targetId: string;
  disconnected?: boolean;
  /**
   * Run the read-only access check once on its own when this project has never been checked, so a
   * freshly connected project does not open on "Soldeck has not checked its access yet".
   */
  autoCheck?: boolean;
  children: ReactNode;
}) {
  const [iam, setIam] = useState<CloudTargetIam | null>(null);
  const [loading, setLoading] = useState(true);
  const [localChecking, setLocalChecking] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [checkError, setCheckError] = useState('');
  const checking = localChecking || Boolean(iam?.checking);

  const controllerRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);

  const reload = useCallback(async () => {
    const gen = ++generationRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setLoadError('');
    try {
      const data = await iamRequestJson<CloudTargetIam>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/iam`,
        { signal: controller.signal },
      );
      if (controller.signal.aborted || gen !== generationRef.current) return;
      setIam(data);
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err) && gen === generationRef.current) {
        setLoadError(err instanceof Error ? err.message : 'Could not load IAM status.');
      }
    } finally {
      if (!controller.signal.aborted && gen === generationRef.current) {
        setLoading(false);
      }
    }
  }, [targetId]);

  const checkControllerRef = useRef<AbortController | null>(null);
  const checkGenerationRef = useRef(0);

  const runCheck = useCallback(async () => {
    if (checking) return null;
    if (disconnected) {
      setCheckError('This project is disconnected. Reconnect it before checking access.');
      return null;
    }
    const gen = ++checkGenerationRef.current;
    checkControllerRef.current?.abort();
    const controller = new AbortController();
    checkControllerRef.current = controller;
    setLocalChecking(true);
    setCheckError('');
    try {
      const updated = await iamRequestJson<CloudTargetIam>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/iam/check`,
        { method: 'POST', signal: controller.signal },
      );
      if (controller.signal.aborted || gen !== checkGenerationRef.current) return null;
      setIam(updated);
      return updated;
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err) || gen !== checkGenerationRef.current) return null;
      if (err instanceof IamClientError && (err.code === 'check_rate_limited' || err.status === 429)) {
        setCheckError(err.retryAfterSeconds
          ? `Access was checked recently. You can check again in ${formatRetryAfter(err.retryAfterSeconds)}.`
          : 'Access was checked recently. Wait a few minutes before checking again.');
      } else {
        setCheckError(err instanceof Error ? err.message : 'Could not check access.');
      }
      return null;
    } finally {
      if (!controller.signal.aborted && gen === checkGenerationRef.current) {
        setLocalChecking(false);
      }
    }
  }, [checking, disconnected, targetId]);

  useEffect(() => {
    checkGenerationRef.current += 1;
    checkControllerRef.current?.abort();
    setLocalChecking(false);
    setIam(null);
    setCheckError('');
    void reload();
    return () => {
      controllerRef.current?.abort();
      checkControllerRef.current?.abort();
    };
  }, [reload]);

  // When the server reports a background check is in flight (e.g. automatic catalogue refresh),
  // silently poll until it settles or reaches the cap so the UI never stays stuck on "Checking access…".
  const serverChecking = Boolean(iam?.checking);
  useEffect(() => {
    if (!serverChecking || disconnected) return;
    const gen = generationRef.current;
    const controller = new AbortController();
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = () => {
      attempts += 1;
      if (attempts > CHECK_POLL_MAX_ATTEMPTS || controller.signal.aborted || gen !== generationRef.current) return;
      timer = setTimeout(() => {
        timer = null;
        void iamRequestJson<CloudTargetIam>(
          `/api/cloud-targets/${encodeURIComponent(targetId)}/iam`,
          { signal: controller.signal },
        ).then(data => {
          if (controller.signal.aborted || gen !== generationRef.current) return;
          setIam(data);
          if (data.checking) poll();
        }).catch(() => {
          // Stop polling on a failed read; the user can click Check access.
        });
      }, CHECK_POLL_INTERVAL_MS);
    };
    poll();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [disconnected, serverChecking, targetId]);

  // First visit after connecting: the access check has never run. It only reads (testIamPermissions
  // and listings), so run it once instead of asking the user to find the button.
  const autoCheckedRef = useRef('');
  useEffect(() => {
    if (!autoCheck || disconnected || !iam || autoCheckedRef.current === targetId) return;
    if (iam.cloudTargetId !== targetId || iam.attemptedAt || iam.checking || !iam.onboardingRequired) return;
    autoCheckedRef.current = targetId;
    void runCheck();
  }, [autoCheck, disconnected, iam, runCheck, targetId]);

  return (
    <IamContext.Provider value={{ iam, loading, checking, loadError, checkError, reload, runCheck }}>
      {children}
    </IamContext.Provider>
  );
}

/** The IAM view when a provider is mounted, else null. For optional readers such as the Soldeck system group. */
export function useOptionalIam(): IamContextValue | null {
  return useContext(IamContext);
}

export function useIam(): IamContextValue {
  const ctx = useContext(IamContext);
  if (!ctx) throw new Error('useIam must be used inside IamProvider.');
  return ctx;
}
