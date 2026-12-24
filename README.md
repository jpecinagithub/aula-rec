# AulaRec — Graba tus explicaciones

Web app profesional de **grabación de pantalla** para profesores, formadores, creadores de
tutoriales y creadores de contenido para YouTube. La captura, composición, procesamiento y
exportación ocurren **localmente en el navegador**; al terminar, cada grabación y cada
exportación se guardan automáticamente en el **historial privado de tu servidor** (Oracle),
desde donde puedes verlas y descargarlas cuando quieras. Acceso con contraseña: es una
herramienta de un solo usuario.

Interfaz exclusivamente en **español**.

## Flujo

**Grabar → Revisar → Exportar**

1. **Nueva grabación** → asistente de preparación en 3 pasos: Pantalla, Cámara, Micrófono
   (verificación visual de todo antes de grabar; la grabación nunca empieza sola).
2. Selección de fuente (pantalla completa / ventana / pestaña) y modo **toda la pantalla** o
   **zona personalizada** (drag & drop, mover, redimensionar, dimensiones visibles).
3. Configuración previa en dos columnas con **vista previa en vivo** del resultado final:
   webcam circular superpuesta (4 esquinas, tamaño, ocultar), micrófono con medidor de nivel,
   resolución, FPS y calidad. Opción destacada **«Optimizar para YouTube»**.
4. Cuenta atrás 3-2-1 → **GRABANDO**. Barra flotante con pausa / reanudar / finalizar y
   cronómetro de tiempo realmente grabado.
5. Al finalizar: **«Tu vídeo está listo»** con reproductor, duración, resolución, formato y
   tamaño.
6. Recorte básico (inicio / final) y **exportación**: YouTube 1080p / 720p, Ligero 480p,
   Shorts 9:16, Cuadrado 1:1 y configuración personalizada. MP4 cuando es posible, WebM como
   alternativa. Descarga directa con nombre `grabacion-AAAA-MM-DD-HHMM.mp4`.
7. **Historial**: la grabación original se sube a tu servidor en cuanto finaliza (con
   progreso visible y reintento si falla) y cada exportación distinta también. En
   **Historial** ves miniatura, fecha, duración, resolución y tamaño; puedes reproducir,
   descargar, renombrar, buscar y borrar cada vídeo.

## Instalación

```bash
npm install
```

## Desarrollo

```bash
npm run dev      # interfaz con HMR (proxy /api -> 127.0.0.1:8787)
AULAREC_PASSWORD=prueba npm start   # servidor + historial en :8787 (tras npm run build)
npm test         # tests unitarios (vitest)
npm run test:server  # tests del servidor/historial (node --test)
npm run lint     # oxlint
```

## Build

```bash
npm run build    # tsc + vite build → dist/
npm run preview  # previsualizar la build de producción
```

## Despliegue en tu servidor Oracle

La app ya no depende de Vercel: un servidor Node propio (sin dependencias,
`server/index.mjs`) sirve la interfaz compilada y la API del historial.
Escucha solo en `127.0.0.1:8787`; el HTTPS lo pone tu proxy inverso
(**imprescindible**: el navegador solo permite capturar pantalla/cámara/
micrófono en contexto seguro `https://`).

### Opción recomendada: Docker

```bash
git clone https://github.com/jpecinagithub/aula-rec.git
cd aula-rec
./deploy/install-oracle.sh
```

El instalador pide tu contraseña (la guarda solo como hash scrypt en `.env`,
permisos 600), construye la imagen (vale para x86_64 y para el ARM64 de
Oracle), levanta el contenedor con el historial en `./data` y comprueba
`/api/health`. Volver a ejecutarlo actualiza la app conservando historial y
contraseña.

Después añade AulaRec a tu proxy inverso, por ejemplo como ruta de tu dominio
actual → `https://jpecina.duckdns.org/aula-rec/` (bloque listo en
`deploy/nginx-aula-rec.conf`; alternativa Caddy en `deploy/Caddyfile.example`).
La interfaz usa rutas relativas, así que funciona igual en la raíz de un
subdominio que bajo `/aula-rec/` sin recompilar.

### Alternativa: systemd + Node

Sin Docker: Node ≥ 20 en el host, `npm ci && npm run build`, `.env` con
`npm run hash-password` y la unidad de `deploy/aula-rec.service`
(instrucciones dentro del archivo).

### Datos, límites y copias

- Historial en `data/videos/` + índice `data/index.json` (con Docker, volumen
  `./data`). Borrar desde la interfaz borra también el archivo del disco.
- **Grabaciones largas**: la grabación se sube por trozos a tu servidor
  mientras grabas (sesiones en `data/uploads/`), sin acumularse en la RAM
  del navegador; la vista previa y la exportación (ffmpeg en el servidor)
  tampoco cargan el vídeo en la pestaña. Si la pestaña se cierra a mitad,
  la grabación interrumpida se puede recuperar desde el historial (7 días).
- Bitrates pensados para una hora: 1080p alta ≈ 8 Mbps (~3,6 GB/hora),
  media ≈ 5 Mbps, ligera ≈ 2,5 Mbps.
- Tamaño máximo por vídeo: 4 GiB por defecto
  (`AULAREC_MAX_UPLOAD_BYTES` en `.env`; en producción, 8 GiB).
- Copia de seguridad: `./scripts/backup.sh [destino]` (tar.gz del historial).
- Variables: ver `.env.example`. Sin contraseña configurada, el servidor se
  niega a arrancar: el historial nunca queda abierto.

## Arquitectura

```
server/             # servidor propio Node (sin dependencias): estáticos + API historial
deploy/             # instalador Oracle, nginx/Caddy, systemd
src/
├── lib/            # format.ts (utilidades puras), analytics.ts (eventos de producto)
├── services/       # lógica sin React
│   ├── browserSupport.ts   # detección de getDisplayMedia/getUserMedia/MediaRecorder/captureStream
│   ├── screenCapture.ts    # getDisplayMedia + stopStream
│   ├── camera.ts           # getUserMedia (vídeo)
│   ├── audio.ts            # VoiceMixer: micrófono + audio del sistema vía Web Audio API
│   ├── compositor.ts       # CanvasCompositor: dibuja pantalla recortada + webcam circular
│   ├── recorder.ts         # MediaRecorder, detección de codecs, chunks periódicos
│   └── exporter.ts         # descarga directa o ffmpeg.wasm (lazy) para convertir/recortar/reescalar
├── hooks/          # useBrowserSupport, useScreenCapture, useCamera, useMicrophone,
│                   # useCompositor, useRecorder
├── studio/
│   ├── types.ts            # estados, presets, tipos centrales
│   └── StudioContext.tsx   # máquina de estados: idle → permissions → setup → countdown →
│                           # recording ⇄ paused → processing → preview → exporting → completed (+ error)
└── components/     # Home, wizard (3 pasos), CropSelector, SetupRecorder, RecordingView,
                    # ResultScreen (+ SimpleTrimmer, ExportPanel), PrivacyModal, ...
```

### Pipeline de grabación

```
getDisplayMedia() ─┐
                   ├→ <video> pantalla ─┐
getUserMedia() ────┘  (recorte por Canvas) │
                                          ├→ CanvasCompositor (rAF) → canvas.captureStream(30)
getUserMedia() ─→ VoiceMixer (Web Audio) ─┘         + pistas de audio ─→ MediaRecorder (chunks/5s)
```

El vídeo ya sale **compuesto durante la grabación**: no hay renderizado posterior para el
caso básico. `ffmpeg.wasm` solo se carga (lazy, desde CDN) cuando la exportación necesita
convertir formato, reescalar o aplicar recorte.

### PWA

`manifest.webmanifest` + iconos PNG (192/512/maskable, generados con
`node scripts/gen-icons.mjs`) + service worker manual (`public/sw.js`) con caché de la
interfaz para carga offline. La captura de pantalla depende del navegador y puede no estar
disponible sin conexión.

## APIs del navegador utilizadas

- `navigator.mediaDevices.getDisplayMedia()` — captura de pantalla/ventana/pestaña
- `navigator.mediaDevices.getUserMedia()` — cámara y micrófono
- `MediaRecorder` (+ `MediaRecorder.isTypeSupported()` para detección de codecs)
- `HTMLCanvasElement.captureStream()` — el canvas compuesto se vuelve stream grabable
- Canvas 2D API — composición en tiempo real (recorte + webcam circular)
- Web Audio API — mezcla de micrófono (+ audio del sistema opcional), medidor de nivel,
  control de volumen y constraints de voz (eco, ruido, ganancia automática)
- Service Worker / Web App Manifest — PWA instalable

## Compatibilidad conocida

| Navegador | Estado |
|---|---|
| Chrome / Edge (escritorio, última versión) | ✅ Soportado: MP4 (H.264) directo en la mayoría de versiones recientes |
| Firefox (escritorio) | ✅ Soportado (exporta WebM; MP4 vía conversión local) |
| Safari (escritorio) | ⚠️ Parcial: `getDisplayMedia` limitado según versión |
| Móvil / tablet | ℹ️ La interfaz se puede explorar, pero la captura de pantalla no suele estar permitida; la app lo explica en lugar de forzarla |

La app comprueba al inicio las 4 APIs críticas y muestra un mensaje comprensible si falta
alguna (detalles técnicos solo en consola).

## Privacidad

> Tus vídeos se guardan solo en tu servidor, en tu historial privado. La grabación y el
> procesamiento se realizan localmente en tu navegador.

Al finalizar, la grabación (y cada exportación) se sube a tu servidor Oracle y queda en tu
historial, protegido con tu contraseña (sesión con cookie HttpOnly, límite de intentos de
acceso). No hay analítica ni servicios de terceros. Puedes borrar cualquier vídeo del
historial y del disco en cualquier momento.

## Limitaciones honestas

- `ffmpeg.wasm` necesita conexión a internet la primera vez que exportas con conversión (su núcleo se descarga de un CDN); la grabación y la descarga directa no lo necesitan.
- No hay E2E automatizado del flujo real de captura en este entorno: `getDisplayMedia()`
  requiere interacción humana con el selector del navegador. Verificado: `tsc`, build de
  producción, 18 tests unitarios y revisión del pipeline.
- WebCodecs no se usa en esta versión: MediaRecorder + ffmpeg.wasm cubren los casos con
  menos complejidad; queda como mejora futura.

---

Una herramienta de **Jon Peciña** · jpecina@gmail.com
