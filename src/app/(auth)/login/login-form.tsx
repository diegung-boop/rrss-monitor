'use client';

import { useActionState } from 'react';
import { LockKeyhole, LogIn, Mail } from 'lucide-react';
import { loginAction, type LoginActionState } from './actions';

const initialState: LoginActionState = { error: null };

export default function LoginForm() {
  const [state, formAction, pending] = useActionState(loginAction, initialState);

  return (
    <form action={formAction} className="login-form">
      <div className="form-group-item">
        <label className="form-input-label" htmlFor="email">Email</label>
        <div className="login-input-wrapper">
          <Mail size={17} aria-hidden="true" />
          <input
            id="email"
            className="form-text-input login-input"
            name="email"
            type="email"
            autoComplete="email"
            autoCapitalize="none"
            spellCheck={false}
            required
            disabled={pending}
            placeholder="voce@empresa.com"
          />
        </div>
      </div>

      <div className="form-group-item">
        <label className="form-input-label" htmlFor="password">Senha</label>
        <div className="login-input-wrapper">
          <LockKeyhole size={17} aria-hidden="true" />
          <input
            id="password"
            className="form-text-input login-input"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            disabled={pending}
            placeholder="Sua senha"
          />
        </div>
      </div>

      {state.error && (
        <div className="form-error-banner" role="alert">
          {state.error}
        </div>
      )}

      <button className="btn btn-primary login-submit" type="submit" disabled={pending}>
        <LogIn size={17} aria-hidden="true" />
        {pending ? 'Entrando...' : 'Entrar'}
      </button>
    </form>
  );
}
