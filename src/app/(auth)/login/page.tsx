import { Activity, ShieldCheck } from 'lucide-react';
import LoginForm from './login-form';

export const metadata = {
  title: 'Entrar — Sentinela',
};

export default function LoginPage() {
  return (
    <main className="login-page">
      <div className="login-background-glow login-background-glow-purple" />
      <div className="login-background-glow login-background-glow-cyan" />

      <section className="login-card glass" aria-labelledby="login-title">
        <div className="login-brand">
          <div className="logo-icon">S</div>
          <span className="logo-text">Sentinela</span>
        </div>

        <div className="login-heading">
          <div className="login-security-icon">
            <ShieldCheck size={24} aria-hidden="true" />
          </div>
          <div>
            <p className="login-eyebrow">Acesso seguro</p>
            <h1 id="login-title">Entre na sua conta</h1>
            <p>Use as credenciais vinculadas à sua organização.</p>
          </div>
        </div>

        <LoginForm />

        <div className="login-footnote">
          <Activity size={14} aria-hidden="true" />
          <span>Social &amp; Media Intelligence</span>
        </div>
      </section>
    </main>
  );
}
