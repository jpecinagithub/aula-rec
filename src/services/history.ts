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

export interface InterruptedUpload {
  id: string;
  title: string;
  kind: 'recording' | 'export';
  createdAt: string;
  updatedAt: string;
  receivedBytes: number;
  width: number;
  height: number;
  container: 'mp4' | 'webm';
}

export async function listInterruptedUploads(): Promise<InterruptedUpload[]> {
  const data = await apiJson<{ uploads: InterruptedUpload[] }>('api/uploads');
  return data.uploads;
}

export async function recoverUpload(id: string): Promise<HistoryVideo> {
  const data = await apiJson<{ video: HistoryVideo }>(`api/uploads/${id}/complete`, {
    method: 'POST',
    headers: { ...MUTATION_HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  return data.video;
}

export async function discardUpload(id: string): Promise<void> {
  await apiJson(`api/uploads/${id}`, { method: 'DELETE', headers: MUTATION_HEADERS });
}

export interface ChunkedUploadMeta extends Omit<UploadMeta, 'durationMs'> {
  mimeType: string;
}

export interface ChunkedProgress {
  sentBytes: number;
  pendingBytes: number;
  retrying: boolean;
}

/**
 * Subida por trozos DURANTE la grabación: cada fragmento de MediaRecorder
 * se envía a tu servidor en cuanto se produce y se libera de memoria.
 * Así una grabación de una hora no acumula gigabytes en la pestaña.
 * Los trozos se envían en orden, con reintentos si la red se corta.
 */
export class ChunkedUploader {
  private meta: ChunkedUploadMeta;
  private uploadId: string | null = null;
  private queue: Blob[] = [];
  private sending = false;
  private offset = 0;
  private pendingBytes = 0;
  private aborted = false;
  private fatal: Error | null = null;
  private waiters: Array<() => void> = [];
  onProgress: (p: ChunkedProgress) => void = () => undefined;

  constructor(meta: ChunkedUploadMeta) {
    this.meta = meta;
  }

  get id(): string | null {
    return this.uploadId;
  }

  get sentBytes(): number {
    return this.offset;
  }

  async start(): Promise<void> {
    const data = await apiJson<{ upload: InterruptedUpload }>('api/uploads', {
      method: 'POST',
      headers: { ...MUTATION_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify(this.meta),
    });
    this.uploadId = data.upload.id;
  }

  enqueue(chunk: Blob): void {
    if (this.aborted || chunk.size === 0) return;
    this.queue.push(chunk);
    this.pendingBytes += chunk.size;
    this.emit(false);
    void this.pump();
  }

  private emit(retrying: boolean): void {
    this.onProgress({
      sentBytes: this.offset,
      pendingBytes: this.pendingBytes,
      retrying,
    });
  }

  private async pump(): Promise<void> {
    if (this.sending || !this.uploadId) return;
    this.sending = true;
    try {
      while (this.queue.length > 0 && !this.aborted && !this.fatal) {
        const chunk = this.queue[0];
        await this.sendChunk(chunk);
        this.queue.shift();
        this.pendingBytes -= chunk.size;
        this.emit(false);
      }
    } catch (e) {
      this.fatal = e instanceof Error ? e : new Error('La subida al servidor falló.');
    } finally {
      this.sending = false;
      const waiters = this.waiters;
      this.waiters = [];
      waiters.forEach((w) => w());
    }
  }

  private async sendChunk(chunk: Blob): Promise<void> {
    let delay = 1000;
    for (;;) {
      if (this.aborted) throw new Error('Subida cancelada.');
      try {
        const res = await fetch(`api/uploads/${this.uploadId}/chunk?offset=${this.offset}`, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { ...MUTATION_HEADERS, 'Content-Type': 'application/octet-stream' },
          body: chunk,
        });
        const data = (await res.json().catch(() => ({}))) as {
          receivedBytes?: number;
          error?: string;
        };
        if (res.ok && typeof data.receivedBytes === 'number') {
          this.offset = data.receivedBytes;
          return;
        }
        if (res.status === 409 && typeof data.receivedBytes === 'number') {
          // La respuesta anterior se perdió pero el trozo sí llegó.
          if (data.receivedBytes === this.offset + chunk.size) {
            this.offset = data.receivedBytes;
            return;
          }
          throw new HistoryError(409, 'La subida se desincronizó con el servidor.');
        }
        if (res.status === 401 || res.status === 413 || res.status === 415) {
          throw new HistoryError(res.status, data.error || 'El servidor rechazó la subida.');
        }
        throw new HistoryError(res.status, data.error || `El servidor respondió ${res.status}.`);
      } catch (e) {
        if (e instanceof HistoryError && [401, 409, 413, 415].includes(e.status)) throw e;
        // Red caída o error temporal: reintentar con espera creciente.
        // La grabación sigue; los trozos esperan en cola.
        this.emit(true);
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(15000, delay * 2);
      }
    }
  }

  /** Espera a que se envíe todo y cierra la sesión: vídeo en el historial. */
  async finish(durationMs: number): Promise<HistoryVideo> {
    if (!this.uploadId) throw new Error('La sesión de subida no se inició.');
    while (this.sending || this.queue.length > 0) {
      if (this.fatal) throw this.fatal;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      if (!this.sending && this.queue.length > 0 && !this.fatal) void this.pump();
    }
    if (this.fatal) throw this.fatal;
    const data = await apiJson<{ video: HistoryVideo }>(`api/uploads/${this.uploadId}/complete`, {
      method: 'POST',
      headers: { ...MUTATION_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        durationMs: Math.round(durationMs),
        width: this.meta.width,
        height: this.meta.height,
        title: this.meta.title,
      }),
    });
    return data.video;
  }

  async abort(): Promise<void> {
    this.aborted = true;
    this.queue = [];
    this.pendingBytes = 0;
    if (this.uploadId) {
      await discardUpload(this.uploadId).catch(() => undefined);
      this.uploadId = null;
    }
  }
}

export interface ServerExportPreset {
  id: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  quality: string;
  container: string;
}

/** Exportación en el servidor con ffmpeg: el navegador no carga el vídeo. */
export async function exportOnServer(
  videoId: string,
  preset: ServerExportPreset,
  trimStartSec: number,
  trimEndSec: number,
  title: string,
  filename: string,
  onProgress: (ratio: number) => void,
): Promise<{ video: HistoryVideo; already: boolean }> {
  const started = await apiJson<{ jobId?: string; already?: boolean; video?: HistoryVideo }>(
    `api/videos/${videoId}/export`,
    {
      method: 'POST',
      headers: { ...MUTATION_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset, trimStartSec, trimEndSec, title, filename }),
    },
  );
  if (started.already && started.video) {
    onProgress(1);
    return { video: started.video, already: true };
  }
  if (!started.jobId) throw new HistoryError(500, 'El servidor no inició la exportación.');
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    const job = await apiJson<{
      status: string;
      progress: number;
      video: HistoryVideo | null;
      error: string | null;
    }>(`api/exports/${started.jobId}`);
    onProgress(job.progress || 0);
    if (job.status === 'done' && job.video) return { video: job.video, already: false };
    if (job.status === 'error') {
      throw new HistoryError(500, job.error || 'La exportación falló en el servidor.');
    }
  }
}
