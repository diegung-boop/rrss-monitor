import { createServerClient, parseCookieHeader, type CookieOptions } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { getEnv } from './env';

const authCookieOptions: CookieOptions = {
  httpOnly: true,
  path: '/',
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
};

function getSupabaseAuthConfig() {
  const env = getEnv();
  return {
    url: env.SUPABASE_URL,
    key: env.SUPABASE_ANON_KEY,
  };
}

/**
 * Creates a request-scoped Supabase client for Server Actions.
 *
 * This application does not expose a Supabase client in the browser. Auth
 * cookies are therefore HttpOnly and are refreshed by src/proxy.ts.
 */
export async function createSupabaseActionClient() {
  const cookieStore = await cookies();
  const { url, key } = getSupabaseAuthConfig();

  return createServerClient(url, key, {
    cookieOptions: authCookieOptions,
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value, options }) => {
          cookieStore.set(name, value, options);
        });
      },
    },
  });
}

/**
 * Reads an SSR session from an incoming Route Handler request.
 * Cookie writes are handled by the Proxy before workspace API requests.
 */
export function createSupabaseRequestClient(request: Request) {
  const { url, key } = getSupabaseAuthConfig();
  const cookieHeader = request.headers.get('cookie') ?? '';

  return createServerClient(url, key, {
    cookieOptions: authCookieOptions,
    cookies: {
      getAll() {
        return parseCookieHeader(cookieHeader);
      },
      setAll() {
        // The matched Proxy refreshes the request and response cookies before
        // authenticated workspace Route Handlers execute.
      },
    },
  });
}

export { authCookieOptions };
