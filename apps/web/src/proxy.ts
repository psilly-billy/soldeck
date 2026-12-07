import { NextResponse, type NextRequest } from 'next/server';

/**
 * Tells server-side page code which page is being rendered (`x-soldeck-path`), so that the page
 * goes through the same "can the signed-in account reach this project" check as an API request
 * (see server-auth.ts and project-scope.ts). The header is always overwritten here: what a
 * browser sends under that name is never used.
 */
export function proxy(request: NextRequest) {
  const headers = new Headers(request.headers);
  headers.set('x-soldeck-path', `${request.nextUrl.pathname}${request.nextUrl.search}`);
  return NextResponse.next({ request: { headers } });
}

export const config = {
  // Pages only: API routes pass their own request to the check.
  matcher: ['/((?!api/|_next/|icon.svg|favicon.ico).*)'],
};
