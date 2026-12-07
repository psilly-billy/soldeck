import { ProjectApiError, parseDisableApiRequest, parseEnableApiRequest } from '../../../packages/core/src/apis';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { JsonBodyTooLarge, readJsonBody } from './json-body';
import { getProjectApisRuntime } from './runtime';

type Context = { params: Promise<{ id: string }> };

async function respond(run: () => Promise<Response>) {
  try {
    return await run();
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) return auth;
    if (error instanceof ProjectApiError) {
      return jsonNoStore({ error: error.message, code: error.code, details: error.details }, { status: error.status });
    }
    return jsonNoStore({ error: 'Google Cloud did not answer the request to list or change APIs. Try again.', code: 'provider_error' }, { status: 500 });
  }
}

async function parseBody(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ProjectApiError('invalid_request', 415, 'Send an application/json request body.');
  }
  try {
    return await readJsonBody(request);
  } catch (error) {
    if (error instanceof JsonBodyTooLarge) throw new ProjectApiError('invalid_request', 413, error.message);
    throw new ProjectApiError('invalid_request', 400, 'Invalid JSON body.');
  }
}

export function apisRoute(getApis = getProjectApisRuntime) {
  function mutate(action: 'enable' | 'disable') {
    return (request: Request, { params }: Context) => respond(async () => {
      const actor = await authorizeRequest(request);
      const body = await parseBody(request);
      // Invalid input is refused before the runtime loads; the service validates again and reads `confirmOverrides`.
      const fields = splitConfirmOverrides(body).body;
      if (action === 'enable') parseEnableApiRequest(fields);
      else parseDisableApiRequest(fields);
      const result = await (await getApis(actor))[action]((await params).id, body);
      return jsonNoStore(result, { status: { succeeded: 200, pending: 202, unknown: 503 }[result.status] });
    });
  }

  return {
    list: (request: Request, { params }: Context) => respond(async () => {
      const actor = await authorizeRequest(request);
      return jsonNoStore(await (await getApis(actor)).list((await params).id));
    }),
    enable: mutate('enable'),
    disable: mutate('disable'),
  };
}
