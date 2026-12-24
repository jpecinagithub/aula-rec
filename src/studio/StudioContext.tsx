/**
 * StudioContext — orquesta toda la aplicación.
 * Máquina de estados: idle → permissions → setup → countdown →
 * recording ⇄ paused → processing → preview → exporting → completed (+ error).
 * Toda la lógica de transición vive aquí; los componentes solo consumen.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import type {
  AppStatus,
  CameraSettings,
  CropRect,
  OutputPreset,
  QualityLevel,
  RecordingMeta,
  StudioErrorInfo,
} from './types.ts';
import { useBrowserSupport } from '../hooks/useBrowserSupport.ts';
import { useScreenCapture } from '../hooks/useScreenCapture.ts';
import { useCamera } from '../hooks/useCamera.ts';
import { useMicrophone } from '../hooks/useMicrophone.ts';
import { useCompositor } from '../hooks/useCompositor.ts';
import { useRecorder } from '../hooks/useRecorder.ts';
import { bitrateFor, chooseRecordingMime, containerOfMime } from '../services/recorder.ts';
import type { RecorderChoice } from '../services/recorder.ts';
import { exportVideo } from '../services/exporter.ts';
import { stopStream } from '../services/screenCapture.ts';
import type { ScreenCaptureError } from '../services/screenCapture.ts';
import type { CameraError } from '../services/camera.ts';
import type { MicError } from '../services/audio.ts';
import { filenameFor } from '../lib/format.ts';
import { trackEvent } from '../lib/analytics.ts';
import {
  ChunkedUploader,
  exportOnServer,
  makeThumbnail,
  uploadThumbnail,
  uploadVideo,
  videoFileUrl,
} from '../services/history.ts';
import type { ChunkedProgress, HistoryVideo, UploadMeta } from '../services/history.ts';
import type { SupportReport } from '../services/browserSupport.ts';

export type ScreenMode = 'full' | 'region';

/** Estado del guardado automático en el historial del servidor. */
export interface SaveState {
  state: 'idle' | 'saving' | 'saved' | 'error';
  progress: number;
  message: string | null;
  videoId: string | null;
}
const SAVE_IDLE: SaveState = { state: 'idle', progress: 0, message: null, videoId: null };

export interface StudioValue {
  status: AppStatus;
  support: SupportReport;
  wizardStep: number;
  screenMode: ScreenMode;
  crop: CropRect;
  camera: CameraSettings;
  cameraDeviceId: string;
  micDeviceId: string;
  micSkipped: boolean;
  systemAudio: boolean;
  outWidth: number;
  outHeight: number;
  fps: number;
  quality: QualityLevel;
  youtubeMode: boolean;
  showCropEditor: boolean;
  recordedMs: number;
  meta: RecordingMeta | null;
  previewUrl: string | null;
  notice: string | null;
  error: StudioErrorInfo | null;
  trim: { start: number; end: number };
  exportProgress: number | null;
  downloadUrl: string | null;
  downloadName: string;
  recordingSave: SaveState;
  exportSave: SaveState;
  /** Subida en vivo al servidor durante la grabación (modo streaming). */
  uploadLive: ChunkedProgress | null;
  /** true si la grabación va por trozos al servidor (sin RAM). */
  streaming: boolean;
  portalTarget: HTMLElement | null;

  // Hooks expuestos
  screenActive: boolean;
  screenHasSystemAudio: boolean;
  screenVideoRef: RefObject<HTMLVideoElement | null>;
  screenError: ScreenCaptureError | null;
  cameraActive: boolean;
  cameraVideoRef: RefObject<HTMLVideoElement | null>;
  cameraDevices: { deviceId: string; label: string }[];
  cameraError: CameraError | null;
  micActive: boolean;
  micVolume: number;
  micLabel: string;
  micDevices: { deviceId: string; label: string }[];
  micError: MicError | null;
  getMicLevel: () => number;

  // Acciones
  setPortalTarget: (el: HTMLElement | null) => void;
  startWizard: () => void;
  setWizardStep: (n: number) => void;
  requestScreen: () => Promise<MediaStream>;
  setScreenMode: (m: ScreenMode) => void;
  setCrop: (c: CropRect) => void;
  setShowCropEditor: (v: boolean) => void;
  requestCamera: (deviceId?: string) => Promise<void>;
  setCameraDeviceId: (id: string) => void;
  patchCamera: (p: Partial<CameraSettings>) => void;
  requestMic: (deviceId?: string) => Promise<void>;
  skipMic: () => void;
  setMicDeviceId: (id: string) => void;
  setMicVolume: (v: number) => void;
  setSystemAudio: (v: boolean) => void;
  setOutSize: (w: number, h: number) => void;
  setFps: (f: number) => void;
  setQuality: (q: QualityLevel) => void;
  setYoutubeMode: (on: boolean) => void;
  goToSetup: () => void;
  backToWizard: () => void;
  /** Canvas maestro del compositor (un único elemento, propiedad del contexto). */
  getMasterCanvas: () => HTMLCanvasElement;
  startCountdown: () => void;
  beginRecording: () => Promise<void>;
  pauseRecording: () => void;
  resumeRecording: () => void;
  finishRecording: (reason?: 'user' | 'screen-stopped' | 'recorder-error') => void;
  cancelRecording: () => void;
  applyTrim: (start: number, end: number) => void;
  startExport: (preset: OutputPreset) => void;
  downloadExport: () => void;
  retrySaveRecording: () => void;
  retrySaveExport: () => void;
  openHistory: () => void;
  closeHistory: () => void;
  resetAll: () => void;
  dismissNotice: () => void;
  dismissError: () => void;
}

const StudioContext = createContext<StudioValue | null>(null);

export function useStudio(): StudioValue {
  const v = useContext(StudioContext);
  if (!v) throw new Error('useStudio fuera del proveedor');
  return v;
}

const FULL_CROP: CropRect = { x: 0, y: 0, w: 1, h: 1 };

export function StudioProvider({ children }: { children: ReactNode }) {
  const support = useBrowserSupport();

  // — Máquina de estados —
  const [status, setStatus] = useState<AppStatus>('idle');
  const statusRef = useRef<AppStatus>('idle');
  statusRef.current = status;

  // — Asistente de preparación —
  const [wizardStep, setWizardStep] = useState(0);
  const [screenMode, setScreenModeState] = useState<ScreenMode>('full');
  const [crop, setCropState] = useState<CropRect>(FULL_CROP);
  const [camera, setCamera] = useState<CameraSettings>({
    visible: true,
    position: 'bottom-right',
    size: 0.16,
  });
  const [cameraDeviceId, setCameraDeviceId] = useState('');
  const [micDeviceId, setMicDeviceId] = useState('');
  const [micSkipped, setMicSkipped] = useState(false);
  const [systemAudio, setSystemAudioState] = useState(false);
  const [showCropEditor, setShowCropEditor] = useState(false);

  // — Configuración de salida —
  const [outWidth, setOutWidth] = useState(1920);
  const [outHeight, setOutHeight] = useState(1080);
  const [fps, setFpsState] = useState(30);
  const [quality, setQualityState] = useState<QualityLevel>('high');
  // "Optimizar para YouTube" es honesto: está marcado solo si los valores
  // coinciden con el preset, salvo que el usuario lo haya desactivado a mano.
  // null = automático (derivado de los valores); false = desactivado a mano.
  const [youtubeOverride, setYoutubeOverride] = useState<boolean | null>(null);

  // — Grabación / resultado —
  const [recordedMs, setRecordedMs] = useState(0);
  /** ms grabados en segmentos ya cerrados (pausas). */
  const recBaseMsRef = useRef(0);
  /** Date.now() del inicio del segmento actual (0 si no está grabando ahora). */
  const recSegStartRef = useRef(0);
  /**
   * ms realmente grabados hasta ahora, con reloj de pared.
   * A diferencia de acumular ticks de setInterval, no se ve afectado por el
   * throttling que Chrome aplica a las pestañas ocultas.
   */
  const recordedSoFar = useCallback((): number => {
    const seg = recSegStartRef.current;
    return seg > 0 ? recBaseMsRef.current + (Date.now() - seg) : recBaseMsRef.current;
  }, []);
  const [meta, setMeta] = useState<RecordingMeta | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<StudioErrorInfo | null>(null);
  const [trim, setTrim] = useState({ start: 0, end: 0 });
  const [exportProgress, setExportProgress] = useState<number | null>(null);
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);
  const [downloadName, setDownloadName] = useState('');
  const [recordingSave, setRecordingSave] = useState<SaveState>(SAVE_IDLE);
  const [exportSave, setExportSave] = useState<SaveState>(SAVE_IDLE);
  const [uploadLive, setUploadLive] = useState<ChunkedProgress | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);

  const cropRef = useRef(crop);
  cropRef.current = crop;
  const cameraSettingsRef = useRef(camera);
  cameraSettingsRef.current = camera;
  const previewBlobRef = useRef<Blob | null>(null);
  const exportBlobRef = useRef<Blob | null>(null);
  const exportMetaRef = useRef<UploadMeta | null>(null);
  const historyReturnRef = useRef<AppStatus>('idle');
  const saveInFlightRef = useRef<Set<string>>(new Set());
  const composedStreamRef = useRef<MediaStream | null>(null);
  const masterCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const choiceRef = useRef<RecorderChoice | null>(null);
  const uploaderRef = useRef<ChunkedUploader | null>(null);
  const serverVideoRef = useRef<HistoryVideo | null>(null);
  const pendingFinishRef = useRef<{ durationMs: number } | null>(null);
  const outSizeRef = useRef({ w: 1920, h: 1080, fps: 30 });

  // — Hooks de captura —
  const screenEndedRef = useRef<() => void>(() => undefined);
  const screen = useScreenCapture(() => screenEndedRef.current());
  const cameraLostRef = useRef<() => void>(() => undefined);
  const cameraH = useCamera();
  const micLostRef = useRef<() => void>(() => undefined);
  const mic = useMicrophone(() => micLostRef.current());
  const { compositorRef, attach, detach } = useCompositor();
  const recorder = useRecorder();

  // Refs espejo para callbacks estables
  const systemAudioRef = useRef(false);
  systemAudioRef.current = systemAudio;
  const cameraDeviceRef = useRef('');
  cameraDeviceRef.current = cameraDeviceId;
  const micDeviceRef = useRef('');
  micDeviceRef.current = micDeviceId;

  /** Reapunta el compositor a los <video> actuales (tras recapturar). */
  const syncCompositorSources = useCallback(() => {
    const comp = compositorRef.current;
    if (!comp) return;
    comp.attachScreen(screen.videoRef.current);
    comp.attachCamera(cameraH.videoRef.current);
  }, [compositorRef, screen, cameraH]);


  // — Guardado automático en el historial (servidor propio) —
  const saveToHistory = useCallback(
    async (kind: 'recording' | 'export', blob: Blob, meta: UploadMeta) => {
      if (saveInFlightRef.current.has(kind)) return;
      saveInFlightRef.current.add(kind);
      const setSave = kind === 'recording' ? setRecordingSave : setExportSave;
      setSave({ state: 'saving', progress: 0, message: null, videoId: null });
      try {
        const video = await uploadVideo(blob, meta, (ratio) =>
          setSave((prev) => ({ ...prev, state: 'saving', progress: ratio })),
        );
        // Miniatura: si falla, el vídeo ya está guardado igualmente.
        try {
          const thumb = await makeThumbnail(blob);
          if (thumb) await uploadThumbnail(video.id, thumb);
        } catch {
          /* sin miniatura */
        }
        setSave({ state: 'saved', progress: 1, message: null, videoId: video.id });
      } catch (e) {
        setSave({
          state: 'error',
          progress: 0,
          message: e instanceof Error ? e.message : 'No se pudo guardar en tu servidor.',
          videoId: null,
        });
      } finally {
        saveInFlightRef.current.delete(kind);
      }
    },
    [],
  );

  const saveRecording = useCallback(
    (blob: Blob, m: RecordingMeta) => {
      const now = new Date();
      void saveToHistory('recording', blob, {
        title: `Grabación ${now.toLocaleString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}`,
        kind: 'recording',
        durationMs: m.durationMs,
        width: m.width,
        height: m.height,
        filename: filenameFor(now, m.container),
      });
    },
    [saveToHistory],
  );

  // — Finalización (definida pronto: la usan los handlers de 'ended') —
  const finishRecording = useCallback(
    async (reason: 'user' | 'screen-stopped' | 'recorder-error' = 'user') => {
      const st = statusRef.current;
      if (st !== 'recording' && st !== 'paused') return;
      setStatus('processing');
      setNotice(null);

      // Modo streaming: la grabación ya está (casi) en el servidor; solo
      // falta enviar el último trozo y cerrar la sesión.
      const uploader = uploaderRef.current;
      if (uploader) {
        await recorder.stopAndGetBlob().catch(() => undefined);
        screen.stop();
        cameraH.stop();
        mic.stop();
        detach();
        stopStream(composedStreamRef.current);
        composedStreamRef.current = null;
        const { w, h } = outSizeRef.current;
        const durationMs = Math.max(0, Math.round(recordedSoFar()));
        recSegStartRef.current = 0;
        recBaseMsRef.current = durationMs;
        setRecordedMs(durationMs);
        const mimeType = choiceRef.current?.mimeType || 'video/mp4';
        try {
          setRecordingSave({ state: 'saving', progress: 0.95, message: null, videoId: null });
          const video = await uploader.finish(durationMs);
          uploaderRef.current = null;
          pendingFinishRef.current = null;
          serverVideoRef.current = video;
          previewBlobRef.current = null;
          setPreviewUrl(videoFileUrl(video.id));
          setMeta({
            durationMs: video.durationMs || durationMs,
            width: video.width || w,
            height: video.height || h,
            mimeType,
            sizeBytes: video.sizeBytes,
            container: video.container,
          });
          setTrim({ start: 0, end: (video.durationMs || durationMs) / 1000 });
          setRecordingSave({ state: 'saved', progress: 1, message: null, videoId: video.id });
          if (reason === 'screen-stopped') {
            setNotice('Dejaste de compartir la pantalla desde el navegador. Hemos conservado todo lo grabado hasta ese momento.');
          } else if (reason === 'recorder-error') {
            setNotice('Ocurrió un problema durante la grabación. Hemos conservado una versión parcial con todo lo capturado.');
          }
          trackEvent('recording_completed');
          setStatus('preview');
        } catch (e) {
          // La sesión sigue en el servidor con lo recibido: se puede
          // reintentar el cierre o recuperarla desde el historial.
          pendingFinishRef.current = { durationMs };
          setMeta({
            durationMs, width: w, height: h, mimeType,
            sizeBytes: uploader.sentBytes, container: containerOfMime(mimeType),
          });
          setTrim({ start: 0, end: durationMs / 1000 });
          setRecordingSave({
            state: 'error', progress: 0,
            message: e instanceof Error ? e.message : 'No se pudo cerrar la grabación en tu servidor.',
            videoId: null,
          });
          setStatus('preview');
        }
        return;
      }

      let blob: Blob;
      try {
        blob = await recorder.stopAndGetBlob();
      } catch (e) {
        console.warn('[AulaRec] stop del grabador falló:', e);
        blob = new Blob([], { type: 'video/webm' });
      }

      // Liberar TODO: capturas, mezclador, compositor y stream compuesto.
      screen.stop();
      cameraH.stop();
      mic.stop();
      detach();
      stopStream(composedStreamRef.current);
      composedStreamRef.current = null;

      if (blob.size === 0) {
        setError({
          title: 'No se pudo guardar la grabación',
          detail: 'No se recibió ningún dato de vídeo. Prueba de nuevo con otra fuente de pantalla.',
        });
        setStatus('error');
        return;
      }

      const { w, h } = outSizeRef.current;
      const mimeType = blob.type || choiceRef.current?.mimeType || 'video/webm';
      // Duración real con reloj de pared (el segmento actual se cierra aquí).
      const durationMs = Math.max(0, Math.round(recordedSoFar()));
      recSegStartRef.current = 0;
      recBaseMsRef.current = durationMs;
      setRecordedMs(durationMs);
      const m: RecordingMeta = {
        durationMs,
        width: w,
        height: h,
        mimeType,
        sizeBytes: blob.size,
        container: containerOfMime(mimeType),
      };
      previewBlobRef.current = blob;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(URL.createObjectURL(blob));
      setMeta(m);
      setTrim({ start: 0, end: m.durationMs / 1000 });

      if (reason === 'screen-stopped') {
        setNotice(
          'Dejaste de compartir la pantalla desde el navegador. Hemos conservado todo lo grabado hasta ese momento.',
        );
      } else if (reason === 'recorder-error') {
        setNotice(
          'Ocurrió un problema durante la grabación. Hemos conservado una versión parcial con todo lo capturado.',
        );
      }
      trackEvent('recording_completed');
      setStatus('preview');
      // Al historial de tu servidor, sin esperar a la exportación.
      saveRecording(blob, m);
    },
    [
      recordedSoFar,
      screen,
      cameraH,
      mic,
      detach,
      recorder,
      previewUrl,
      saveRecording,
    ],
  );
  const finishRef = useRef(finishRecording);
  finishRef.current = finishRecording;

  // — Handlers de desconexión —
  useEffect(() => {
    screenEndedRef.current = () => {
      const st = statusRef.current;
      if (st === 'recording' || st === 'paused') {
        void finishRef.current('screen-stopped');
      } else if (st === 'permissions' || st === 'setup' || st === 'countdown') {
        screen.stop();
        setNotice('Se detuvo la compartición de pantalla. Vuelve a seleccionarla para continuar.');
        if (st !== 'permissions') {
          setStatus('permissions');
          setWizardStep(0);
        }
      }
    };
    cameraLostRef.current = () => {
      setCamera((c) => ({ ...c, visible: false }));
      compositorRef.current?.setCameraSettings({ ...camera, visible: false });
      setNotice('La cámara se ha desconectado. La grabación continúa sin webcam.');
    };
    micLostRef.current = () => {
      setNotice('El micrófono se ha desconectado. La grabación continúa, pero sin audio nuevo.');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  // — Cronómetro: solo cuenta tiempo realmente grabado —
  // Se calcula con reloj de pared para no verse afectado por el throttling
  // de setInterval en pestañas ocultas.
  useEffect(() => {
    if (status !== 'recording') return;
    const id = window.setInterval(() => {
      setRecordedMs(recordedSoFar());
    }, 250);
    return () => window.clearInterval(id);
  }, [status, recordedSoFar]);

  // — Aviso al cerrar la pestaña en plena grabación —
  useEffect(() => {
    if (status !== 'recording' && status !== 'paused') return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [status]);

  // — Acciones —
  const startWizard = useCallback(() => {
    if (!support.ok) return;
    setError(null);
    setNotice(null);
    setWizardStep(0);
    setStatus('permissions');
  }, [support.ok]);

  const requestScreen = useCallback(async () => {
    const stream = await screen.request(systemAudioRef.current);
    syncCompositorSources();
    // Si ya existía mezclador (p. ej. al volver atrás y reseleccionar),
    // reconstruirlo para que el audio del sistema sea el de la nueva captura.
    if (mic.mixerRef.current) {
      try {
        await mic.request(micDeviceRef.current || undefined, stream);
      } catch {
        /* el error queda en mic.error */
      }
    }
    return stream;
  }, [screen, syncCompositorSources, mic]);

  const setScreenMode = useCallback(
    (m: ScreenMode) => {
      setScreenModeState(m);
      if (m === 'full') {
        setCropState(FULL_CROP);
        compositorRef.current?.setCrop(FULL_CROP);
      }
    },
    [compositorRef],
  );

  const setCrop = useCallback(
    (c: CropRect) => {
      setCropState(c);
      compositorRef.current?.setCrop(c);
    },
    [compositorRef],
  );

  const requestCamera = useCallback(
    async (deviceId?: string) => {
      const id = deviceId ?? (cameraDeviceRef.current || undefined);
      const stream = await cameraH.request(id);
      const track = stream.getVideoTracks()[0];
      track?.addEventListener('ended', () => cameraLostRef.current());
      if (deviceId !== undefined) setCameraDeviceId(deviceId);
      syncCompositorSources();
    },
    [cameraH, syncCompositorSources],
  );

  const patchCamera = useCallback(
    (p: Partial<CameraSettings>) => {
      // Solo la posición forma parte del preset de YouTube.
      if (p.position !== undefined) setYoutubeOverride(null);
      setCamera((c) => {
        const next = { ...c, ...p };
        compositorRef.current?.setCameraSettings(next);
        return next;
      });
    },
    [compositorRef],
  );

  const requestMic = useCallback(
    async (deviceId?: string) => {
      // El id se usa directamente (no se lee del estado): setMicDeviceId es
      // asíncrono y requestMic podría leer el dispositivo anterior.
      const id = deviceId ?? micDeviceRef.current ?? undefined;
      if (deviceId !== undefined) {
        micDeviceRef.current = deviceId;
        setMicDeviceId(deviceId);
      }
      await mic.request(id || undefined, screen.streamRef.current);
      setMicSkipped(false);
    },
    [mic, screen],
  );

  const skipMic = useCallback(() => setMicSkipped(true), []);

  const setSystemAudio = useCallback((v: boolean) => setSystemAudioState(v), []);

  const applyOutSize = useCallback(
    (w: number, h: number, f: number) => {
      setYoutubeOverride(null);
      outSizeRef.current = { w, h, fps: f };
      setOutWidth(w);
      setOutHeight(h);
      const comp = compositorRef.current;
      if (comp) {
        comp.setOutputSize(w, h);
        comp.setFps(f);
      }
    },
    [compositorRef],
  );

  const setOutSize = useCallback(
    (w: number, h: number) => applyOutSize(w, h, outSizeRef.current.fps),
    [applyOutSize],
  );

  const setFps = useCallback(
    (f: number) => {
      setYoutubeOverride(null);
      setFpsState(f);
      applyOutSize(outSizeRef.current.w, outSizeRef.current.h, f);
    },
    [applyOutSize],
  );

  const setQuality = useCallback((q: QualityLevel) => {
    setYoutubeOverride(null);
    setQualityState(q);
  }, []);

  // Valor honesto: marcado solo si la configuración coincide con el preset,
  // salvo desactivación manual del usuario.
  const youtubeMode =
    youtubeOverride ??
    (outWidth === 1920 &&
      outHeight === 1080 &&
      fps === 30 &&
      quality === 'high' &&
      camera.position === 'bottom-right');

  const setYoutubeMode = useCallback(
    (on: boolean) => {
      if (on) {
        // Aplica el preset con los setters normales: dejan el override en
        // automático y los valores coinciden, así el modo queda marcado.
        setQuality('high');
        setFps(30);
        setOutSize(1920, 1080);
        patchCamera({ position: 'bottom-right' });
        setYoutubeOverride(null);
      } else {
        setYoutubeOverride(false);
      }
    },
    [patchCamera, setFps, setQuality, setOutSize],
  );

  /**
   * Canvas maestro: UN único elemento <canvas> propiedad del contexto.
   * React nunca lo recrea; el portal solo lo mueve entre slots para mostrarlo.
   * Así canvas.captureStream() y el rAF nunca se interrumpen al cambiar de vista.
   */
  const getMasterCanvas = useCallback((): HTMLCanvasElement => {
    if (!masterCanvasRef.current) {
      const c = document.createElement('canvas');
      c.className = 'composer-canvas';
      c.setAttribute('aria-label', 'Previsualización del vídeo final');
      masterCanvasRef.current = c;
    }
    return masterCanvasRef.current;
  }, []);

  /** (Re)crea el compositor sobre el canvas maestro y lo pone en marcha. */
  const ensureCompositor = useCallback(() => {
    const canvas = getMasterCanvas();
    const { w, h, fps: f } = outSizeRef.current;
    const comp = attach(canvas, { width: w, height: h, fps: f });
    comp.attachScreen(screen.videoRef.current);
    comp.attachCamera(cameraH.videoRef.current);
    comp.setCrop(cropRef.current);
    comp.setCameraSettings(cameraSettingsRef.current);
    comp.start();
  }, [attach, getMasterCanvas, screen, cameraH]);

  const goToSetup = useCallback(() => {
    setError(null);
    setNotice(null);
    ensureCompositor();
    setStatus('setup');
  }, [ensureCompositor]);

  const backToWizard = useCallback(() => {
    setStatus('permissions');
    setWizardStep(2);
  }, []);

  const startCountdown = useCallback(() => {
    setError(null);
    setStatus('countdown');
  }, []);

  const beginRecording = useCallback(async () => {
    const comp = compositorRef.current;
    if (!comp) {
      setError({
        title: 'No se pudo iniciar la grabación',
        detail: 'El compositor de vídeo no está listo. Vuelve a la configuración e inténtalo de nuevo.',
      });
      setStatus('error');
      return;
    }
    const choice = chooseRecordingMime(true);
    if (!choice) {
      setError({
        title: 'Formato no soportado',
        detail: 'Tu navegador no puede grabar vídeo con ningún formato conocido.',
      });
      setStatus('error');
      return;
    }
    const { w, h } = outSizeRef.current;
    choice.bitsPerSecond = bitrateFor(quality, w, h);
    choiceRef.current = choice;

    let videoStream: MediaStream;
    try {
      videoStream = comp.capture();
    } catch (e) {
      console.warn('[AulaRec] captureStream falló:', e);
      setError({
        title: 'No se pudo iniciar la grabación',
        detail: 'El navegador no permitió convertir el canvas en stream de vídeo.',
      });
      setStatus('error');
      return;
    }

    // Rutas de audio:
    // - micrófono (± sistema): sale del mezclador;
    // - solo sistema (mic omitido): pistas directas de la captura;
    // - sin audio: ninguna pista.
    const mixerTracks = mic.mixerRef.current?.output.getAudioTracks() ?? [];
    const sysTracks = systemAudio ? (screen.streamRef.current?.getAudioTracks() ?? []) : [];
    const audioTracks = mixerTracks.length > 0 ? mixerTracks : sysTracks;
    const combined = new MediaStream([...videoStream.getVideoTracks(), ...audioTracks]);
    composedStreamRef.current = combined;

    // Sesión de subida por trozos: la grabación va a tu servidor mientras
    // grabas, sin acumularse en la RAM de la pestaña. Si el servidor no
    // responde ahora, se graba en local como antes (con su límite de RAM).
    const now = new Date();
    const uploader = new ChunkedUploader({
      title: `Grabación ${now.toLocaleString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}`,
      kind: 'recording',
      width: w,
      height: h,
      filename: filenameFor(now, choice.container),
      mimeType: choice.mimeType,
    });
    uploader.onProgress = (p) => setUploadLive(p);
    let onChunk: ((chunk: Blob) => void) | undefined;
    try {
      await uploader.start();
      uploaderRef.current = uploader;
      serverVideoRef.current = null;
      setStreaming(true);
      setUploadLive({ sentBytes: 0, pendingBytes: 0, retrying: false });
      onChunk = (chunk) => uploader.enqueue(chunk);
    } catch {
      uploaderRef.current = null;
      setStreaming(false);
      setUploadLive(null);
      setNotice(
        'No se pudo contactar con tu servidor: esta grabación se guardará en el navegador y se subirá al terminar. Para grabaciones largas, comprueba la conexión y vuelve a intentarlo.',
      );
    }

    recorder.start(combined, choice, () => {
      // Error de MediaRecorder: conservar lo grabado hasta ahora.
      void finishRef.current('recorder-error');
    }, onChunk);
    recBaseMsRef.current = 0;
    recSegStartRef.current = Date.now();
    setRecordedMs(0);
    trackEvent('recording_started');
    setStatus('recording');
  }, [compositorRef, mic, recorder, quality, screen, systemAudio]);

  const pauseRecording = useCallback(() => {
    // Cerrar el segmento actual con reloj de pared antes de pausar.
    recBaseMsRef.current = recordedSoFar();
    recSegStartRef.current = 0;
    setRecordedMs(recBaseMsRef.current);
    recorder.pause();
    setStatus('paused');
  }, [recorder, recordedSoFar]);

  const resumeRecording = useCallback(() => {
    recSegStartRef.current = Date.now();
    recorder.resume();
    setStatus('recording');
  }, [recorder]);

  const cancelRecording = useCallback(() => {
    if (uploaderRef.current) {
      void uploaderRef.current.abort();
      uploaderRef.current = null;
    }
    setStreaming(false);
    setUploadLive(null);
    recorder.discard();
    screen.stop();
    cameraH.stop();
    mic.stop();
    detach();
    stopStream(composedStreamRef.current);
    composedStreamRef.current = null;
    recBaseMsRef.current = 0;
    recSegStartRef.current = 0;
    setRecordedMs(0);
    trackEvent('recording_cancelled');
    setStatus('idle');
  }, [recorder, screen, cameraH, mic, detach]);

  const applyTrim = useCallback((start: number, end: number) => {
    setTrim({ start: Math.max(0, start), end: Math.max(0.1, end) });
  }, []);

  const startExport = useCallback(
    async (preset: OutputPreset) => {
      const m = meta;
      if (!m) return;
      // Grabación en el servidor: la exportación también se hace allí con
      // ffmpeg, sin cargar el vídeo (que puede pesar GB) en el navegador.
      const serverVideo = serverVideoRef.current;
      if (serverVideo) {
        setStatus('exporting');
        setExportProgress(0);
        setError(null);
        trackEvent('export_started');
        try {
          const exportName = filenameFor(new Date(), preset.container);
          const { video, already } = await exportOnServer(
            serverVideo.id,
            preset,
            trim.start,
            trim.end,
            `Exportación ${preset.name} · ${new Date().toLocaleString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}`,
            exportName,
            (r) => setExportProgress(r),
          );
          setDownloadUrl(videoFileUrl(video.id, true));
          setDownloadName(video.filename || exportName);
          exportBlobRef.current = null;
          exportMetaRef.current = null;
          setExportSave({
            state: 'saved',
            progress: 1,
            message: already ? 'Ya está en tu historial como grabación original.' : null,
            videoId: video.id,
          });
          trackEvent('export_completed');
          setStatus('completed');
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'La exportación falló en el servidor.';
          setNotice(`No se pudo exportar: ${msg} Tu grabación sigue guardada en tu historial.`);
          setStatus('preview');
        }
        return;
      }
      const blob = previewBlobRef.current;
      if (!blob) return;
      setStatus('exporting');
      setExportProgress(0);
      setError(null);
      trackEvent('export_started');
      if (preset.id === 'youtube-1080') trackEvent('preset_youtube_1080');
      if (preset.id === 'youtube-720') trackEvent('preset_youtube_720');
      try {
        const result = await exportVideo({
          blob,
          sourceMimeType: m.mimeType,
          sourceWidth: m.width,
          sourceHeight: m.height,
          durationSec: m.durationMs / 1000,
          trimStartSec: trim.start,
          trimEndSec: trim.end,
          preset,
          onProgress: (r) => setExportProgress(r),
        });
        if (downloadUrl) URL.revokeObjectURL(downloadUrl);
        setDownloadUrl(URL.createObjectURL(result.blob));
        const exportName = filenameFor(new Date(), result.ext);
        setDownloadName(exportName);
        exportBlobRef.current = result.blob;
        exportMetaRef.current = {
          title: `Exportación ${preset.name} · ${new Date().toLocaleString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}`,
          kind: 'export',
          preset: preset.name,
          durationMs: Math.max(0, (trim.end - trim.start) * 1000),
          width: preset.width,
          height: preset.height,
          filename: exportName,
        };
        if (result.blob === blob) {
          // Descarga directa sin procesar: es el mismo archivo que la
          // grabación original, que ya se guardó en el historial.
          setExportSave({
            state: 'saved',
            progress: 1,
            message: 'Ya está en tu historial como grabación original.',
            videoId: null,
          });
        } else {
          void saveToHistory('export', result.blob, exportMetaRef.current);
        }
        trackEvent('export_completed');
        trackEvent(result.ext === 'mp4' ? 'export_format_mp4' : 'export_format_webm');
        setStatus('completed');
      } catch (e) {
        const msg =
          e instanceof Error ? e.message : 'La exportación falló por un error desconocido.';
        // La grabación sigue a salvo: volvemos a la vista previa.
        setNotice(`No se pudo exportar: ${msg} Tu grabación sigue disponible abajo.`);
        setStatus('preview');
      }
    },
    [meta, trim, downloadUrl, saveToHistory],
  );

  const downloadExport = useCallback(() => {
    if (!downloadUrl) return;
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = downloadName || 'grabacion.mp4';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [downloadUrl, downloadName]);


  const retrySaveRecording = useCallback(() => {
    const uploader = uploaderRef.current;
    if (uploader && pendingFinishRef.current) {
      const { durationMs } = pendingFinishRef.current;
      setRecordingSave({ state: 'saving', progress: 0.95, message: null, videoId: null });
      uploader
        .finish(durationMs)
        .then((video) => {
          uploaderRef.current = null;
          pendingFinishRef.current = null;
          serverVideoRef.current = video;
          setPreviewUrl(videoFileUrl(video.id));
          setMeta((prev) =>
            prev ? { ...prev, durationMs: video.durationMs || prev.durationMs, sizeBytes: video.sizeBytes } : prev,
          );
          setRecordingSave({ state: 'saved', progress: 1, message: null, videoId: video.id });
        })
        .catch((e: unknown) =>
          setRecordingSave({
            state: 'error', progress: 0,
            message: e instanceof Error ? e.message : 'No se pudo cerrar la grabación en tu servidor.',
            videoId: null,
          }),
        );
      return;
    }
    if (previewBlobRef.current && meta) saveRecording(previewBlobRef.current, meta);
  }, [meta, saveRecording]);

  const retrySaveExport = useCallback(() => {
    if (exportBlobRef.current && exportMetaRef.current) {
      void saveToHistory('export', exportBlobRef.current, exportMetaRef.current);
    }
  }, [saveToHistory]);

  const openHistory = useCallback(() => {
    const st = statusRef.current;
    historyReturnRef.current = st === 'preview' || st === 'completed' ? st : 'idle';
    setStatus('history');
  }, []);

  const closeHistory = useCallback(() => {
    const back = historyReturnRef.current;
    setStatus(back !== 'idle' && (previewBlobRef.current || serverVideoRef.current) ? back : 'idle');
  }, []);

  const resetAll = useCallback(() => {
    recorder.discard();
    screen.stop();
    cameraH.stop();
    mic.stop();
    detach();
    stopStream(composedStreamRef.current);
    composedStreamRef.current = null;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    if (uploaderRef.current) {
      void uploaderRef.current.abort();
      uploaderRef.current = null;
    }
    serverVideoRef.current = null;
    pendingFinishRef.current = null;
    setStreaming(false);
    setUploadLive(null);
    previewBlobRef.current = null;
    exportBlobRef.current = null;
    exportMetaRef.current = null;
    setRecordingSave(SAVE_IDLE);
    setExportSave(SAVE_IDLE);
    setPreviewUrl(null);
    setDownloadUrl(null);
    setMeta(null);
    setRecordedMs(0);
    recBaseMsRef.current = 0;
    recSegStartRef.current = 0;
    setNotice(null);
    setError(null);
    setExportProgress(null);
    setTrim({ start: 0, end: 0 });
    setCropState(FULL_CROP);
    setScreenModeState('full');
    setMicSkipped(false);
    setWizardStep(0);
    setShowCropEditor(false);
    setStatus('idle');
  }, [recorder, screen, cameraH, mic, detach, previewUrl, downloadUrl]);

  const dismissNotice = useCallback(() => setNotice(null), []);
  const dismissError = useCallback(() => {
    setError(null);
    setStatus('idle');
  }, []);

  const value = useMemo<StudioValue>(
    () => ({
      status,
      support,
      wizardStep,
      screenMode,
      crop,
      camera,
      cameraDeviceId,
      micDeviceId,
      micSkipped,
      systemAudio,
      outWidth,
      outHeight,
      fps,
      quality,
      youtubeMode,
      showCropEditor,
      recordedMs,
      meta,
      previewUrl,
      notice,
      error,
      trim,
      exportProgress,
      downloadUrl,
      downloadName,
      recordingSave,
      exportSave,
      uploadLive,
      streaming,
      portalTarget,
      screenActive: screen.active,
      screenHasSystemAudio: screen.hasSystemAudio,
      screenVideoRef: screen.videoRef,
      screenError: screen.error,
      cameraActive: cameraH.active,
      cameraVideoRef: cameraH.videoRef,
      cameraDevices: cameraH.devices,
      cameraError: cameraH.error,
      micActive: mic.active,
      micVolume: mic.volume,
      micLabel: mic.micLabel,
      micDevices: mic.devices,
      micError: mic.error,
      getMicLevel: mic.getLevel,
      setPortalTarget,
      startWizard,
      setWizardStep,
      requestScreen,
      setScreenMode,
      setCrop,
      setShowCropEditor,
      requestCamera,
      setCameraDeviceId,
      patchCamera,
      requestMic,
      skipMic,
      setMicDeviceId,
      setMicVolume: mic.setVolume,
      setSystemAudio,
      setOutSize,
      setFps,
      setQuality,
      setYoutubeMode,
      goToSetup,
      backToWizard,
      getMasterCanvas,
      startCountdown,
      beginRecording,
      pauseRecording,
      resumeRecording,
      finishRecording,
      cancelRecording,
      applyTrim,
      startExport,
      downloadExport,
      retrySaveRecording,
      retrySaveExport,
      openHistory,
      closeHistory,
      resetAll,
      dismissNotice,
      dismissError,
    }),
    [
      status, support, wizardStep, screenMode, crop, camera, cameraDeviceId, micDeviceId,
      micSkipped, systemAudio, outWidth, outHeight, fps, quality, youtubeMode, showCropEditor,
      recordedMs, meta, previewUrl, notice, error, trim, exportProgress, downloadUrl,
      downloadName, recordingSave, exportSave, uploadLive, streaming, portalTarget, screen, cameraH, mic, startWizard, requestScreen, setScreenMode,
      setCrop, requestCamera, patchCamera, requestMic, skipMic, setSystemAudio, setOutSize,
      setFps, setYoutubeMode, goToSetup, backToWizard, getMasterCanvas, startCountdown, beginRecording,
      pauseRecording, resumeRecording, finishRecording, cancelRecording, applyTrim, startExport,
      downloadExport, retrySaveRecording, retrySaveExport, openHistory, closeHistory, resetAll, dismissNotice, dismissError,
    ],
  );

  return <StudioContext.Provider value={value}>{children}</StudioContext.Provider>;
}
