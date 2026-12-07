import { deleteExternalResource, previewExternalResourceDelete } from '../../../../../external-resources-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** What deleting this resource from Google Cloud will ask to confirm. Changes nothing. */
export async function GET(request: Request, { params }: Context) {
  return previewExternalResourceDelete((await params).id, request);
}

/** Deletes a resource Soldeck did not create from Google Cloud, as a tracked operation. */
export async function POST(request: Request, { params }: Context) {
  return deleteExternalResource((await params).id, request);
}
