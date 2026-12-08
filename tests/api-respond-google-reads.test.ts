/**
 * The three modules that read from Google Cloud for a page and answer 502 when something nobody
 * foresaw goes wrong: the answer carries a request id, never the error's own text, and the error
 * is logged once with that id (apps/web/src/api-route.ts).
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getDatabaseMetricsHandler } from '../apps/web/src/database-metrics-api';
import { getDeploymentDiagnostics } from '../apps/web/src/deployment-diagnostics-api';
import { getServiceObservability } from '../apps/web/src/service-observability-api';

const { getRuntime } = vi.hoisted(() => ({ getRuntime: vi.fn() }));
vi.mock('../apps/web/src/runtime', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/web/src/runtime')>()),
  getRuntime,
}));

const SECRET = 'secret internal text';
const ID = '10000000-0000-4000-8000-000000000001';

const cases: { name: string; invoke: () => Promise<Response>; failure: string }[] = [
  {
    name: 'database-metrics-api',
    invoke: () => getDatabaseMetricsHandler(ID, new Request(`http://127.0.0.1/api/databases/${ID}/metrics`)),
    failure: 'Cloud SQL metrics could not be loaded right now.',
  },
  {
    name: 'deployment-diagnostics-api',
    invoke: () => getDeploymentDiagnostics(new Request(`http://127.0.0.1/api/deployments/${ID}/diagnostics?phase=build`), ID),
    failure: 'Could not load Deployment diagnostics.',
  },
  {
    name: 'service-observability-api',
    invoke: () => getServiceObservability(new Request(`http://127.0.0.1/api/services/managed/${ID}/metrics`), 'managed', ID, 'metrics'),
    failure: 'Could not read Service telemetry from GCP.',
  },
];

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetAllMocks();
  getRuntime.mockRejectedValue(new Error(SECRET));
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  errorSpy.mockRestore();
});

test.each(cases)('$name answers 502 with a request id, hides the error text, and logs once', async ({ invoke, failure }) => {
  const response = await invoke();
  expect(response.status).toBe(502);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const raw = await response.text();
  expect(raw).not.toContain(SECRET);
  const body = JSON.parse(raw) as { error: string; requestId?: string };
  expect(body).toEqual({ error: failure, requestId: expect.any(String) });
  expect(errorSpy).toHaveBeenCalledTimes(1);
  const logged = errorSpy.mock.calls[0].map(String).join(' ');
  expect(logged).toContain(body.requestId!);
  expect(logged).toContain(SECRET);
});
