import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loginAction, logoutAction } from '../app/(auth)/login/actions';
import { createSupabaseActionClient } from '../lib/supabase-session';
import { redirect } from 'next/navigation';

vi.mock('../lib/supabase-session', () => ({
  createSupabaseActionClient: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  redirect: vi.fn((destination: string) => {
    throw new Error(`NEXT_REDIRECT:${destination}`);
  }),
}));

function credentials(email = 'operator@sentinela.ai', password = 'correct-password') {
  const formData = new FormData();
  formData.set('email', email);
  formData.set('password', password);
  return formData;
}

describe('password authentication actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects malformed credentials without calling Supabase', async () => {
    const result = await loginAction({ error: null }, credentials('not-an-email', ''));

    expect(result.error).toContain('email válido');
    expect(createSupabaseActionClient).not.toHaveBeenCalled();
  });

  it('returns a generic message for invalid credentials', async () => {
    vi.mocked(createSupabaseActionClient).mockResolvedValue({
      auth: {
        signInWithPassword: vi.fn().mockResolvedValue({
          data: { user: null, session: null },
          error: { code: 'invalid_credentials', name: 'AuthApiError' },
        }),
      },
    } as any);

    const result = await loginAction({ error: null }, credentials());

    expect(result).toEqual({ error: 'Email ou senha inválidos.' });
    expect(redirect).not.toHaveBeenCalled();
  });

  it('redirects a successful login to the overview', async () => {
    const signInWithPassword = vi.fn().mockResolvedValue({
      data: { user: { id: 'user-id' }, session: { access_token: 'token' } },
      error: null,
    });
    vi.mocked(createSupabaseActionClient).mockResolvedValue({
      auth: { signInWithPassword },
    } as any);

    await expect(loginAction({ error: null }, credentials())).rejects.toThrow(
      'NEXT_REDIRECT:/overview'
    );
    expect(signInWithPassword).toHaveBeenCalledWith({
      email: 'operator@sentinela.ai',
      password: 'correct-password',
    });
  });

  it('signs out only the current browser session and redirects to login', async () => {
    const signOut = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(createSupabaseActionClient).mockResolvedValue({
      auth: { signOut },
    } as any);

    await expect(logoutAction()).rejects.toThrow('NEXT_REDIRECT:/login');
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
  });
});
