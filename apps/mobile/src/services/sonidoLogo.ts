import { createAudioPlayer, setAudioModeAsync, AudioPlayer } from 'expo-audio';

/**
 * El sonido al pillar un logo de campaña (1.11.20, Iban 27-nov-2026): uno para
 * los simples y otro para los dobles, en lugar de la vibración.
 *
 * Tres cosas que importan en una carrera:
 *   · Suena aunque el móvil esté en silencio y con la pantalla apagada (la app ya
 *     sigue viva por el GPS; en iPhone hace falta además el modo de fondo
 *     «audio» del Info.plist).
 *   · No corta la música ni el podcast de quien corre: se mezcla con ellos
 *     (iPhone) o los baja un momento (Android).
 *   · Si algo falla, `sonarLogo` devuelve false y quien llama vibra como antes.
 *     Un sonido que no suena nunca debe dejar el pillado sin aviso.
 *
 * El doble lo sabe la app por el tipo que le manda el servidor: acaba en «#x2».
 */

const SUFIJO_DOBLE = '#x2';

export const esLogoDoble = (tipo: string) => tipo.endsWith(SUFIJO_DOBLE);

let simple: AudioPlayer | null = null;
let doble: AudioPlayer | null = null;
let preparado = false;

/** Carga los dos sonidos y configura el audio. Se puede llamar las veces que se
 *  quiera: solo trabaja la primera. */
export function prepararSonidosLogo(): void {
  if (preparado) return;
  preparado = true;
  try {
    setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      allowsRecording: false,
      interruptionMode: 'mixWithOthers',
      interruptionModeAndroid: 'duckOthers',
    }).catch(() => {});
    simple = createAudioPlayer(require('../../assets/sounds/logo-simple.mp3'));
    doble = createAudioPlayer(require('../../assets/sounds/logo-doble.mp3'));
  } catch {
    simple = null;
    doble = null;
  }
}

/** Suena el del tipo de logo. Devuelve si ha podido sonar. */
export function sonarLogo(tipo: string): boolean {
  prepararSonidosLogo();
  const p = esLogoDoble(tipo) ? doble : simple;
  if (!p) return false;
  try {
    p.seekTo(0).catch(() => {});
    p.play();
    return true;
  } catch {
    return false;
  }
}
