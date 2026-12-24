/**
 * Un <Modal> que TIENE que salir, y que en iPhone a veces no sale.
 *
 * QUÉ PASA (24-dic-2026, una corredora de Sant Cugat se quedó sin botón de
 * PARAR dos carreras seguidas): en iOS solo puede haber UNA ventana presentada
 * a la vez desde la pantalla principal. Si React Native le pide presentar un
 * <Modal> mientras hay otro a la vista (el cartel de «te han robado», un aviso,
 * el permiso…), iOS dice que no, React Native lo da por presentado igualmente
 * (`_isPresented = YES` en RCTModalHostViewComponentView) y NO lo vuelve a
 * intentar nunca. El modal queda «visible» para el código e invisible para la
 * persona, sin ningún error.
 *
 * Con la pantalla de carrera eso es grave: es donde están PAUSAR y PARAR.
 * Reproducido en el simulador de iOS 27: INICIAR → «Aceptar y continuar» → en
 * el segundo y medio que tarda en arrancar llega el cartel de robo → se cierra
 * el cartel → mapa con los km y el tiempo corriendo y ningún botón.
 *
 * QUÉ HACE ESTO: iOS avisa (`onShow`) cuando un modal ha terminado de
 * presentarse. Si tiene que verse y ese aviso no llega en un rato, se cambia
 * la `clave` del <Modal>: React lo desmonta y monta uno nuevo, que se vuelve a
 * presentar. Con tope de intentos (cada vez más espaciados), solo con la app
 * en primer plano, y sin gastar intentos mientras se sabe que hay otro modal
 * delante (`esperar`).
 *
 * En Android no hace nada: allí cada modal es una ventana propia y se apilan.
 *
 * Uso:
 *   const pantalla = useModalQueSale(tieneQueVerse, hayOtroModalDelante);
 *   <Modal key={pantalla.clave} visible={tieneQueVerse} onShow={pantalla.onShow} …>
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';

/** Lo que se espera el aviso de «ya estoy a la vista» antes de reintentar.
 *  Presentarse con fundido son ~0,4 s, y si antes tiene que acabar de cerrarse
 *  otro modal, otros ~0,4 s. Con menos margen se reintentaría sin motivo (un
 *  parpadeo en cada carrera); con más, el corredor mira demasiado rato una
 *  pantalla a medias. */
const ESPERA_MS = 1500;

/** Tope de reintentos seguidos, cada uno esperando el doble que el anterior
 *  (1,5 s, 3, 6, 12, 24: unos 45 s en total). Así aguanta que delante haya un
 *  cartel del que aquí no se sabe nada (los de App.tsx) mientras se lee, y si
 *  `onShow` no llegara nunca en algún iPhone son cinco parpadeos y se acabó,
 *  no uno cada segundo y medio durante toda la carrera. */
const MAX_REINTENTOS = 5;

const HACE_FALTA = Platform.OS === 'ios';

export function useModalQueSale(debeVerse: boolean, esperar = false) {
  const [clave, setClave] = useState(0);
  const [appActiva, setAppActiva] = useState(AppState.currentState === 'active');
  const aLaVistaRef = useRef(false);
  const reintentosRef = useRef(0);

  // Con la app en segundo plano iOS puede retrasar el aviso: ahí no se
  // reintenta, se espera a que vuelva.
  useEffect(() => {
    if (!HACE_FALTA) return;
    const sub = AppState.addEventListener('change', s => setAppActiva(s === 'active'));
    return () => sub.remove();
  }, []);

  // Cada vez que deja de tener que verse, cuenta nueva.
  useEffect(() => {
    if (!debeVerse) { aLaVistaRef.current = false; reintentosRef.current = 0; }
  }, [debeVerse]);

  useEffect(() => {
    if (!HACE_FALTA || !debeVerse || esperar || !appActiva) return;
    if (aLaVistaRef.current) return;
    if (reintentosRef.current >= MAX_REINTENTOS) return;
    const t = setTimeout(() => {
      if (aLaVistaRef.current) return;
      reintentosRef.current += 1;
      setClave(n => n + 1);
    }, ESPERA_MS * 2 ** reintentosRef.current);
    return () => clearTimeout(t);
    // `clave` va en la lista para que, tras un reintento, se vuelva a vigilar.
  }, [debeVerse, esperar, appActiva, clave]);

  /** Para el `onShow` del <Modal>. */
  const onShow = useCallback(() => { aLaVistaRef.current = true; }, []);

  /** A mano (un botón de «ver los datos»): vuelve a presentarlo ya y pone la
   *  cuenta de reintentos a cero. En Android no hace falta y no hace nada. */
  const reintentar = useCallback(() => {
    if (!HACE_FALTA) return;
    aLaVistaRef.current = false;
    reintentosRef.current = 0;
    setClave(n => n + 1);
  }, []);

  return { clave, onShow, reintentar };
}
