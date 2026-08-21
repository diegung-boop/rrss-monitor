import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { getEnv } from './lib/env';
import { authCookieOptions } from './lib/supabase-session';

const protectedPagePrefixes = [
  '/overview',
  '/feed',
  '/monitored-entities',
  '/collection-jobs',
];

export function isProtectedPage(pathname: string) {
  return pathname === '/' || protectedPagePrefixes.some(
    prefix => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

function copySessionResponse(source: NextResponse, target: NextResponse) {
  source.cookies.getAll().forEach(cookie => target.cookies.set(cookie));

  for (const header of ['cache-control', 'expires', 'pragma']) {
    const value = source.headers.get(header);
    if (value) target.headers.set(header, value);
  }

  return target;
}

export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });
  const env = getEnv();

  const supabase = createServerClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
    cookieOptions: authCookieOptions,
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));

        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) => {
          response.cookies.set(name, value, options);
        });
        Object.entries(headers).forEach(([name, value]) => {
          response.headers.set(name, value);
        });
      },
    },
  });

  const pathname = request.nextUrl.pathname;

  // Workspace APIs keep their HTTP semantics (not redirects). The Proxy only
  // initializes/refreshes their cookie session; the Route Handler then calls
  // getUser() and performs tenant authorization itself.
  if (pathname.startsWith('/api/workspaces')) {
    await supabase.auth.getClaims();
    return response;
  }

  // Page redirects use the freshest server-confirmed user, preventing a
  // remotely revoked but not-yet-expired JWT from bouncing /login ↔ /overview.
  const { data, error } = await supabase.auth.getUser();
  const authenticated = !error && Boolean(data.user?.id);

  if (!authenticated && isProtectedPage(pathname)) {
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = '/login';
    loginUrl.search = '';
    return copySessionResponse(response, NextResponse.redirect(loginUrl));
  }

  if (authenticated && pathname === '/login') {
    const overviewUrl = request.nextUrl.clone();
    overviewUrl.pathname = '/overview';
    overviewUrl.search = '';
    return copySessionResponse(response, NextResponse.redirect(overviewUrl));
  }

  return response;
}

export const config = {
  matcher: [
    '/',
    '/login',
    '/overview/:path*',
    '/feed/:path*',
    '/monitored-entities/:path*',
    '/collection-jobs/:path*',
    '/api/workspaces/:path*',
  ],
};
