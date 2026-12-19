import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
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
    maxUploadBytes: 1024 * 1024,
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

  it('sirve la interfaz y no deja salir de dist/', async () => {
    const home = await fetch(`${base}/`);
    assert.match(await home.text(), /AulaRec/);
    const escape = await fetch(`${base}/..%2fserver%2findex.mjs`);
    assert.notEqual(escape.status, 200);
  });
});
