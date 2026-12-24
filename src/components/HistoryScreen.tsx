import { useCallback, useEffect, useState } from 'react';
import { useStudio } from '../studio/StudioContext.tsx';
import {
  deleteVideo,
  discardUpload,
  listHistory,
  listInterruptedUploads,
  recoverUpload,
  renameVideo,
  thumbnailUrl,
  videoFileUrl,
} from '../services/history.ts';
import type { HistoryList, HistoryVideo, InterruptedUpload } from '../services/history.ts';
import { formatBytes, formatClock, formatDims } from '../lib/format.ts';

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('es-ES', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function VideoCard({
  video,
  onChanged,
  onDeleted,
}: {
  video: HistoryVideo;
  onChanged: (v: HistoryVideo) => void;
  onDeleted: (id: string) => void;
}) {
  const [playing, setPlaying] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(video.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const saveTitle = async () => {
    const title = draftTitle.trim();
    if (!title || title === video.title) {
      setEditing(false);
      setDraftTitle(video.title);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onChanged(await renameVideo(video.id, title));
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo renombrar.');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!window.confirm(`¿Borrar «${video.title}» del historial y del servidor? No se puede deshacer.`)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await deleteVideo(video.id);
      onDeleted(video.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo borrar.');
      setBusy(false);
    }
  };

  return (
    <article className="history-card">
      {playing ? (
        <video
          src={videoFileUrl(video.id)}
          controls
          autoPlay
          playsInline
          preload="metadata"
          className="history-thumb"
          aria-label={`Reproductor de ${video.title}`}
        />
      ) : (
        <button
          type="button"
          className="history-thumb history-thumb-btn"
          onClick={() => setPlaying(true)}
          aria-label={`Ver ${video.title}`}
        >
          {video.hasThumbnail ? (
            <img src={thumbnailUrl(video.id)} alt="" loading="lazy" />
          ) : (
            <span className="history-thumb-empty" aria-hidden="true">
              ▶
            </span>
          )}
          <span className="history-play" aria-hidden="true">
            ▶
          </span>
          <span className="history-duration">{formatClock(video.durationMs)}</span>
        </button>
      )}

      <div className="history-body">
        {editing ? (
          <div className="history-edit">
            <input
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveTitle();
                if (e.key === 'Escape') setEditing(false);
              }}
              aria-label="Nuevo título"
              autoFocus
            />
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void saveTitle()} disabled={busy}>
              Guardar
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(false)} disabled={busy}>
              Cancelar
            </button>
          </div>
        ) : (
          <h3 className="history-title">{video.title}</h3>
        )}
        <p className="muted small history-meta">
          {formatDate(video.createdAt)} · {video.kind === 'export' ? `Exportación${video.preset ? ` · ${video.preset}` : ''}` : 'Grabación original'}
          <br />
          {formatDims(video.width, video.height)} · {video.container.toUpperCase()} · {formatBytes(video.sizeBytes)}
        </p>
        {error && (
          <p className="error-text small" role="alert">
            {error}
          </p>
        )}
        <div className="history-actions">
          <a className="btn btn-primary btn-sm" href={videoFileUrl(video.id, true)} download={video.filename}>
            Descargar
          </a>
          {!playing && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPlaying(true)}>
              Ver
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(true)} disabled={busy}>
            Renombrar
          </button>
          <button type="button" className="btn btn-ghost btn-sm history-delete" onClick={() => void remove()} disabled={busy}>
            Borrar
          </button>
        </div>
      </div>
    </article>
  );
}

/** Historial de vídeos guardados en el servidor de Jon. */
export function HistoryScreen() {
  const { closeHistory, startWizard } = useStudio();
  const [data, setData] = useState<HistoryList | null>(null);
  const [interrupted, setInterrupted] = useState<InterruptedUpload[]>([]);
  const [busyUpload, setBusyUpload] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await listHistory());
      setInterrupted(await listInterruptedUploads().catch(() => []));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo cargar el historial.');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const recover = async (u: InterruptedUpload) => {
    setBusyUpload(u.id);
    setError(null);
    try {
      await recoverUpload(u.id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo recuperar la grabación.');
    } finally {
      setBusyUpload(null);
    }
  };

  const discard = async (u: InterruptedUpload) => {
    if (!window.confirm(`¿Descartar la grabación interrumpida «${u.title}»? Se borrará lo subido al servidor.`)) return;
    setBusyUpload(u.id);
    try {
      await discardUpload(u.id);
      setInterrupted((list) => list.filter((x) => x.id !== u.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo descartar.');
    } finally {
      setBusyUpload(null);
    }
  };

  const videos = (data?.videos ?? []).filter((v) =>
    v.title.toLocaleLowerCase('es-ES').includes(query.trim().toLocaleLowerCase('es-ES')),
  );

  return (
    <div className="page">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <span className="brand-dot" />
          </span>
          <span className="brand-name">AulaRec</span>
        </div>
        <div className="row">
          <button type="button" className="btn btn-ghost" onClick={closeHistory}>
            Volver
          </button>
          <button type="button" className="btn btn-primary" onClick={startWizard}>
            Nueva grabación
          </button>
        </div>
      </header>

      <main className="history">
        <h1>Historial de vídeos</h1>
        <p className="muted">
          Tus grabaciones y exportaciones guardadas en tu servidor. Puedes verlas y descargarlas
          desde aquí cuando quieras.
        </p>

        {data && (
          <p className="muted small">
            {data.videos.length} {data.videos.length === 1 ? 'vídeo' : 'vídeos'} · {formatBytes(data.totalBytes)} en total
            {data.diskFreeBytes != null && <> · {formatBytes(data.diskFreeBytes)} libres en el servidor</>}
          </p>
        )}

        {data && data.videos.length > 0 && (
          <label className="field history-search">
            <span>Buscar por título</span>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Escribe parte del título…"
            />
          </label>
        )}

        {error && (
          <div className="notice" role="alert">
            {error}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
              Reintentar
            </button>
          </div>
        )}

        {interrupted.length > 0 && (
          <section className="save-box" aria-label="Grabaciones interrumpidas">
            <h2>Grabaciones interrumpidas</h2>
            <p className="muted">
              Estas grabaciones se cortaron antes de finalizar (por ejemplo, al cerrar la
              pestaña), pero lo grabado ya está en tu servidor. Puedes recuperarlas como
              vídeo normal o descartarlas.
            </p>
            {interrupted.map((u) => (
              <div key={u.id} className="row save-row">
                <p>
                  <strong>{u.title}</strong> · {formatDate(u.createdAt)} ·{' '}
                  {formatBytes(u.receivedBytes)} recibidos
                </p>
                <span className="row">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busyUpload === u.id}
                    onClick={() => void recover(u)}
                  >
                    Recuperar vídeo
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busyUpload === u.id}
                    onClick={() => void discard(u)}
                  >
                    Descartar
                  </button>
                </span>
              </div>
            ))}
          </section>
        )}

        {!data && !error && <p className="muted">Cargando tu historial…</p>}

        {data && data.videos.length === 0 && (
          <div className="history-empty">
            <h2>Todavía no hay vídeos</h2>
            <p className="muted">
              Cuando termines una grabación, se guardará aquí automáticamente en tu servidor.
            </p>
            <button type="button" className="btn btn-primary btn-lg" onClick={startWizard}>
              Nueva grabación
            </button>
          </div>
        )}

        {data && data.videos.length > 0 && videos.length === 0 && (
          <p className="muted">Ningún vídeo coincide con «{query}».</p>
        )}

        <div className="history-grid">
          {videos.map((v) => (
            <VideoCard
              key={v.id}
              video={v}
              onChanged={(updated) =>
                setData((d) => (d ? { ...d, videos: d.videos.map((x) => (x.id === updated.id ? updated : x)) } : d))
              }
              onDeleted={(id) =>
                setData((d) =>
                  d
                    ? {
                        ...d,
                        videos: d.videos.filter((x) => x.id !== id),
                        totalBytes: d.totalBytes - (d.videos.find((x) => x.id === id)?.sizeBytes ?? 0),
                      }
                    : d,
                )
              }
            />
          ))}
        </div>
      </main>

      <footer className="footer">
        <p>AulaRec · Una herramienta de Jon Peciña</p>
      </footer>
    </div>
  );
}
