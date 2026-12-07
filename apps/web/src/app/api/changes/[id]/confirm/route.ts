import { confirmStructuralChange } from '../../../../../managed-resources-api';

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  return confirmStructuralChange((await params).id, request);
}
