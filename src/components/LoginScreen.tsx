import { useState } from 'react';
import type { FormEvent } from 'react';
import { login } from '../services/history.ts';

/** Acceso privado: AulaRec y su historial son solo para Jon. */
export function LoginScreen({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      await login(password);
      onLoggedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo iniciar sesión.');
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <span className="brand-dot" />
          </span>
          <span className="brand-name">AulaRec</span>
        </div>
      </header>
      <main className="login-wrap">
        <form className="login-card" onSubmit={submit}>
          <h1>Acceso privado</h1>
          <p className="muted">
            AulaRec guarda tus grabaciones en tu servidor. Introduce tu contraseña para entrar y
            ver tu historial.
          </p>
          <label className="field">
            <span>Contraseña</span>
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoFocus
              required
            />
          </label>
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={busy || !password}>
            {busy ? 'Comprobando…' : 'Entrar'}
          </button>
        </form>
      </main>
      <footer className="footer">
        <p>AulaRec · Una herramienta de Jon Peciña</p>
      </footer>
    </div>
  );
}
