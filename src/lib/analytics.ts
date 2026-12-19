/**
 * Sin analítica: esta copia de AulaRec vive en el servidor de Jon y no
 * envía métricas a ningún tercero. Se conserva la firma `trackEvent`
 * para no tocar el resto del código (y sus tests).
 */
export type ProductEvent =
  | 'recording_started'
  | 'recording_completed'
  | 'recording_cancelled'
  | 'export_started'
  | 'export_completed'
  | 'export_format_mp4'
  | 'export_format_webm'
  | 'preset_youtube_1080'
  | 'preset_youtube_720';

export function trackEvent(_name: ProductEvent): void {
  // Intencionadamente vacío.
}
