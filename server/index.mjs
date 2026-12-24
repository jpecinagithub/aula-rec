/**
 * AulaRec — servidor propio (Oracle).
 *
 * Sin dependencias: solo la biblioteca estándar de Node >= 20.
 * Sirve la interfaz compilada (dist/) y la API del historial:
 *
 *   GET    /api/health                  estado (sin autenticación)
 *   GET    /api/session                 ¿hay sesión iniciada?
 *   POST   /api/login                   { password } -> cookie de sesión
 *   POST   /api/logout
 *   GET    /api/videos                  lista del historial
 *   POST   /api/videos                  subida en streaming (cuerpo = vídeo)
 *   POST   /api/uploads                 abre sesión de subida por trozos
 *   PUT    /api/uploads/:id/chunk       añade un trozo (?offset=recibidos)
 *   POST   /api/uploads/:id/complete    cierra la sesión -> vídeo en historial
 *   GET    /api/uploads                 grabaciones interrumpidas recuperables
 *   DELETE /api/uploads/:id             descarta una sesión interrumpida
 *   POST   /api/videos/:id/export       exportación en servidor (ffmpeg)
 *   GET    /api/exports/:jobId          estado/progreso de la exportación
 *   POST   /api/videos/:id/thumbnail    miniatura JPEG (cuerpo = imagen)
 *   GET    /api/videos/:id/file         reproducción (Range) o descarga (?download=1)
 *   GET    /api/videos/:id/thumbnail    miniatura
 *   PATCH  /api/videos/:id              { title } renombrar
 *   DELETE /api/videos/:id              borrar del historial y del disco
 *
 * Los vídeos viven en DATA_DIR/videos/<id>.mp4|webm y el índice en
 * DATA_DIR/index.json (escritura atómica). Todo el historial exige sesión:
 * es una herramienta de un solo usuario (Jon), protegida con contraseña.
 *
 * Variables de entorno:
 *   PORT                    puerto (def. 8787)
 *   HOST                    interfaz (def. 127.0.0.1; en Docker, 0.0.0.0)
 *   DATA_DIR                datos persistentes (def. ./data)
 *   STATIC_DIR              interfaz compilada (def. ./dist)
 *   AULAREC_PASSWORD        contraseña en claro (solo en el .env del servidor)
 *   AULAREC_PASSWORD_HASH   alternativa recomendada: `npm run hash-password`
 *   AULAREC_SESSION_SECRET  secreto de firma de sesión (si falta, se genera
 *                           uno persistente dentro de DATA_DIR)
 *   AULAREC_MAX_UPLOAD_BYTES  tamaño máximo por vídeo (def. 4 GiB)
 *   AULAREC_COOKIE_SECURE   "1" para forzar cookie Secure tras el proxy HTTPS
 */
import { createServer as createHttpServer } from 'node:http';
import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, statfs, unlink, writeFile, chmod } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SESSION_COOKIE = 'aularec_session';
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60; // 30 días
const VIDEO_TYPES = new Map([
  ['video/mp4', 'mp4'],
  ['video/webm', 'webm'],
]);
const STATIC_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.ico', 'image/x-icon'],
  ['.wasm', 'application/wasm'],
  ['.woff2', 'font/woff2'],
  ['.txt', 'text/plain; charset=utf-8'],
]);

function intEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function loadConfig(overrides = {}) {
  return {
    port: intEnv('PORT', 8787),
    host: process.env.HOST || '127.0.0.1',
    dataDir: path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data')),
    staticDir: path.resolve(process.env.STATIC_DIR || path.join(ROOT, 'dist')),
    password: process.env.AULAREC_PASSWORD || '',
    passwordHash: process.env.AULAREC_PASSWORD_HASH || '',
    sessionSecret: process.env.AULAREC_SESSION_SECRET || '',
    maxUploadBytes: intEnv('AULAREC_MAX_UPLOAD_BYTES', 4 * 1024 * 1024 * 1024),
    cookieSecure: process.env.AULAREC_COOKIE_SECURE === '1',
    ...overrides,
  };
}

/** Hash scrypt con formato `scrypt:N:r:p:sal:hash` (base64url).
 * Separador ':' a propósito: con '$', Docker Compose y systemd
 * interpolarían partes del hash como variables al leer el .env. */
export function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = randomBytes(16);
    scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(`scrypt:16384:8:1:${salt.toString('base64url')}:${key.toString('base64url')}`);
    });
  });
}

function verifyPasswordHash(password, stored) {
  return new Promise((resolve) => {
    const parts = String(stored).split(/[:$]/); // ':' actual; '$' de versiones previas
    if (parts.length !== 6 || parts[0] !== 'scrypt') return resolve(false);
    const [, n, r, p, saltB64, hashB64] = parts;
    const expected = Buffer.from(hashB64, 'base64url');
    scrypt(
      password,
      Buffer.from(saltB64, 'base64url'),
      expected.length,
      { N: Number(n), r: Number(r), p: Number(p), maxmem: 128 * 1024 * 1024 },
      (err, key) => resolve(!err && key.length === expected.length && timingSafeEqual(key, expected)),
    );
  });
}

function safeEqualText(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function fail(res, status, message) {
  json(res, status, { ok: false, error: message });
}

async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw Object.assign(new Error('Cuerpo demasiado grande'), { status: 413 });
    chunks.push(chunk);
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('JSON no válido'), { status: 400 });
  }
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cleanTitle(raw, fallback) {
  const t = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  return t || fallback;
}

function headerText(req, name) {
  const raw = req.headers[name];
  if (!raw) return '';
  try {
    return decodeURIComponent(String(raw));
  } catch {
    return String(raw);
  }
}

function headerNumber(req, name) {
  const n = Number(req.headers[name]);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export async function createAppServer(overrides = {}) {
  const cfg = loadConfig(overrides);
  if (!cfg.password && !cfg.passwordHash) {
    throw new Error(
      'Falta la contraseña: define AULAREC_PASSWORD_HASH (recomendado, `npm run hash-password`) o AULAREC_PASSWORD.',
    );
  }

  const videosDir = path.join(cfg.dataDir, 'videos');
  const thumbsDir = path.join(cfg.dataDir, 'thumbnails');
  const tmpDir = path.join(cfg.dataDir, 'tmp');
  const uploadsDir = path.join(cfg.dataDir, 'uploads');
  const indexPath = path.join(cfg.dataDir, 'index.json');
  await mkdir(videosDir, { recursive: true });
  await mkdir(thumbsDir, { recursive: true });
  await mkdir(tmpDir, { recursive: true });
  await mkdir(uploadsDir, { recursive: true });

  // Secreto de sesión: del entorno o generado y guardado (0600) en DATA_DIR,
  // para que las sesiones sobrevivan a reinicios sin configurar nada más.
  let sessionSecret = cfg.sessionSecret;
  if (!sessionSecret) {
    const secretPath = path.join(cfg.dataDir, '.session-secret');
    try {
      sessionSecret = (await readFile(secretPath, 'utf8')).trim();
    } catch {
      sessionSecret = randomBytes(32).toString('base64url');
      await writeFile(secretPath, sessionSecret + '\n', { mode: 0o600 });
      await chmod(secretPath, 0o600).catch(() => undefined);
    }
  }

  // — Índice del historial (en memoria + volcado atómico a disco) —
  let index = { version: 1, videos: [] };
  try {
    const parsed = JSON.parse(await readFile(indexPath, 'utf8'));
    if (parsed && Array.isArray(parsed.videos)) index = parsed;
  } catch {
    /* primer arranque: índice vacío */
  }
  let writeQueue = Promise.resolve();
  function persistIndex() {
    const snapshot = JSON.stringify(index, null, 2);
    writeQueue = writeQueue.then(async () => {
      const tmp = `${indexPath}.tmp-${process.pid}`;
      await writeFile(tmp, snapshot);
      await rename(tmp, indexPath);
    });
    return writeQueue;
  }

  // — Sesiones firmadas (sin estado en servidor) —
  function signSession() {
    const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SEC;
    const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
    const sig = createHmac('sha256', sessionSecret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }
  function hasValidSession(req) {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (!token) return false;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return false;
    const expected = createHmac('sha256', sessionSecret).update(payload).digest('base64url');
    if (!safeEqualText(sig, expected)) return false;
    try {
      const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return typeof exp === 'number' && exp > Math.floor(Date.now() / 1000);
    } catch {
      return false;
    }
  }
  function sessionCookie(req, value, maxAge) {
    const secure =
      cfg.cookieSecure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
    return [
      `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
      'Path=/',
      `Max-Age=${maxAge}`,
      'HttpOnly',
      'SameSite=Lax',
      ...(secure ? ['Secure'] : []),
    ].join('; ');
  }

  // — Límite de intentos de acceso por IP —
  const loginAttempts = new Map(); // ip -> { count, until }
  function loginBlocked(ip) {
    const rec = loginAttempts.get(ip);
    return Boolean(rec && rec.count >= 10 && rec.until > Date.now());
  }
  function noteLoginFailure(ip) {
    const now = Date.now();
    const rec = loginAttempts.get(ip);
    if (!rec || rec.until <= now) loginAttempts.set(ip, { count: 1, until: now + 15 * 60 * 1000 });
    else rec.count += 1;
  }

  function publicVideo(v) {
    return {
      id: v.id,
      title: v.title,
      kind: v.kind,
      preset: v.preset || null,
      createdAt: v.createdAt,
      durationMs: v.durationMs,
      width: v.width,
      height: v.height,
      sizeBytes: v.sizeBytes,
      container: v.container,
      filename: v.filename,
      hasThumbnail: Boolean(v.hasThumbnail),
    };
  }

  // — ffmpeg/ffprobe del servidor (miniaturas, metadatos, exportación) —
  function runTool(cmd, args, timeoutMs = 30000) {
    return new Promise((resolve) => {
      let out = '';
      let err = '';
      let child;
      try {
        child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        return resolve({ code: -1, out, err });
      }
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', () => { clearTimeout(timer); resolve({ code: -1, out, err }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    });
  }

  async function probeVideo(filePath) {
    const { code, out } = await runTool('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-show_entries', 'format=duration',
      '-of', 'json', filePath,
    ], 60000);
    if (code !== 0) return null;
    try {
      const data = JSON.parse(out);
      const stream = data.streams?.[0] || {};
      return {
        width: Number(stream.width) || 0,
        height: Number(stream.height) || 0,
        durationMs: Math.round((Number(data.format?.duration) || 0) * 1000),
      };
    } catch {
      return null;
    }
  }

  async function makeServerThumbnail(video) {
    const src = path.join(videosDir, `${video.id}.${video.container}`);
    const dst = path.join(thumbsDir, `${video.id}.jpg`);
    for (const at of ['1', '0']) {
      const { code } = await runTool('ffmpeg', [
        '-y', '-ss', at, '-i', src, '-frames:v', '1',
        '-vf', 'scale=480:-2', '-q:v', '4', dst,
      ], 60000);
      if (code === 0) {
        video.hasThumbnail = true;
        await persistIndex();
        return true;
      }
    }
    return false;
  }

  // — Sesiones de subida por trozos (grabación larga sin RAM en el navegador) —
  // Cada sesión: uploads/<id>.part (datos) + uploads/<id>.json (metadatos).
  // Si el navegador se cierra a mitad, la sesión queda recuperable 7 días.
  const uploadSessions = new Map();
  const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  async function saveSessionMeta(session) {
    await writeFile(path.join(uploadsDir, `${session.id}.json`), JSON.stringify(session, null, 2));
  }
  async function deleteSessionFiles(session) {
    uploadSessions.delete(session.id);
    await unlink(path.join(uploadsDir, `${session.id}.part`)).catch(() => undefined);
    await unlink(path.join(uploadsDir, `${session.id}.json`)).catch(() => undefined);
  }
  for (const name of await readdir(uploadsDir).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    try {
      const session = JSON.parse(await readFile(path.join(uploadsDir, name), 'utf8'));
      const part = await stat(path.join(uploadsDir, `${session.id}.part`)).catch(() => null);
      if (!part || Date.now() - Date.parse(session.updatedAt || session.createdAt) > SESSION_TTL_MS) {
        await deleteSessionFiles(session);
        continue;
      }
      session.receivedBytes = part.size; // el archivo manda
      uploadSessions.set(session.id, session);
    } catch { /* meta ilegible: se ignora */ }
  }

  function publicSession(session) {
    return {
      id: session.id,
      title: session.title,
      kind: session.kind,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      receivedBytes: session.receivedBytes,
      width: session.width,
      height: session.height,
      container: session.container,
    };
  }

  async function finalizeVideo({ id, ext, mimeType, sizeBytes, meta }) {
    const now = new Date();
    const filename = cleanTitle(meta.filename, `grabacion.${ext}`).replace(/[\\/:*?"<>|]/g, '-');
    const video = {
      id,
      title: cleanTitle(meta.title, `Grabación ${now.toLocaleString('es-ES', { timeZone: 'Europe/Madrid' })}`),
      kind: meta.kind === 'export' ? 'export' : 'recording',
      preset: cleanTitle(meta.preset, '') || null,
      createdAt: meta.createdAt || now.toISOString(),
      durationMs: Math.round(Number(meta.durationMs) || 0),
      width: Math.round(Number(meta.width) || 0),
      height: Math.round(Number(meta.height) || 0),
      sizeBytes,
      container: ext,
      mimeType,
      filename: filename.toLowerCase().endsWith(`.${ext}`) ? filename : `${filename}.${ext}`,
      hasThumbnail: false,
    };
    if (!video.durationMs || !video.width || !video.height) {
      const probed = await probeVideo(path.join(videosDir, `${id}.${ext}`));
      if (probed) {
        video.durationMs = video.durationMs || probed.durationMs;
        video.width = video.width || probed.width;
        video.height = video.height || probed.height;
      }
    }
    index.videos.unshift(video);
    await persistIndex();
    await makeServerThumbnail(video).catch(() => false);
    return video;
  }

  async function handleCreateUpload(req, res) {
    const body = await readJsonBody(req);
    const mimeType = String(body.mimeType || 'video/mp4').split(';')[0].trim().toLowerCase();
    const ext = VIDEO_TYPES.get(mimeType);
    if (!ext) return fail(res, 415, 'Solo se aceptan vídeos MP4 o WebM.');
    const now = new Date();
    const session = {
      id: randomUUID(),
      title: cleanTitle(body.title, `Grabación ${now.toLocaleString('es-ES', { timeZone: 'Europe/Madrid' })}`),
      kind: body.kind === 'export' ? 'export' : 'recording',
      preset: cleanTitle(body.preset, '') || null,
      filename: cleanTitle(body.filename, `grabacion.${ext}`),
      width: Math.round(Number(body.width) || 0),
      height: Math.round(Number(body.height) || 0),
      container: ext,
      mimeType,
      receivedBytes: 0,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    await writeFile(path.join(uploadsDir, `${session.id}.part`), '');
    uploadSessions.set(session.id, session);
    await saveSessionMeta(session);
    return json(res, 201, { ok: true, upload: publicSession(session) });
  }

  async function handleUploadChunk(req, res, session, url) {
    const offset = Number(url.searchParams.get('offset'));
    if (!Number.isFinite(offset) || offset !== session.receivedBytes) {
      req.resume();
      return json(res, 409, {
        ok: false,
        error: 'El trozo no encaja con lo recibido; reanuda desde el offset indicado.',
        receivedBytes: session.receivedBytes,
      });
    }
    // Primero a un temporal: si la red se corta a mitad de trozo, el archivo
    // principal no queda corrupto y el cliente reintenta el mismo trozo.
    const tmpPath = path.join(tmpDir, `${session.id}.chunk-${process.pid}`);
    let received = 0;
    const counter = async function* (source) {
      for await (const chunk of source) {
        received += chunk.length;
        if (session.receivedBytes + received > cfg.maxUploadBytes) {
          throw Object.assign(new Error('El vídeo supera el tamaño máximo permitido en el servidor.'), { status: 413 });
        }
        yield chunk;
      }
    };
    try {
      await pipeline(counter(req), createWriteStream(tmpPath));
      await pipeline(
        createReadStream(tmpPath),
        createWriteStream(path.join(uploadsDir, `${session.id}.part`), { flags: 'a' }),
      );
    } catch (e) {
      await unlink(tmpPath).catch(() => undefined);
      return fail(res, e.status || 400, e.status ? e.message : 'El trozo se interrumpió; reinténtalo.');
    }
    await unlink(tmpPath).catch(() => undefined);
    session.receivedBytes += received;
    session.updatedAt = new Date().toISOString();
    await saveSessionMeta(session);
    return json(res, 200, { ok: true, receivedBytes: session.receivedBytes });
  }

  async function handleCompleteUpload(req, res, session) {
    const body = await readJsonBody(req).catch(() => ({}));
    if (session.receivedBytes === 0) return fail(res, 400, 'No se recibió ningún dato de vídeo.');
    await rename(
      path.join(uploadsDir, `${session.id}.part`),
      path.join(videosDir, `${session.id}.${session.container}`),
    );
    uploadSessions.delete(session.id);
    await unlink(path.join(uploadsDir, `${session.id}.json`)).catch(() => undefined);
    const video = await finalizeVideo({
      id: session.id,
      ext: session.container,
      mimeType: session.mimeType,
      sizeBytes: session.receivedBytes,
      meta: {
        ...session,
        title: body.title || session.title,
        durationMs: body.durationMs,
        width: body.width || session.width,
        height: body.height || session.height,
      },
    });
    return json(res, 201, { ok: true, video: publicVideo(video) });
  }

  // — Exportación en el servidor (ffmpeg): el navegador no carga el vídeo —
  const exportJobs = new Map();
  let exportRunning = false;
  const exportQueue = [];
  const CRF = { mp4: { high: 18, medium: 23, low: 28 }, webm: { high: 28, medium: 33, low: 40 } };

  function nextExportJob() {
    exportRunning = false;
    const next = exportQueue.shift();
    if (next) runExportJob(next);
  }

  function runExportJob(job) {
    exportRunning = true;
    const { source, preset, trimStartSec, trimEndSec } = job;
    const outExt = preset.container;
    const tmpOut = path.join(tmpDir, `${job.id}.export.${outExt}`);
    const dur = Math.max(0.1, trimEndSec - trimStartSec);
    const vf =
      `scale=${preset.width}:${preset.height}:force_original_aspect_ratio=decrease,` +
      `pad=${preset.width}:${preset.height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`;
    const args = [
      '-y', '-ss', trimStartSec.toFixed(3),
      '-i', path.join(videosDir, `${source.id}.${source.container}`),
      '-t', dur.toFixed(3), '-vf', vf, '-r', String(preset.fps),
    ];
    if (outExt === 'mp4') {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(CRF.mp4[preset.quality]),
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart');
    } else {
      args.push('-c:v', 'libvpx-vp9', '-crf', String(CRF.webm[preset.quality]), '-b:v', '0',
        '-c:a', 'libopus', '-b:a', '128k');
    }
    args.push('-progress', 'pipe:1', '-nostats', tmpOut);
    job.status = 'running';
    let child;
    try {
      child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      job.status = 'error';
      job.error = 'ffmpeg no está disponible en el servidor.';
      nextExportJob();
      return;
    }
    let errTail = '';
    child.stdout.on('data', (d) => {
      const m = /out_time_ms=(\d+)/.exec(String(d));
      if (m) job.progress = Math.min(0.99, Number(m[1]) / 1e6 / dur);
    });
    child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-2000); });
    child.on('error', () => {
      job.status = 'error';
      job.error = 'ffmpeg no está disponible en el servidor.';
      nextExportJob();
    });
    child.on('close', async (code) => {
      try {
        if (code !== 0) throw new Error(errTail || `ffmpeg terminó con código ${code}`);
        const info = await stat(tmpOut);
        const id = randomUUID();
        await rename(tmpOut, path.join(videosDir, `${id}.${outExt}`));
        const video = await finalizeVideo({
          id,
          ext: outExt,
          mimeType: outExt === 'mp4' ? 'video/mp4' : 'video/webm',
          sizeBytes: info.size,
          meta: {
            title: job.title,
            kind: 'export',
            preset: preset.name,
            filename: job.filename,
            durationMs: Math.round(dur * 1000),
            width: preset.width,
            height: preset.height,
          },
        });
        job.video = publicVideo(video);
        job.progress = 1;
        job.status = 'done';
      } catch (e) {
        console.error('[AulaRec] exportación falló:', e.message);
        job.status = 'error';
        job.error = 'La conversión del vídeo falló en el servidor.';
        await unlink(tmpOut).catch(() => undefined);
      } finally {
        nextExportJob();
      }
    });
  }

  async function handleExport(req, res, source) {
    const body = await readJsonBody(req);
    const p = body.preset || {};
    const preset = {
      id: cleanTitle(p.id, 'custom'),
      name: cleanTitle(p.name, 'Personalizada'),
      width: Math.min(3840, Math.max(0, Math.round(Number(p.width) || 0))),
      height: Math.min(3840, Math.max(0, Math.round(Number(p.height) || 0))),
      fps: [24, 30, 60].includes(Number(p.fps)) ? Number(p.fps) : 30,
      quality: ['high', 'medium', 'low'].includes(p.quality) ? p.quality : 'high',
      container: p.container === 'webm' ? 'webm' : 'mp4',
    };
    if (preset.width < 160 || preset.height < 160) {
      return fail(res, 400, 'Preset de exportación no válido.');
    }
    const durationSec = (source.durationMs || 0) / 1000;
    const trimStartSec = Math.max(0, Number(body.trimStartSec) || 0);
    const trimEndSec = Math.min(
      durationSec || Number(body.trimEndSec) || 0,
      Number(body.trimEndSec) || durationSec,
    );
    const needsProcessing =
      source.container !== preset.container ||
      source.width !== preset.width ||
      source.height !== preset.height ||
      trimStartSec > 0.05 ||
      (durationSec > 0 && trimEndSec < durationSec - 0.05);
    if (!needsProcessing) {
      return json(res, 200, { ok: true, already: true, video: publicVideo(source) });
    }
    const job = {
      id: randomUUID(),
      status: 'queued',
      progress: 0,
      source,
      preset,
      trimStartSec,
      trimEndSec: trimEndSec > trimStartSec ? trimEndSec : trimStartSec + 0.1,
      title: cleanTitle(body.title, `Exportación ${preset.name}`),
      filename: cleanTitle(body.filename, `grabacion.${preset.container}`),
      video: null,
      error: null,
    };
    exportJobs.set(job.id, job);
    if (exportRunning) exportQueue.push(job);
    else runExportJob(job);
    return json(res, 202, { ok: true, jobId: job.id, status: job.status });
  }

  async function handleUpload(req, res) {
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const ext = VIDEO_TYPES.get(contentType);
    if (!ext) return fail(res, 415, 'Solo se aceptan vídeos MP4 o WebM.');
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > cfg.maxUploadBytes) {
      return fail(res, 413, 'El vídeo supera el tamaño máximo permitido en el servidor.');
    }

    const id = randomUUID();
    const tmpPath = path.join(tmpDir, `${id}.part`);
    let received = 0;
    const counter = async function* (source) {
      for await (const chunk of source) {
        received += chunk.length;
        if (received > cfg.maxUploadBytes) {
          throw Object.assign(new Error('El vídeo supera el tamaño máximo permitido en el servidor.'), {
            status: 413,
          });
        }
        yield chunk;
      }
    };
    try {
      await pipeline(counter(req), createWriteStream(tmpPath, { flags: 'wx' }));
    } catch (e) {
      await unlink(tmpPath).catch(() => undefined);
      return fail(res, e.status || 400, e.status ? e.message : 'La subida se interrumpió.');
    }
    if (received === 0) {
      await unlink(tmpPath).catch(() => undefined);
      return fail(res, 400, 'No se recibió ningún dato de vídeo.');
    }

    await rename(tmpPath, path.join(videosDir, `${id}.${ext}`));
    const video = await finalizeVideo({
      id,
      ext,
      mimeType: contentType,
      sizeBytes: received,
      meta: {
        title: headerText(req, 'x-aularec-title'),
        kind: headerText(req, 'x-aularec-kind'),
        preset: headerText(req, 'x-aularec-preset'),
        filename: headerText(req, 'x-aularec-filename'),
        durationMs: headerNumber(req, 'x-aularec-duration-ms'),
        width: headerNumber(req, 'x-aularec-width'),
        height: headerNumber(req, 'x-aularec-height'),
      },
    });
    return json(res, 201, { ok: true, video: publicVideo(video) });
  }

  async function handleThumbnailUpload(req, res, video) {
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'image/jpeg' && contentType !== 'image/png') {
      return fail(res, 415, 'La miniatura debe ser JPEG o PNG.');
    }
    const tmpPath = path.join(tmpDir, `${video.id}.thumb.part`);
    let received = 0;
    const counter = async function* (source) {
      for await (const chunk of source) {
        received += chunk.length;
        if (received > 2 * 1024 * 1024) {
          throw Object.assign(new Error('Miniatura demasiado grande.'), { status: 413 });
        }
        yield chunk;
      }
    };
    try {
      await pipeline(counter(req), createWriteStream(tmpPath));
    } catch (e) {
      await unlink(tmpPath).catch(() => undefined);
      return fail(res, e.status || 400, e.message || 'La subida se interrumpió.');
    }
    await rename(tmpPath, path.join(thumbsDir, `${video.id}.jpg`));
    video.hasThumbnail = true;
    await persistIndex();
    return json(res, 200, { ok: true });
  }

  async function serveVideoFile(req, res, video, download) {
    const filePath = path.join(videosDir, `${video.id}.${video.container}`);
    let info;
    try {
      info = await stat(filePath);
    } catch {
      return fail(res, 404, 'El archivo de vídeo ya no está en el servidor.');
    }
    const headers = {
      'Content-Type': video.mimeType || `video/${video.container}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(video.filename)}`,
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : 0;
      let end = range[2] ? Number(range[2]) : info.size - 1;
      if (!range[1]) {
        // Sufijo: últimos N bytes.
        start = Math.max(0, info.size - Number(range[2]));
        end = info.size - 1;
      }
      if (start > end || start >= info.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${info.size}` });
        return res.end();
      }
      end = Math.min(end, info.size - 1);
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${info.size}`,
        'Content-Length': end - start + 1,
      });
      if (req.method === 'HEAD') return res.end();
      return pipeline(createReadStream(filePath, { start, end }), res).catch(() => undefined);
    }
    res.writeHead(200, { ...headers, 'Content-Length': info.size });
    if (req.method === 'HEAD') return res.end();
    return pipeline(createReadStream(filePath), res).catch(() => undefined);
  }

  async function serveStatic(req, res, pathname) {
    let rel;
    try {
      rel = decodeURIComponent(pathname).replace(/^\/+/, '');
    } catch {
      return fail(res, 400, 'Ruta no válida.');
    }
    if (rel === '') rel = 'index.html';
    const filePath = path.normalize(path.join(cfg.staticDir, rel));
    if (!filePath.startsWith(cfg.staticDir + path.sep) && filePath !== cfg.staticDir) {
      return fail(res, 403, 'Ruta no permitida.');
    }
    let info = await stat(filePath).catch(() => null);
    let target = filePath;
    if (!info || !info.isFile()) {
      // SPA: cualquier ruta sin extensión devuelve la interfaz.
      if (path.extname(rel)) return fail(res, 404, 'No encontrado.');
      target = path.join(cfg.staticDir, 'index.html');
      info = await stat(target).catch(() => null);
      if (!info) return fail(res, 404, 'La interfaz aún no está compilada (falta dist/).');
    }
    const ext = path.extname(target).toLowerCase();
    const immutable = target.includes(`${path.sep}assets${path.sep}`);
    res.writeHead(200, {
      'Content-Type': STATIC_TYPES.get(ext) || 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });
    if (req.method === 'HEAD') return res.end();
    return pipeline(createReadStream(target), res).catch(() => undefined);
  }

  const server = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = url.pathname;
      const method = req.method || 'GET';

      if (!pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') return fail(res, 405, 'Método no permitido.');
        return await serveStatic(req, res, pathname);
      }

      // Protección CSRF sencilla: las mutaciones exigen cabecera propia,
      // que un formulario de otro origen no puede añadir.
      const isMutation = method !== 'GET' && method !== 'HEAD';
      if (isMutation && req.headers['x-aularec'] !== '1') {
        return fail(res, 403, 'Petición no válida.');
      }

      if (pathname === '/api/health' && method === 'GET') {
        return json(res, 200, { ok: true, app: 'aula-rec', videos: index.videos.length });
      }

      if (pathname === '/api/session' && method === 'GET') {
        return json(res, 200, { ok: true, authenticated: hasValidSession(req) });
      }

      if (pathname === '/api/login' && method === 'POST') {
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        if (loginBlocked(ip)) {
          return fail(res, 429, 'Demasiados intentos. Espera unos minutos y vuelve a intentarlo.');
        }
        const body = await readJsonBody(req);
        const password = String(body.password || '');
        const ok = cfg.passwordHash
          ? await verifyPasswordHash(password, cfg.passwordHash)
          : password.length > 0 && safeEqualText(password, cfg.password);
        if (!ok) {
          noteLoginFailure(ip);
          await new Promise((r) => setTimeout(r, 600)); // frena la fuerza bruta
          return fail(res, 401, 'Contraseña incorrecta.');
        }
        loginAttempts.delete(ip);
        return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, signSession(), SESSION_MAX_AGE_SEC) });
      }

      if (pathname === '/api/logout' && method === 'POST') {
        return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
      }

      // A partir de aquí, todo exige sesión.
      if (!hasValidSession(req)) return fail(res, 401, 'Inicia sesión para ver tu historial.');

      if (pathname === '/api/videos' && method === 'GET') {
        let diskFreeBytes = null;
        try {
          const fsInfo = await statfs(cfg.dataDir);
          diskFreeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize);
        } catch {
          /* sin dato de disco */
        }
        return json(res, 200, {
          ok: true,
          videos: index.videos.map(publicVideo),
          totalBytes: index.videos.reduce((sum, v) => sum + (v.sizeBytes || 0), 0),
          diskFreeBytes,
          maxUploadBytes: cfg.maxUploadBytes,
        });
      }

      if (pathname === '/api/videos' && method === 'POST') {
        return await handleUpload(req, res);
      }

      if (pathname === '/api/uploads' && method === 'GET') {
        const uploads = [...uploadSessions.values()]
          .filter((u) => u.receivedBytes > 0)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .map(publicSession);
        return json(res, 200, { ok: true, uploads });
      }
      if (pathname === '/api/uploads' && method === 'POST') {
        return await handleCreateUpload(req, res);
      }
      const uploadMatch = /^\/api\/uploads\/([0-9a-f-]{36})(\/chunk|\/complete)?$/i.exec(pathname);
      if (uploadMatch) {
        const session = uploadSessions.get(uploadMatch[1]);
        if (!session) return fail(res, 404, 'Esa sesión de subida ya no existe.');
        const sub = uploadMatch[2] || '';
        if (sub === '/chunk' && method === 'PUT') return await handleUploadChunk(req, res, session, url);
        if (sub === '/complete' && method === 'POST') return await handleCompleteUpload(req, res, session);
        if (sub === '' && method === 'DELETE') {
          await deleteSessionFiles(session);
          return json(res, 200, { ok: true });
        }
      }
      const exportMatch = /^\/api\/exports\/([0-9a-f-]{36})$/i.exec(pathname);
      if (exportMatch && method === 'GET') {
        const job = exportJobs.get(exportMatch[1]);
        if (!job) return fail(res, 404, 'Esa exportación ya no existe.');
        return json(res, 200, {
          ok: true, status: job.status, progress: job.progress,
          video: job.video, error: job.error,
        });
      }

      const match = /^\/api\/videos\/([0-9a-f-]{36})(\/file|\/thumbnail|\/export)?$/i.exec(pathname);
      if (match) {
        const video = index.videos.find((v) => v.id === match[1]);
        if (!video) return fail(res, 404, 'Ese vídeo ya no está en el historial.');
        const sub = match[2] || '';

        if (sub === '/file' && (method === 'GET' || method === 'HEAD')) {
          return await serveVideoFile(req, res, video, url.searchParams.get('download') === '1');
        }
        if (sub === '/thumbnail' && method === 'POST') {
          return await handleThumbnailUpload(req, res, video);
        }
        if (sub === '/thumbnail' && method === 'GET') {
          const thumbPath = path.join(thumbsDir, `${video.id}.jpg`);
          const info = await stat(thumbPath).catch(() => null);
          if (!info) return fail(res, 404, 'Sin miniatura.');
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': info.size,
            'Cache-Control': 'private, max-age=86400',
          });
          return pipeline(createReadStream(thumbPath), res).catch(() => undefined);
        }
        if (sub === '/export' && method === 'POST') {
          return await handleExport(req, res, video);
        }
        if (sub === '' && method === 'PATCH') {
          const body = await readJsonBody(req);
          video.title = cleanTitle(body.title, video.title);
          await persistIndex();
          return json(res, 200, { ok: true, video: publicVideo(video) });
        }
        if (sub === '' && method === 'DELETE') {
          index.videos = index.videos.filter((v) => v.id !== video.id);
          await persistIndex();
          await unlink(path.join(videosDir, `${video.id}.${video.container}`)).catch(() => undefined);
          await unlink(path.join(thumbsDir, `${video.id}.jpg`)).catch(() => undefined);
          return json(res, 200, { ok: true });
        }
      }

      return fail(res, 404, 'Ruta no encontrada.');
    } catch (e) {
      if (!res.headersSent) fail(res, e.status || 500, e.status ? e.message : 'Error interno del servidor.');
      else res.end();
      if (!e.status) console.error('[AulaRec] error:', e);
    }
  });

  server.headersTimeout = 60 * 1000;
  // Subidas largas: sin timeout de petición (el proxy pone el suyo).
  server.requestTimeout = 0;
  return { server, config: cfg };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { server, config } = await createAppServer();
  server.listen(config.port, config.host, () => {
    console.log(`[AulaRec] escuchando en http://${config.host}:${config.port}`);
    console.log(`[AulaRec] datos en ${config.dataDir} · interfaz en ${config.staticDir}`);
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}
