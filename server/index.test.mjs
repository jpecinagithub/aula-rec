import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createAppServer, hashPassword } from './index.mjs';

let base;
let server;
let cookie = '';

const mut = (extra = {}) => ({ 'X-AulaRec': '1', Cookie: cookie, ...extra });

before(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aula-rec-test-'));
  const staticDir = path.join(root, 'dist');
  await mkdir(staticDir, { recursive: true });
  await writeFile(path.join(staticDir, 'index.html'), '<h1>AulaRec</h1>');
  const app = await createAppServer({
    dataDir: path.join(root, 'data'),
    staticDir,
    password: '',
    passwordHash: await hashPassword('secreto-de-prueba'),
    sessionSecret: 'secreto-de-sesion-de-prueba',
    maxUploadBytes: 16 * 1024 * 1024,
  });
  server = app.server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

describe('servidor AulaRec (historial)', () => {
  it('health responde sin sesión y la lista exige sesión', async () => {
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const list = await fetch(`${base}/api/videos`);
    assert.equal(list.status, 401);
  });

  it('rechaza contraseña incorrecta y acepta la correcta', async () => {
    const bad = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: mut({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ password: 'no-es' }),
    });
    assert.equal(bad.status, 401);

    const good = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: mut({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ password: 'secreto-de-prueba' }),
    });
    assert.equal(good.status, 200);
    cookie = (good.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookie, /^aularec_session=/);
  });

  it('sube un vídeo, lo lista, lo reproduce por rangos y lo descarga', async () => {
    const payload = Buffer.alloc(5000, 7);
    const up = await fetch(`${base}/api/videos`, {
      method: 'POST',
      headers: mut({
        'Content-Type': 'video/mp4',
        'X-AulaRec-Title': encodeURIComponent('Clase de prueba'),
        'X-AulaRec-Kind': 'recording',
        'X-AulaRec-Duration-Ms': '61000',
        'X-AulaRec-Width': '1920',
        'X-AulaRec-Height': '1080',
        'X-AulaRec-Filename': 'grabacion-prueba.mp4',
      }),
      body: payload,
    });
    assert.equal(up.status, 201);
    const { video } = await up.json();
    assert.equal(video.title, 'Clase de prueba');
    assert.equal(video.sizeBytes, 5000);

    const list = await (await fetch(`${base}/api/videos`, { headers: { Cookie: cookie } })).json();
    assert.equal(list.videos.length, 1);
    assert.equal(list.totalBytes, 5000);

    const ranged = await fetch(`${base}/api/videos/${video.id}/file`, {
      headers: { Cookie: cookie, Range: 'bytes=100-199' },
    });
    assert.equal(ranged.status, 206);
    assert.equal((await ranged.arrayBuffer()).byteLength, 100);

    const download = await fetch(`${base}/api/videos/${video.id}/file?download=1`, {
      headers: { Cookie: cookie },
    });
    assert.match(download.headers.get('content-disposition') || '', /attachment/);
    assert.equal((await download.arrayBuffer()).byteLength, 5000);

    // Miniatura + renombrar + borrar
    const thumb = await fetch(`${base}/api/videos/${video.id}/thumbnail`, {
      method: 'POST',
      headers: mut({ 'Content-Type': 'image/jpeg' }),
      body: Buffer.alloc(100, 3),
    });
    assert.equal(thumb.status, 200);

    const renamed = await fetch(`${base}/api/videos/${video.id}`, {
      method: 'PATCH',
      headers: mut({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ title: 'Clase renombrada' }),
    });
    assert.equal((await renamed.json()).video.title, 'Clase renombrada');

    const del = await fetch(`${base}/api/videos/${video.id}`, { method: 'DELETE', headers: mut() });
    assert.equal(del.status, 200);
    const after = await (await fetch(`${base}/api/videos`, { headers: { Cookie: cookie } })).json();
    assert.equal(after.videos.length, 0);
  });

  it('rechaza tipos no vídeo y mutaciones sin cabecera propia', async () => {
    const wrongType = await fetch(`${base}/api/videos`, {
      method: 'POST',
      headers: mut({ 'Content-Type': 'text/plain' }),
      body: 'hola',
    });
    assert.equal(wrongType.status, 415);

    const noHeader = await fetch(`${base}/api/videos`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'video/mp4' },
      body: Buffer.alloc(10),
    });
    assert.equal(noHeader.status, 403);
  });

  it('subida por trozos: offset, reintento, completar y exportar en servidor', async () => {
    // Vídeo real de 2 s generado con ffmpeg (como una grabación corta).
    const dir = await mkdtemp(path.join(os.tmpdir(), 'aula-rec-video-'));
    const file = path.join(dir, 'clase.mp4');
    await promisify(execFile)('ffmpeg', [
      '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file,
    ]);
    const bytes = await readFile(file);

    const created = await fetch(`${base}/api/uploads`, {
      method: 'POST',
      headers: mut({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        title: 'Grabación larga por trozos', kind: 'recording',
        mimeType: 'video/mp4', width: 640, height: 360, filename: 'larga.mp4',
      }),
    });
    assert.equal(created.status, 201);
    const { upload } = await created.json();

    // Trozo con offset erróneo: 409 con el offset correcto.
    const third = Math.ceil(bytes.length / 3);
    const wrong = await fetch(`${base}/api/uploads/${upload.id}/chunk?offset=999`, {
      method: 'PUT', headers: mut({ 'Content-Type': 'application/octet-stream' }),
      body: bytes.subarray(0, third),
    });
    assert.equal(wrong.status, 409);
    assert.equal((await wrong.json()).receivedBytes, 0);

    let offset = 0;
    for (let i = 0; i < 3; i++) {
      const chunk = bytes.subarray(i * third, Math.min(bytes.length, (i + 1) * third));
      const res = await fetch(`${base}/api/uploads/${upload.id}/chunk?offset=${offset}`, {
        method: 'PUT', headers: mut({ 'Content-Type': 'application/octet-stream' }), body: chunk,
      });
      assert.equal(res.status, 200);
      offset = (await res.json()).receivedBytes;
    }
    assert.equal(offset, bytes.length);

    const completed = await fetch(`${base}/api/uploads/${upload.id}/complete`, {
      method: 'POST', headers: mut({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ durationMs: 2000, width: 640, height: 360 }),
    });
    assert.equal(completed.status, 201);
    const { video } = await completed.json();
    assert.equal(video.sizeBytes, bytes.length);
    assert.equal(video.hasThumbnail, true); // miniatura generada en el servidor

    // Descarga idéntica a lo subido por trozos.
    const dl = await fetch(`${base}/api/videos/${video.id}/file?download=1`, {
      headers: { Cookie: cookie },
    });
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), bytes);

    // Exportación en el servidor a otro tamaño.
    const exp = await fetch(`${base}/api/videos/${video.id}/export`, {
      method: 'POST', headers: mut({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        preset: { id: 'ligero', name: 'Ligero', width: 320, height: 180, fps: 30, quality: 'low', container: 'mp4' },
        trimStartSec: 0, trimEndSec: 2, title: 'Exportación ligera', filename: 'ligera.mp4',
      }),
    });
    assert.equal(exp.status, 202);
    const { jobId } = await exp.json();
    let job;
    for (let i = 0; i < 60; i++) {
      job = await (await fetch(`${base}/api/exports/${jobId}`, { headers: { Cookie: cookie } })).json();
      if (job.status === 'done' || job.status === 'error') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(job.status, 'done', job.error || '');
    assert.equal(job.video.width, 320);
    assert.equal(job.video.kind, 'export');

    // Exportar con el mismo preset no duplica: devuelve el original.
    const same = await fetch(`${base}/api/videos/${video.id}/export`, {
      method: 'POST', headers: mut({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        preset: { id: 'orig', name: 'Original', width: 640, height: 360, fps: 30, quality: 'high', container: 'mp4' },
        trimStartSec: 0, trimEndSec: 2,
      }),
    });
    assert.equal((await same.json()).already, true);
  });

  it('una grabación interrumpida queda listada y se puede recuperar o descartar', async () => {
    const created = await fetch(`${base}/api/uploads`, {
      method: 'POST', headers: mut({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ title: 'Interrumpida', mimeType: 'video/webm', width: 1280, height: 720 }),
    });
    const { upload } = await created.json();
    await fetch(`${base}/api/uploads/${upload.id}/chunk?offset=0`, {
      method: 'PUT', headers: mut({ 'Content-Type': 'application/octet-stream' }),
      body: Buffer.alloc(2048, 5),
    });
    const list = await (await fetch(`${base}/api/uploads`, { headers: { Cookie: cookie } })).json();
    assert.equal(list.uploads.length, 1);
    assert.equal(list.uploads[0].receivedBytes, 2048);

    const del = await fetch(`${base}/api/uploads/${upload.id}`, { method: 'DELETE', headers: mut() });
    assert.equal(del.status, 200);
    const after = await (await fetch(`${base}/api/uploads`, { headers: { Cookie: cookie } })).json();
    assert.equal(after.uploads.length, 0);
  });

  it('sirve la interfaz y no deja salir de dist/', async () => {
    const home = await fetch(`${base}/`);
    assert.match(await home.text(), /AulaRec/);
    const escape = await fetch(`${base}/..%2fserver%2findex.mjs`);
    assert.notEqual(escape.status, 200);
  });
});
