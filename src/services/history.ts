/**
 * Historial en el servidor propio (Oracle).
 *
 * Todas las rutas son RELATIVAS (`api/...`, sin barra inicial) para que la
 * app funcione igual en la raíz de un dominio que bajo una ruta del proxy
 * inverso, p. ej. https://jpecina.duckdns.org/aula-rec/.
 */
export interface HistoryVideo {
  id: string;
  title: string;
  kind: 'recording' | 'export';
  preset: string | null;
  createdAt: string;
  durationMs: number;
  width: number;
  height: number;
  sizeBytes: number;
  container: 'mp4' | 'webm';
  filename: string;
  hasThumbnail: boolean;
}

export interface HistoryList {
  videos: HistoryVideo[];
  totalBytes: number;
  diskFreeBytes: number | null;
  maxUploadBytes: number;
}

export class HistoryError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HistoryError';
    this.status = status;
  }
}

const MUTATION_HEADERS = { 'X-AulaRec': '1' };

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'same-origin', ...init });
  } catch {
    throw new HistoryError(0, 'No se pudo contactar con tu servidor. Comprueba la conexión.');
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    throw new HistoryError(res.status, data.error || `El servidor respondió ${res.status}.`);
  }
  return data as T;
}

export async function checkSession(): Promise<boolean> {
  const data = await apiJson<{ authenticated: boolean }>('api/session');
  return Boolean(data.authenticated);
}

export async function login(password: string): Promise<void> {
  await apiJson('api/login', {
    method: 'POST',
    headers: { ...MUTATION_HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
}

export async function logout(): Promise<void> {
  await apiJson('api/logout', { method: 'POST', headers: MUTATION_HEADERS });
}

export async function listHistory(): Promise<HistoryList> {
  return apiJson<HistoryList>('api/videos');
}

export async function renameVideo(id: string, title: string): Promise<HistoryVideo> {
  const data = await apiJson<{ video: HistoryVideo }>(`api/videos/${id}`, {
    method: 'PATCH',
    headers: { ...MUTATION_HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  return data.video;
}

export async function deleteVideo(id: string): Promise<void> {
  await apiJson(`api/videos/${id}`, { method: 'DELETE', headers: MUTATION_HEADERS });
}

export function videoFileUrl(id: string, download = false): string {
  return `api/videos/${id}/file${download ? '?download=1' : ''}`;
}

export function thumbnailUrl(id: string): string {
  return `api/videos/${id}/thumbnail`;
}

export interface UploadMeta {
  title: string;
  kind: 'recording' | 'export';
  preset?: string;
  durationMs: number;
  width: number;
  height: number;
  filename: string;
}

/** Subida con progreso real (XMLHttpRequest: fetch no informa del avance). */
export function uploadVideo(
  blob: Blob,
  meta: UploadMeta,
  onProgress: (ratio: number) => void,
): Promise<HistoryVideo> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', 'api/videos');
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-AulaRec', '1');
    xhr.setRequestHeader('Content-Type', blob.type || 'video/mp4');
    xhr.setRequestHeader('X-AulaRec-Title', encodeURIComponent(meta.title));
    xhr.setRequestHeader('X-AulaRec-Kind', meta.kind);
    if (meta.preset) xhr.setRequestHeader('X-AulaRec-Preset', encodeURIComponent(meta.preset));
    xhr.setRequestHeader('X-AulaRec-Duration-Ms', String(Math.round(meta.durationMs)));
    xhr.setRequestHeader('X-AulaRec-Width', String(Math.round(meta.width)));
    xhr.setRequestHeader('X-AulaRec-Height', String(Math.round(meta.height)));
    xhr.setRequestHeader('X-AulaRec-Filename', encodeURIComponent(meta.filename));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.min(1, e.loaded / e.total));
    };
    xhr.onload = () => {
      let data: { video?: HistoryVideo; error?: string } = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* respuesta no JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300 && data.video) resolve(data.video);
      else reject(new HistoryError(xhr.status, data.error || `El servidor respondió ${xhr.status}.`));
    };
    xhr.onerror = () =>
      reject(new HistoryError(0, 'No se pudo contactar con tu servidor. Comprueba la conexión.'));
    xhr.send(blob);
  });
}

export async function uploadThumbnail(id: string, blob: Blob): Promise<void> {
  await apiJson(`api/videos/${id}/thumbnail`, {
    method: 'POST',
    headers: { ...MUTATION_HEADERS, 'Content-Type': blob.type || 'image/jpeg' },
    body: blob,
  });
}

/**
 * Miniatura desde el propio vídeo: un fotograma a ~1 s, 480 px de ancho.
 * Si el navegador no puede (códec, duración desconocida), devuelve null y
 * el historial muestra un marcador: nunca bloquea el guardado.
 */
export function makeThumbnail(blob: Blob): Promise<Blob | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    let done = false;
    const finish = (result: Blob | null) => {
      if (done) return;
      done = true;
      URL.revokeObjectURL(url);
      resolve(result);
    };
    const timer = window.setTimeout(() => finish(null), 8000);
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.onloadedmetadata = () => {
      const target = Number.isFinite(video.duration) ? Math.min(1, video.duration / 4) : 0;
      try {
        video.currentTime = target;
      } catch {
        window.clearTimeout(timer);
        finish(null);
      }
    };
    video.onseeked = () => {
      window.clearTimeout(timer);
      try {
        const w = 480;
        const h = Math.max(2, Math.round((w * video.videoHeight) / Math.max(1, video.videoWidth)));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return finish(null);
        ctx.drawImage(video, 0, 0, w, h);
        canvas.toBlob((b) => finish(b), 'image/jpeg', 0.78);
      } catch {
        finish(null);
      }
    };
    video.onerror = () => {
      window.clearTimeout(timer);
      finish(null);
    };
    video.src = url;
  });
}
