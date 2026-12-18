import { answerAgentRequest } from '../../../../agent/door';
import { apiRoute } from '../../../../api-route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
// The agent address: the one route that takes an agent key instead of the access key (agent/door.ts).
export const POST = apiRoute(request => answerAgentRequest(request), { agentDoor: true });
