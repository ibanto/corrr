import { createAudioPlayer, setAudioModeAsync, AudioPlayer } from 'expo-audio';

/**
 * El sonido al pillar un logo de campaña (1.11.20, Iban 27-nov-2026): uno para
 * los simples y otro para los dobles, en lugar de la vibración.
 *
 * Tres cosas que importan en una carrera:
 *   · Suena aunque el móvil esté en silencio y con la pantalla apagada (la app ya
 *     sigue viva por el GPS; en iPhone hace falta además el modo de fondo
 *     «audio» del Info.plist).
 *   · No corta la música ni el podcast de quien corre: se mezcla con ellos.
 *     En Android también: expo-audio usa `interruptionMode` si viene y solo
 *     mira `interruptionModeAndroid` si no, así que el 'duckOthers' de abajo
 *     no se aplica (visto el 29-nov). Se deja así a propósito: para bajar la
 *     música habría que pedir el foco de audio, y expo-audio no lo suelta
 *     hasta que paran todos sus reproductores.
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
  // Sin cargar, play() no hace nada y no da error: el pillado se quedaría sin
  // sonido y sin vibración. Mejor vibrar (1.11.21).
  // OJO: `p.isLoaded` NO sirve. En Android solo es true en «ready»; en cuanto
  // termina el primer sonido el reproductor pasa a «ended» y da false, así que
  // solo sonaba el PRIMER logo de cada sesión y los demás vibraban (visto en el
  // emulador el 29-nov, antes de publicar). `currentStatus.isLoaded` cuenta
  // «ended» como cargado, en Android y en iPhone.
  let listo = false;
  try {
    listo = !!p?.currentStatus?.isLoaded;
  } catch {
    listo = false;
  }
  if (!p || !listo) return false;
  try {
    p.seekTo(0).catch(() => {});
    p.play();
    return true;
  } catch {
    return false;
  }
}
