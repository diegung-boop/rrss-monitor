import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { isProtectedPage, proxy } from '../proxy';

vi.mock('@supabase/ssr', () => ({
  createServerClient: vi.fn(),
}));

vi.mock('../lib/env', () => ({
  getEnv: () => ({
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_ANON_KEY: 'publishable-test-key',
  }),
}));

interface SupabaseMockOptions {
  authenticated?: boolean;
  refreshCookie?: boolean;
}

function mockSupabase({ authenticated = false, refreshCookie = false }: SupabaseMockOptions = {}) {
  vi.mocked(createServerClient).mockImplementation((_url, _key, options: any) => ({
    auth: {
      getClaims: vi.fn(async () => {
        if (refreshCookie) {
          options.cookies.setAll(
            [{
              name: 'sb-project-auth-token',
              value: 'refreshed-session',
              options: { httpOnly: true, path: '/', sameSite: 'lax' },
            }],
            {
              'cache-control': 'private, no-store',
              expires: '0',
              pragma: 'no-cache',
            }
          );
        }

        return authenticated
          ? { data: { claims: { sub: 'user-id' } }, error: null }
          : { data: null, error: new Error('Auth session missing') };
      }),
      getUser: vi.fn(async () => {
        if (refreshCookie) {
          options.cookies.setAll(
            [{
              name: 'sb-project-auth-token',
              value: 'refreshed-session',
              options: { httpOnly: true, path: '/', sameSite: 'lax' },
            }],
            {
              'cache-control': 'private, no-store',
              expires: '0',
              pragma: 'no-cache',
            }
          );
        }

        return authenticated
          ? { data: { user: { id: 'user-id' } }, error: null }
          : { data: { user: null }, error: new Error('Auth session missing') };
      }),
    },
  } as any));
}

describe('Next.js authentication Proxy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('recognizes only product pages as protected', () => {
    expect(isProtectedPage('/')).toBe(true);
    expect(isProtectedPage('/feed/item-id')).toBe(true);
    expect(isProtectedPage('/collection-jobs/job-id')).toBe(true);
    expect(isProtectedPage('/login')).toBe(false);
    expect(isProtectedPage('/api/workspaces')).toBe(false);
    expect(isProtectedPage('/api/webhooks/apify')).toBe(false);
  });

  it('redirects an unauthenticated product request to login', async () => {
    mockSupabase();
    const response = await proxy(new NextRequest('http://localhost/overview'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('http://localhost/login');
  });

  it('redirects an authenticated login request to overview', async () => {
    mockSupabase({ authenticated: true });
    const response = await proxy(new NextRequest('http://localhost/login'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('http://localhost/overview');
  });

  it('allows authenticated product requests', async () => {
    mockSupabase({ authenticated: true });
    const response = await proxy(new NextRequest('http://localhost/feed'));

    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
  });

  it('never turns an unauthenticated workspace API request into a page redirect', async () => {
    mockSupabase();
    const response = await proxy(new NextRequest('http://localhost/api/workspaces'));

    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
  });

  it('treats a server-rejected page session as unauthenticated', async () => {
    mockSupabase({ authenticated: false });
    const response = await proxy(new NextRequest('http://localhost/login'));

    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
  });

  it('preserves refreshed cookies and private cache headers on redirects', async () => {
    mockSupabase({ refreshCookie: true });
    const response = await proxy(new NextRequest('http://localhost/overview'));

    expect(response.cookies.get('sb-project-auth-token')?.value).toBe('refreshed-session');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
  });
});
