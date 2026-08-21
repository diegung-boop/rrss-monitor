import { createClient } from '@supabase/supabase-js';
import { getEnv } from './env';

export function getSupabaseServer() {
  const env = getEnv();
  return createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
    auth: {
      persistSession: false,
    },
  });
}
