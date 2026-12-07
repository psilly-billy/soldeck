import { reconcileStructuralChange } from '../../../../../managed-resources-api';

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  return reconcileStructuralChange((await params).id, request);
}
