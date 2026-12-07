import { getServiceObservability } from '../../../../../../../service-observability-api';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: { params: Promise<{ origin: string; id: string; stream: string }> }) {
  const { origin, id, stream } = await params;
  return getServiceObservability(request, origin, id, stream);
}
