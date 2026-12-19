import { useEffect, useState } from 'react';
import { StudioProvider, useStudio } from './studio/StudioContext.tsx';
import { ComposerCanvas } from './components/ComposerCanvas.tsx';
import { Home } from './components/Home.tsx';
import { HistoryScreen } from './components/HistoryScreen.tsx';
import { LoginScreen } from './components/LoginScreen.tsx';
import { PermissionsWizard } from './components/wizard/PermissionsWizard.tsx';
import { SetupRecorder } from './components/SetupRecorder.tsx';
import { CountdownOverlay } from './components/CountdownOverlay.tsx';
import { RecordingView } from './components/RecordingView.tsx';
import { ResultScreen } from './components/ResultScreen.tsx';
import { checkSession } from './services/history.ts';

function ProcessingOverlay() {
  return (
    <div className="processing-overlay" role="status" aria-live="polite">
      <div className="spinner" aria-hidden="true" />
      <p>Finalizando grabación…</p>
    </div>
  );
}

function ErrorScreen() {
  const { error, dismissError } = useStudio();
  return (
    <div className="page">
      <main className="error-screen" role="alert">
        <h1>Algo no ha salido bien</h1>
        <p>
          <strong>{error?.title ?? 'Error desconocido'}</strong>
        </p>
        <p className="muted">{error?.detail}</p>
        <button type="button" className="btn btn-primary btn-lg" onClick={dismissError}>
          Volver al inicio
        </button>
      </main>
    </div>
  );
}

function Shell() {
  const { status } = useStudio();
  return (
    <div className="app">
      <ComposerCanvas />
      {status === 'idle' && <Home />}
      {status === 'history' && <HistoryScreen />}
      {status === 'permissions' && <PermissionsWizard />}
      {(status === 'setup' || status === 'countdown') && <SetupRecorder />}
      {status === 'countdown' && <CountdownOverlay />}
      {(status === 'recording' || status === 'paused') && <RecordingView />}
      {status === 'processing' && <ProcessingOverlay />}
      {(status === 'preview' || status === 'exporting' || status === 'completed') && <ResultScreen />}
      {status === 'error' && <ErrorScreen />}
    </div>
  );
}

type Gate = 'checking' | 'login' | 'ready' | 'unreachable';

export default function App() {
  const [gate, setGate] = useState<Gate>('checking');
  const [gateError, setGateError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    checkSession()
      .then((authenticated) => {
        if (!cancelled) setGate(authenticated ? 'ready' : 'login');
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setGateError(e instanceof Error ? e.message : 'No se pudo contactar con tu servidor.');
        setGate('unreachable');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (gate === 'checking') {
    return (
      <div className="processing-overlay" role="status" aria-live="polite">
        <div className="spinner" aria-hidden="true" />
        <p>Conectando con tu servidor…</p>
      </div>
    );
  }

  if (gate === 'unreachable') {
    return (
      <div className="page">
        <main className="error-screen" role="alert">
          <h1>No se pudo conectar</h1>
          <p className="muted">{gateError}</p>
          <p className="muted">
            AulaRec necesita su servidor para guardar el historial. Comprueba que está en marcha y
            recarga la página.
          </p>
          <button type="button" className="btn btn-primary btn-lg" onClick={() => window.location.reload()}>
            Reintentar
          </button>
        </main>
      </div>
    );
  }

  if (gate === 'login') {
    return <LoginScreen onLoggedIn={() => setGate('ready')} />;
  }

  return (
    <StudioProvider>
      <Shell />
    </StudioProvider>
  );
}
