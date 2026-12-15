import {
  EnvironmentLockedError, InvalidManagedResource, ManagedResourceNotFound,
} from '../../../packages/core/src/managed-resources';
import { respond } from './api-route';
import { requestJson } from './json-body';
import { authorizeRequest } from './auth';
import { getManagedResources } from './managed-resources-api';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';

export function deleteService(environmentId: string, request: Request, get = getManagedResources) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    let serviceId: unknown = new URL(request.url).searchParams.get('serviceId');
    let confirmed: ReadonlySet<string> = new Set();
    // The service id comes in the query or in a JSON body; a confirmed retry ("Are you sure?") carries
    // `{ confirmOverrides }` in the body. A real server always hands over a body stream, even an
    // empty one, so the content type (not `request.body`) says whether there is JSON to read.
    const isJson = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
    if (isJson) {
      const parsed = splitConfirmOverrides(await requestJson(request).catch(() => null) as { serviceId?: unknown } | null);
      confirmed = parsed.confirmed;
      if (serviceId === null) serviceId = parsed.body?.serviceId;
    } else if (serviceId === null && request.body !== null) {
      return Response.json({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    if (typeof serviceId !== 'string' || !serviceId.trim()) {
      throw new InvalidManagedResource('Choose a Managed Service to delete.');
    }
    const result = await (await get(actor)).removeService(environmentId, serviceId, confirmed);
    return Response.json(result, { status: 'deleted' in result ? 200 : 202 });
  }, {
    failure: 'Managed Service deletion failed. Try again.',
    errors: error => {
      if (error instanceof InvalidManagedResource) return Response.json({ error: error.message }, { status: 400 });
      if (error instanceof ManagedResourceNotFound) return Response.json({ error: error.message }, { status: 404 });
      if (error instanceof EnvironmentLockedError) return Response.json({ error: error.message }, { status: 409 });
      return null;
    },
  });
}
