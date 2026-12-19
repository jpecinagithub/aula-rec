import { useDialogBehavior } from '../hooks/useDialogBehavior.ts';

/** Explicación sencilla de privacidad. */
export function PrivacyModal({ onClose }: { onClose: () => void }) {
  const dialogRef = useDialogBehavior(onClose);
  return (
    <div className="modal-backdrop" onClick={onClose} role="presentation">
      <div
        ref={dialogRef}
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="privacy-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="privacy-title">Privacidad</h2>
        <p>
          <strong>
            Tus vídeos se guardan solo en tu servidor, en tu historial privado. La grabación y
            el procesamiento se realizan localmente en tu navegador.
          </strong>
        </p>
        <ul className="privacy-list">
          <li>La pantalla, la cámara y el micrófono se capturan en tu ordenador.</li>
          <li>El vídeo se compone y se graba en la memoria de tu navegador.</li>
          <li>La exportación (recorte, cambio de tamaño o formato) también ocurre en tu equipo.</li>
          <li>Al terminar, la grabación (y cada exportación) se sube a tu servidor para tu historial.</li>
          <li>El historial exige tu contraseña: nadie más puede ver ni descargar tus vídeos.</li>
          <li>Puedes borrar cualquier vídeo del historial y del servidor cuando quieras.</li>
          <li>Al cerrar o recargar la página, los datos temporales desaparecen.</li>
        </ul>
        <p className="muted">
          No hay analítica ni servicios de terceros: esta copia de AulaRec vive en tu servidor.
          Solo el conversor de vídeo puede descargarse la primera vez que exportas con cambio
          de formato o tamaño.
        </p>
        <button type="button" className="btn btn-primary" onClick={onClose}>
          Entendido
        </button>
      </div>
    </div>
  );
}
