'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { createSupabaseActionClient } from '../../../lib/supabase-session';

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

export interface LoginActionState {
  error: string | null;
}

export async function loginAction(
  _previousState: LoginActionState,
  formData: FormData
): Promise<LoginActionState> {
  const credentials = loginSchema.safeParse({
    email: formData.get('email'),
    password: formData.get('password'),
  });

  if (!credentials.success) {
    return { error: 'Informe um email válido e sua senha.' };
  }

  let signInError;
  try {
    const supabase = await createSupabaseActionClient();
    const result = await supabase.auth.signInWithPassword(credentials.data);
    signInError = result.error;
  } catch (error) {
    console.error(
      'Supabase password sign-in is unavailable:',
      error instanceof Error ? error.name : 'UnknownError'
    );
    return { error: 'Não foi possível entrar agora. Tente novamente.' };
  }

  if (signInError) {
    console.warn('Supabase password sign-in failed:', signInError.code ?? signInError.name);
    return { error: 'Email ou senha inválidos.' };
  }

  redirect('/overview');
}

export async function logoutAction(): Promise<void> {
  const supabase = await createSupabaseActionClient();
  const { error } = await supabase.auth.signOut({ scope: 'local' });

  if (error) {
    console.warn('Supabase local sign-out reported an error:', error.code ?? error.name);
  }

  redirect('/login');
}
