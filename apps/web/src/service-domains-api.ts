import type { ActorContext } from '../../../packages/core/src/actor';
import { isUuid } from '../../../packages/core/src/applications';
import { ServiceDomainError, type ServiceDomainOrigin } from '../../../packages/core/src/service-domains';
import { serviceDomains } from '../../../packages/db/src/service-domains';
import { FakeServiceDomainsAdapter, GcpServiceDomainsAdapter } from '../../worker/src/gcp-service-domains';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';
import { getRuntime } from './runtime';

const provider = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeServiceDomainsAdapter()
  : new GcpServiceDomainsAdapter();

export async function getServiceDomains(actor: ActorContext) {
  const { pool } = await getRuntime();
  return serviceDomains(pool, actor, provider);
}

type GetServiceDomains = typeof getServiceDomains;
type Params = { origin: string; id: string };
type DomainParams = Params & { domain: string };

function parseService({ origin, id }: Params): [ServiceDomainOrigin, string] {
  if ((origin !== 'managed' && origin !== 'external') || !isUuid(id)) {
    throw new ServiceDomainError('not_found', 'Service not found.');
  }
  return [origin, id];
}

/** The body's fields without `confirmOverrides`, and the warnings it accepted. */
async function parseBody(request: Request, allowed: readonly string[]): Promise<{ fields: Record<string, unknown>; confirmed: ReadonlySet<string> }> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ServiceDomainError('unsupported_media_type', 'Send an application/json request body.');
  }
  const body: unknown = await request.json().catch(() => undefined);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ServiceDomainError('invalid_request', 'Provide a JSON object body.');
  }
  const { body: fields, confirmed } = splitConfirmOverrides(body as Record<string, unknown>);
  if (Object.keys(fields).some(field => !allowed.includes(field))) {
    throw new ServiceDomainError('invalid_request', 'Request body contains an unknown field.');
  }
  return { fields, confirmed };
}

function readConfirmation(fields: Record<string, unknown>): string | undefined {
  const value = fields.confirmationText;
  if (value !== undefined && typeof value !== 'string') {
    throw new ServiceDomainError('invalid_request', 'Confirmation must be text.');
  }
  return value;
}

async function respond(action: () => Promise<Response>): Promise<Response> {
  try {
    return await action();
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) return auth;
    if (error instanceof ServiceDomainError) {
      return jsonNoStore(
        { error: error.message, code: error.code, correlationId: error.correlationId },
        { status: error.status },
      );
    }
    return jsonNoStore({ error: 'The service domain request could not be completed.' }, { status: 500 });
  }
}

export function createServiceDomainHandlers(getService: GetServiceDomains = getServiceDomains) {
  return {
    GET(request: Request, { params }: { params: Promise<Params> }) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const target = parseService(await params);
        const service = await getService(actor);
        return jsonNoStore(await service.list(...target));
      });
    },
    POST(request: Request, { params }: { params: Promise<Params> }) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const { fields, confirmed } = await parseBody(request, ['domain', 'confirmed', 'confirmationText']);
        const target = parseService(await params);
        if (typeof fields.domain !== 'string' || fields.confirmed !== true) {
          throw new ServiceDomainError('invalid_request', 'Provide a domain and confirm the mapping request.');
        }
        const confirmationText = readConfirmation(fields);
        const service = await getService(actor);
        return jsonNoStore(
          await service.create(...target, { domain: fields.domain, confirmed: true, confirmationText, confirmOverrides: confirmed }),
          { status: 201 },
        );
      });
    },
    DELETE(request: Request, { params }: { params: Promise<DomainParams> }) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const { fields, confirmed } = await parseBody(request, ['expectedUid', 'domainConfirmation', 'confirmationText']);
        const resolved = await params;
        const target = parseService(resolved);
        if (typeof fields.expectedUid !== 'string' || !fields.expectedUid.trim() ||
            typeof fields.domainConfirmation !== 'string') {
          throw new ServiceDomainError('invalid_request', 'Provide the reviewed mapping UID and domain confirmation.');
        }
        const confirmationText = readConfirmation(fields);
        const service = await getService(actor);
        return jsonNoStore(await service.delete(...target, resolved.domain, {
          expectedUid: fields.expectedUid,
          domainConfirmation: fields.domainConfirmation,
          confirmationText,
          confirmOverrides: confirmed,
        }), { status: 202 });
      });
    },
  };
}
