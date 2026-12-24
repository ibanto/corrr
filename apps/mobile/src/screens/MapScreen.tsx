import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Alert,
  Modal,
  Animated,
  Easing,
  Image,
  AppState,
  AppStateStatus,
  DeviceEventEmitter,
  NativeModules,
  Platform,
  ActivityIndicator,
  Dimensions,
  Vibration,
} from 'react-native';
import MapView, { Marker, Polygon, Polyline, PROVIDER_GOOGLE } from 'react-native-maps';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import {
  RunTracker, GpsReading, ReadingOutcome,
  CELL_LAT_DEG, CELL_LNG_DEG, coordToCell, cellKey, getDistance,
  LOOP_CLOSE_DIST_M, LOOP_MIN_PERIMETER_M,
} from '../tracking/runTracker';
import polygonClipping from 'polygon-clipping';
import {
  Tira, CellBox, UnionedPolygon, cellsToStrips, stripsFingerprint, pushClipped, unionStripsToPolygons,
} from '../map/territory';
import { RUNS_IMPORTED_EVENT } from '../services/healthkit';
import { RETOS_CAMBIADOS_EVENT } from './RetosScreen';
import { CHECK_TAUNTS_EVENT, RUN_TABS_EVENT } from '../services/notifications';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { prepararSonidosLogo, sonarLogo } from '../services/sonidoLogo';
import FranjaLadrones from '../components/FranjaLadrones';
import ElegirLadrones, { Ladron } from '../components/ElegirLadrones';
import { colors, spacing, radius } from '../theme';
import { api, RemoteZone, MapTerritory, ObjetoMapa, TauntInbox, CellRunPayload, TipoObjeto } from '../services/api';
import { apretarCarrera, soltarCarrera } from '../tracking/copiaCarrera';
import ZonePopup, { PopupType } from '../components/ZonePopup';
import BuscadorCiudad from '../components/BuscadorCiudad';
import ShareRunCard, { ShareRunData, ShareSteal } from '../components/ShareRunCard';
import { randomSharePhrase } from '../data/sharePhrases';
import TauntSelector, { getTauntFullImage } from '../components/TauntSelector';
import VacileTarjeta from '../components/VacileTarjeta';
import FichaCorredor from '../components/FichaCorredor';
import LoadingScreen from '../components/LoadingScreen';
import { useModalQueSale } from '../utils/modalQueSale';
import {
  Vista, cajaDelServidor, claveDeCaja, leerTerritorio, guardarTerritorio, leerUltimaVista, guardarUltimaVista,
} from '../map/territoryCache';
import { randomPhrase } from '../data/motivationalPhrases';

// Feature flag REVERSIBLE: durante la carrera mostramos una frase motivacional
// (estilo BEBAS, mayúsculas, rota cada minuto) EN VEZ del km/h —que iba mal y
// aporta poco en una app más juego que cronómetro—. Poner en `false` vuelve al
// km/h al instante. Para dejar SOLO tiempo + km, basta con quitar el bloque.
const USE_PHRASES_INSTEAD_OF_SPEED = true;

/** Tamaño de la frase de la pantalla de carrera según lo larga que sea.
 *
 *  `adjustsFontSizeToFit` solo encoge si la caja tiene una altura que
 *  respetar; aquí la frase crecía hacia abajo y las largas (hasta 47
 *  caracteres: "A correr, que la vida es corta y la calle larga") se metían
 *  debajo del botón de pausar. Con esto sale ya con el tamaño que le toca, y
 *  el ajuste automático queda solo de red. */
function phraseFontSize(frase: string): number {
  const n = frase.length;
  if (n <= 16) return 52;
  if (n <= 24) return 44;
  if (n <= 32) return 36;
  if (n <= 42) return 30;
  return 26;
}

/** Helper that picks the right taunt image for inbox display. The mode 'taunt'
 *  in our taunts table corresponds to the message set (1-10), 'response' to the
 *  response set (1-10). The 'robo_notif' mode has no taunt_id. */
function tauntImageById(mode: string, id: number) {
  // Inbox stores 'taunt' and 'response' — both refer to the picker's catalogue.
  const sel = mode === 'response' ? 'response' : 'taunt';
  return getTauntFullImage(sel, id);
}

// Keep screen awake using ExpoKeepAwake native module directly
// This avoids Metro resolution issues with expo-keep-awake package
/** La calabaza de Halloween: en el mapa, al pisarla y en la pantalla de
 *  carrera. Un dibujo y no el emoji, que cambia de cara en cada teléfono. */
import { marcarCarreraEnMarcha } from '../../modules/deteccion-carrera';

/* Transparencia del territorio en el mapa.
 *
 * El relleno siempre estuvo al 50%, pero las zonas se veían como manchas
 * macizas igual: el culpable era el BORDE, opaco del todo y de 2,5 px. Como
 * el contorno de un territorio es una escalerilla de celdas de 10 m, hay
 * metros y metros de borde por cada zona — mucho más de lo que parece — y
 * eso es lo que tapaba las calles.
 *
 * Son cadenas hexadecimales porque react-native-maps quiere el color y la
 * transparencia juntos: '80' = 50%, 'B3' = 70%, '66' = 40%.
 */
const RELLENO_TERRITORIO = '80';   // 50%, por donde se ve el mapa
const BORDE_TERRITORIO = 'B3';     // 70%, marca el límite sin cerrarlo

const CALABAZA = require('../../assets/calabaza.png');
const FANTASMA = require('../../assets/fantasma.png');
/** Dónde espera una carrera que no se ha podido mandar todavía. */
const CARRERA_PENDIENTE = '@corrr_carrera_pendiente';
/** El dibujo de cada objeto del mapa. Se elige por el TIPO, NUNCA por los
 *  puntos: los tres fantasmas (nada, −1.000, +500) tienen que verse EXACTAMENTE
 *  iguales, o se acabó el truco o trato. */
const DIBUJO: Record<string, any> = { calabaza: CALABAZA, fantasma: FANTASMA };
/** Los dibujos que manda el servidor (el logo de una campaña de marca), ya
 *  DESCARGADOS. Solo entra aquí una imagen que ha llegado entera al móvil:
 *  en Android el marcador se fotografía al nacer (§9) y uno con la imagen a
 *  medio bajar se quedaría en blanco para siempre. Mientras no está, calabaza. */
const DIBUJO_REMOTO: Record<string, { uri: string }> = {};
const CARTEL_REMOTO: Record<string, string> = {};
const dibujoDe = (tipo: string) => DIBUJO[tipo] ?? DIBUJO_REMOTO[tipo] ?? CALABAZA;

/** Baja los dibujos nuevos ANTES de pintar los objetos que los usan. Con tope
 *  de tiempo: un servidor de imágenes lento no puede dejar el mapa sin
 *  calabazas. Lo que no llegue se pinta como calabaza y se reintenta la
 *  próxima vez que se cargue el mapa. */
async function prepararTipos(tipos: Record<string, TipoObjeto>): Promise<void> {
  await Promise.all(Object.entries(tipos).map(async ([tipo, t]) => {
    if (t.cartel) CARTEL_REMOTO[tipo] = t.cartel;
    if (!t.imagen || DIBUJO_REMOTO[tipo]?.uri === t.imagen) return;
    const ok = await conTiempo(Image.prefetch(t.imagen), 6000).catch(() => false);
    if (ok) DIBUJO_REMOTO[tipo] = { uri: t.imagen };
  }));
}

/** Lo que dice el cartel al pisar algo. El fantasma tiene tres finales y cada
 *  uno se cuenta con sus palabras: el susto no se lee igual que el premio. */
function textoObjeto(o: { tipo: string; puntos: number }): string {
  const remoto = CARTEL_REMOTO[o.tipo];
  if (remoto) return remoto.replace('{puntos}', String(o.puntos));
  if (o.tipo !== 'fantasma') return `¡CALABAZA! +${o.puntos}`;
  if (o.puntos > 0) return `¡TRATO! +${o.puntos}`;
  if (o.puntos < 0) return `¡TRUCO! ${o.puntos}`;
  return 'FANTASMA · te has librado';
}

const ExpoKeepAwake = NativeModules.ExpoKeepAwake;
const activateScreenAwake = async () => {
  try { if (ExpoKeepAwake?.activate) ExpoKeepAwake.activate('corrr-run'); } catch {}
};
const deactivateScreenAwake = () => {
  try { if (ExpoKeepAwake?.deactivate) ExpoKeepAwake.deactivate('corrr-run'); } catch {}
};

// Background location task
const BACKGROUND_LOCATION_TASK = 'corrr-background-location';
const BG_BUFFER_KEY = 'corrr:bg-loc-buffer';

const BG_LOCATION_OPTIONS: Location.LocationTaskOptions = {
  accuracy: Location.Accuracy.BestForNavigation,
  distanceInterval: 8,
  timeInterval: 3000,
  foregroundService: {
    notificationTitle: 'CORRR — Carrera en curso',
    notificationBody: 'Registrando tu recorrido...',
    notificationColor: '#FF6600',
  },
  pausesUpdatesAutomatically: false,
  showsBackgroundLocationIndicator: true,
  // iOS ajusta el filtrado del GPS para alguien que se mueve a pie.
  activityType: Location.ActivityType.Fitness,
};

const toReading = (loc: Location.LocationObject): GpsReading => ({
  latitude: loc.coords.latitude,
  longitude: loc.coords.longitude,
  timestamp: loc.timestamp ?? Date.now(),
  accuracy: loc.coords.accuracy ?? 999,
  speed: loc.coords.speed ?? -1,
});

// Quién recibe los puntos de la tarea de fondo durante una carrera. Con la app
// viva —lo normal: la propia tarea la mantiene despierta— van directos al
// mismo registro que los de primer plano, así el contador sigue avanzando con
// la pantalla apagada y al desbloquear ya está al día. Antes se amontonaban en
// disco hasta volver a la app y se procesaban con otras reglas.
let bgReadingsListener: ((readings: GpsReading[]) => void) | null = null;

/** ¿Está la app a la vista? Con la pantalla apagada NO se pinta nada.
 *
 *  Por qué (10-nov-2026, un corredor por audio: «si paso más de 15 minutos sin
 *  mirar el móvil, al abrirlo tarda en ponerse al día, un segundo por minuto, y
 *  luego se cuelga y se para»): en Android, con la app en segundo plano React
 *  Native APARCA los cambios de pantalla (FabricUIManager.onHostPause) y los
 *  aplica TODOS de golpe al volver. Cada punto del GPS cambiaba el trazo entero,
 *  el territorio y los km: unas 20 tandas por minuto, todas encoladas. Con 15
 *  minutos son 300, el móvil se queda sin responder más de 5 s y Android
 *  ofrece cerrar la app, que se lleva la carrera.
 *
 *  Ahora, sin pantalla, el punto entra en el registro (km, celdas, trazo) y
 *  NO se pinta; al volver se pinta UNA vez lo que haya (pintarCarrera). */
const appALaVista = () => AppState.currentState !== 'background';

/** La carrera en marcha, guardada FUERA de la pantalla.
 *
 *  Por qué existe (23-oct-2026, reproducido en el emulador): en Android, cuando
 *  el sistema destruye la ventana de la app con una carrera en marcha —los
 *  Xiaomi y otros con ahorro agresivo lo hacen al guardarse el móvil en el
 *  bolsillo—, React Native desmonta la pantalla del mapa CON EL JAVASCRIPT
 *  VIVO y al volver la monta de nuevo. Todo lo de la carrera vivía dentro de
 *  la pantalla, así que al volver salía "INICIAR CARRERA" y 0,0 km; y encima
 *  el arranque creía que era un seguimiento huérfano y paraba la tarea de
 *  fondo, tirando los puntos que Android tenía retenidos. Cada vez que el
 *  corredor guardaba y sacaba el móvil se perdía un trozo, y solo llegaba al
 *  servidor el último.
 *
 *  Aquí vive lo necesario para que, al volver, la pantalla siga la MISMA
 *  carrera y el resumen salga igual: el registro (que es el que cuenta km y
 *  celdas, y es siempre el mismo objeto), la hora de inicio, las pausas, el
 *  trazo y lo del círculo cerrado. La crea doStartRun y la borra stopRun.
 *
 *  Mientras la pantalla está montada, la que manda es la pantalla y esto solo
 *  comparte el registro; al desmontarse se le deja aquí lo demás y los puntos
 *  de fondo entran aquí directamente (meterEnCarreraViva). Si muere el
 *  PROCESO entero esto también se pierde: eso es otro arreglo (§14). */
interface CarreraViva {
  tracker: RunTracker;
  inicio: number;
  /** Desde cuándo está en pausa (manual o automática), o null. */
  pausaDesde: number | null;
  pausaAcumulada: number;
  /** Pausa MANUAL. Al volver no se reanuda sola. (La auto-pausa no se
   *  guarda aparte: la lleva el propio registro, tracker.autoPaused.) */
  enPausa: boolean;
  path: Coord[];
  segmentos: Coord[][];
  circuloCerrado: boolean;
  /** Los puntos de vista previa de los círculos cerrados (totalPoints). */
  puntosCirculo: number;
  zonas: ConqueredZone[];
}
let carreraViva: CarreraViva | null = null;

/** Los logos (y calabazas) que esta carrera ya ha pillado EN VIVO. El servidor
 *  no los da por cogidos hasta guardar la carrera, así que al volver a pedir
 *  los logos durante la carrera (pedirObjetosEnCarrera) regresarían y sonarían
 *  otra vez. A nivel de módulo, como la carrera viva: sobrevive a que Android
 *  rehaga la pantalla. Se vacía al empezar y al parar. */
const pilladosEnCarrera = new Set<number>();

/** Un punto de fondo mientras NO hay pantalla montada. Hace con la carrera
 *  viva lo mismo que handleReading con la pantalla (registro, trazo y salida
 *  de la auto-pausa), sin nada de lo que se pinta. El registro es el mismo
 *  objeto, así que km y celdas se cuentan exactamente igual. */
function meterEnCarreraViva(r: GpsReading): void {
  const c = carreraViva;
  if (!c) return;
  const out = c.tracker.addReading(r);
  if (out.kind === 'duplicate' || out.kind === 'skip') return;
  if (out.kind === 'teleport') {
    if (c.path.length > 1) c.segmentos = [...c.segmentos, c.path];
    c.path = [out.coord];
  } else {
    c.path = [...c.path, out.coord];
  }
  if (out.resumed && c.pausaDesde) {
    c.pausaAcumulada += finDePausa(c.pausaDesde, r);
    c.pausaDesde = null;
  }
}

/** Cuánto ha durado una auto-pausa que levanta el punto `r`.
 *
 *  Con la hora del PUNTO, no con la de ahora (23-oct-2026, medido en el
 *  emulador): con la pantalla apagada Android retiene los puntos de fondo y
 *  los suelta todos de golpe al sacar el móvil. Con Date.now() la pausa
 *  acababa al sacar el móvil y no cuando echó a correr, así que lo corrido en
 *  el bolsillo se contaba como pausa: 47 s de carrera desaparecían del reloj
 *  (y del ritmo que se guarda). Acotado entre el inicio de la pausa y ahora,
 *  por si la hora del GPS y la del móvil no casan. Solo toca el TIEMPO: km,
 *  celdas y puntos no pasan por aquí. */
function finDePausa(pausaDesde: number, r: GpsReading): number {
  const fin = Math.min(Date.now(), Math.max(pausaDesde, r.timestamp));
  return fin - pausaDesde;
}

/** Hay una carrera guardándose en el servidor (de PARAR a la respuesta).
 *  A nivel de módulo porque la pantalla puede rehacerse mientras tanto (ver
 *  CarreraViva): la pantalla nueva encontraría la copia del móvil
 *  (@corrr_carrera_pendiente) y la mandaría OTRA VEZ, y el servidor solo
 *  descarta repetidas las del reloj, así que la carrera contaría doble.
 *
 *  Es un CONTADOR de envíos en marcha y no un sí/no (23-oct-2026): pueden ir
 *  dos a la vez (el reenvío de una copia vieja y el PARAR de una carrera
 *  nueva), y con un sí/no el primero que terminaba lo apagaba con el otro aún
 *  de camino; si justo entonces se rehacía la pantalla, mandaba otra vez la
 *  copia. Cada envío suma 1 al salir y resta 1 UNA sola vez al acabar. */
let guardandoCarrera = 0;

/** Borra la copia del móvil (@corrr_carrera_pendiente) SOLO si sigue siendo
 *  la que se mandó (23-oct-2026). Si mientras tanto un PARAR ha escrito la de
 *  una carrera más nueva, esa no es nuestra y se queda: borrarla dejaba la
 *  carrera nueva sin copia, y si su envío fallaba se perdía entera. */
async function borrarCopiaSiEsLaMisma(enviada: string): Promise<void> {
  try {
    const ahora = await AsyncStorage.getItem(CARRERA_PENDIENTE);
    if (ahora === enviada) await AsyncStorage.removeItem(CARRERA_PENDIENTE);
  } catch (e) {
    console.warn('[pendiente] no se pudo borrar la copia ya mandada:', e);
  }
}

/** Si quedó en marcha el seguimiento de una carrera que ya no existe, se para.
 *
 *  Pasa cuando la app muere a mitad de carrera sin pulsar PARAR: la tarea de
 *  fondo se queda registrada y el GPS sigue (en iPhone, además, el sistema
 *  vuelve a abrir la app por detrás). Solo sin carrera viva: con ella, el
 *  JavaScript es el mismo y la carrera sigue (ver el efecto de montaje).
 *
 *  Se llama también desde App.tsx al arrancar (10-nov-2026): antes solo lo
 *  hacía el mapa al montarse, y el mapa no se monta sin sesión (iPhone
 *  bloqueado, sesión caducada) ni con la pantalla de «actualiza la app». Un
 *  usuario: «aun estando cerrada sigue haciendo llamadas al GPS».
 *
 *  Los puntos que dejó en disco NO se tocan: son lo único que queda de esa
 *  carrera (§14). */
export async function pararSeguimientoHuerfano(): Promise<void> {
  if (carreraViva) return;
  try {
    const vivo = await TaskManager.isTaskRegisteredAsync(BACKGROUND_LOCATION_TASK);
    // Otra vez tras esperar: si entretanto se ha empezado una carrera, la
    // tarea registrada es la suya.
    if (!vivo || carreraViva) return;
    await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
    console.warn('[BG Location] había un seguimiento huérfano de una carrera anterior; parado');
  } catch {}
}

/** Ver restaurarCarreraViva: margen para que entre antes la tanda de puntos
 *  que Android retuvo con la pantalla apagada. */
const ESPERA_VIGILANTE_AL_RETOMAR_MS = 3000;

/** Ver buscandoGps: segundos de carrera tras los que "Buscando GPS…" deja de
 *  tapar el aviso de que no se está registrando. Con el GPS frío lo normal es
 *  engancharlo en menos de un minuto; más que eso ya no es esperar. */
const TOPE_BUSCANDO_GPS_S = 90;

/** Ver `arrancando`: lo más que un arranque de carrera se da por «en vuelo».
 *  Lo normal son milisegundos, o 1,5 s en iPhone; con el diálogo del sistema
 *  delante puede ser más, pero entonces el botón de empezar está tapado. Pasado
 *  este tope el botón vuelve a responder, por si el arranque se quedó colgado. */
const TOPE_ARRANQUE_MS = 15000;

/** Ver arrancarTareaDeFondo: cuánto se espera antes del segundo intento. */
const REINTENTO_TAREA_DE_FONDO_MS = 1500;

/** Enciende la tarea de fondo (el servicio con la notificación "Carrera en
 *  curso"), SIN tocar los puntos que haya en disco.
 *
 *  Separado de "empezar carrera nueva" (startBackgroundUpdates, que además
 *  borra el disco) porque también se usa para volver a encenderla a mitad de
 *  carrera: ahí lo que haya en disco es de ESTA carrera y no se tira.
 *
 *  Si falla, se reintenta UNA vez un poco después (23-oct-2026). Justo tras el
 *  diálogo del permiso de fondo Android todavía no da la app por delante y
 *  expo-location contesta ForegroundServiceStartNotAllowedException: antes eso
 *  se quedaba en un aviso de consola y la carrera seguía sin servicio, o sea
 *  sin registrar con la pantalla apagada. El reintento no se espera: el
 *  vigilante de primer plano no tiene por qué aguardar a nada. Y solo si sigue
 *  siendo la MISMA carrera y no está en pausa manual: si mientras tanto se ha
 *  parado o pausado, encenderla sería dejar un servicio huérfano. Si al volver
 *  a la app sigue apagada, la enciende el cambio de estado (ver handleAppState). */
async function arrancarTareaDeFondo(): Promise<void> {
  try {
    await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, BG_LOCATION_OPTIONS);
    return;
  } catch (e) {
    console.warn('[BG Location] no se pudo iniciar; se reintenta:', e);
  }
  const c = carreraViva;
  if (!c) return;
  setTimeout(async () => {
    if (carreraViva !== c || c.enPausa) return;
    try {
      if (await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK)) return;
      await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, BG_LOCATION_OPTIONS);
      console.warn('[BG Location] iniciada al segundo intento');
    } catch (e) {
      console.warn('[BG Location] tampoco al segundo intento; se probará al volver a la app:', e);
    }
  }, REINTENTO_TAREA_DE_FONDO_MS);
}

TaskManager.defineTask(BACKGROUND_LOCATION_TASK, async ({ data, error }) => {
  if (error) return;
  const { locations } = data as { locations: Location.LocationObject[] };
  if (!locations || locations.length === 0) return;
  const readings = locations.map(toReading);
  if (bgReadingsListener) {
    try { bgReadingsListener(readings); return; } catch {}
  }
  // Nadie escuchando (la tarea corre en un contexto JS aparte): a disco, y se
  // repasa al volver a la app. Los repetidos los descarta el registro.
  //
  // CADA TANDA EN SU PROPIA CLAVE, nunca una sola que se relee y se reescribe.
  // Antes esto hacía leer-interpretar-reescribir TODA la carrera cada tres
  // segundos, y el coste crecía con los minutos. Medido el 13-oct-2026: en una
  // hora son **73 MB escritos en disco** para guardar 125 KB de puntos, y la
  // última guardada cuesta seis veces más que la primera. Con la pantalla
  // apagada —o sea, corriendo— es cuando pasa. Un corredor avisó de que la app
  // se le cerraba "a los 60 minutos" y perdía el cierre del círculo.
  //
  // Así cada escritura cuesta lo mismo el minuto 1 que el 60, y juntarlas se
  // hace UNA vez al volver a la app.
  try {
    const clave = `${BG_BUFFER_KEY}:${Date.now()}:${contador++}`;
    await AsyncStorage.setItem(clave, JSON.stringify(readings));
  } catch {}
});

/** Para que dos tandas del mismo milisegundo no compartan clave. */
let contador = 0;

/** Tira TODO lo que haya dejado la tarea de fondo.
 *
 *  OJO: al pasar a una clave por tanda (13-oct-2026) el `removeItem` de
 *  siempre dejó de valer — solo borraba la clave vieja, y las nuevas se
 *  quedaban ahí para colarse en la carrera SIGUIENTE. Se limpia por prefijo. */
async function borrarBufferDeFondo(): Promise<void> {
  try {
    const todas = await AsyncStorage.getAllKeys();
    const mias = todas.filter(k => k === BG_BUFFER_KEY || k.startsWith(`${BG_BUFFER_KEY}:`));
    if (mias.length > 0) await AsyncStorage.multiRemove(mias);
  } catch {}
}

/** Recoge las tandas sueltas que dejó la tarea de fondo, en orden, y las borra.
 *
 *  Lee también la clave ANTIGUA (la de una sola bolsa): quien actualice la app
 *  con una carrera a medias tendría puntos guardados del modo viejo, y
 *  perderlos sería justo lo que se viene a evitar. */
async function loadAndClearPersistedBgBuffer(): Promise<GpsReading[]> {
  try {
    const todas = await AsyncStorage.getAllKeys();
    const mias = todas.filter(k => k.startsWith(`${BG_BUFFER_KEY}:`));
    const viejo = todas.includes(BG_BUFFER_KEY) ? [BG_BUFFER_KEY] : [];
    if (mias.length === 0 && viejo.length === 0) return [];

    // Por el número de la clave, que es la hora: AsyncStorage no promete orden.
    const orden = (k: string) => {
      const t = Number(k.split(':')[2]);
      return Number.isFinite(t) ? t : 0;
    };
    mias.sort((a, b) => orden(a) - orden(b) || a.localeCompare(b));

    const pares = await AsyncStorage.multiGet([...viejo, ...mias]);
    const puntos: GpsReading[] = [];
    for (const [, raw] of pares) {
      if (!raw) continue;
      try { puntos.push(...(JSON.parse(raw) as GpsReading[])); } catch {}
    }
    await AsyncStorage.multiRemove([...viejo, ...mias]);
    // Por si una tanda vieja se coló fuera de orden: el registro descarta los
    // repetidos, pero un punto con hora anterior le parecería un salto atrás.
    puntos.sort((a, b) => a.timestamp - b.timestamp);
    return puntos;
  } catch {
    return [];
  }
}

const DEFAULT_REGION = {
  latitude: 40.4168,
  longitude: -3.7038,
  latitudeDelta: 0.012,
  longitudeDelta: 0.012,
};

// Límites de España (incluye Canarias, Baleares)
const SPAIN_BOUNDS = {
  north: 43.85,   // Picos de Europa
  south: 27.5,    // Canarias sur
  west: -18.2,    // Canarias oeste
  east: 4.5,      // Baleares este
};

// ── Grid (10m × 10m cells, v1.8.0) ───────────────────────────────────────────
// MUST match the backend formula in apps/backend/src/routes/index.ts. Cells are
// 10m × 10m in Spain (varies by ±5% with latitude). The 10m size accommodates
// typical urban GPS drift (5-15m) — most readings fall in the same cell, so
// claims look like a clean blob instead of a noisy zigzag.
// Las constantes de la cuadrícula están en src/tracking/runTracker.ts.

// Tope de zoom para pintar celdas. Más allá, no se cargan y se avisa con el
// banner "Acércate para ver los territorios" (mismo umbral, ver
// onRegionChangeComplete: usar dos distintos hacía desaparecer el territorio
// sin avisar).
//
// Subido de 0.02 (~2 km) a 0.05 (~5,5 km): en un juego de territorio, ver tu
// barrio entero es lo normal, y con 2 km el mapa se vaciaba en cuanto te
// separabas un poco. No es una celda = un polígono — se fusionan con
// polygon-clipping antes de pintar — así que el coste sube mucho menos que el
// área. Aun así es el número a bajar si algún móvil va lento: se toca solo
// aquí, y hay que probarlo en Android y en iPhone.
const MAX_DELTA_FOR_CELLS = 0.05;

/** A cuántos cuadrados (de 10 m) se coge un logo de campaña al pasar: el MISMO
 *  número que `RADIO_LOGO` en el servidor (`services/objetos.ts`), que es quien
 *  lo da por bueno al guardar la carrera. Las calabazas y los fantasmas se
 *  cogen pisando su cuadrado, como siempre. */
const RADIO_LOGO = 2;
const DE_HALLOWEEN = ['calabaza', 'fantasma', 'zombi'];

/** Durante la carrera, los logos se vuelven a pedir al alejarse esto de donde
 *  se pidieron (ver pedirObjetosEnCarrera), y como mucho un intento cada tanto. */
const OBJETOS_RECARGA_M = 400;
const OBJETOS_RECARGA_MIN_MS = 15_000;

/** Metros entre dos puntos cercanos (aproximación plana: sobra para 400 m). */
const metrosAprox = (a: Coord, b: Coord) => {
  const dLat = (b.latitude - a.latitude) * 111_320;
  const dLng = (b.longitude - a.longitude) * 111_320 * Math.cos(a.latitude * Math.PI / 180);
  return Math.hypot(dLat, dLng);
};

const TERRITORIO_VACIO: MapTerritory = { duenos: [], tiras: [] };

/** Lo que se pinta en el mapa: una calabaza suelta, o un montón con cuántas
 *  lleva dentro. */
type GrupoObjetos = {
  clave: string;
  lat: number;
  lng: number;
  tipo: string;
  cuantos: number;
  /** El objeto, solo cuando el grupo es de uno: es el que se puede señalar. */
  solo: ObjetoMapa | null;
};

/** Ancho de la chincheta en píxeles, con aire. El dibujo mide 38 y el número
 *  le saca otros 7 por la derecha; el resto es el margen para que dos montones
 *  de casillas vecinas no se rocen. La cuenta se hace en PÍXELES y no en
 *  metros porque lo que se tapa se tapa en pantalla, no en el mundo. */
const ANCHO_CHINCHETA = 56;

/** Cuánto se arrastra un montón hacia el centro de su casilla.
 *
 *  Sin esto, dos montones de casillas vecinas pueden caer pegados al borde que
 *  comparten y salir uno encima del otro — justo lo que se venía a arreglar.
 *  Con 0,7 la distancia mínima entre dos montones es el 70% de la casilla
 *  (unos 39 px, el ancho del dibujo) y aun así cada uno se queda cerca de
 *  donde están de verdad sus calabazas. A 1 no se tocarían nunca, pero
 *  quedarían clavados en una cuadrícula y se notaría. */
const ARRASTRE_AL_CENTRO = 0.7;

/** Junta en uno los objetos que se taparían unos a otros.
 *
 *  Al alejar el mapa, veinte calabazas del mismo barrio caen en el mismo
 *  puñado de píxeles y salen amontonadas: no se ve ninguna entera y no hay
 *  forma de saber cuántas son ("quedan apelotonadas", Iban, 7-oct). Se parte
 *  el mapa en casillas del tamaño de una chincheta y lo que cae en la misma
 *  casilla sale como un montón con el número.
 *
 *  La casilla se mide en PANTALLA, así que al acercarte se encoge y los grupos
 *  se deshacen solos. De cerca no agrupa nada, que es como tiene que ser: ahí
 *  la calabaza es un sitio al que ir, no una estadística. */
function agruparObjetos(
  objetos: ObjetoMapa[],
  lngDelta: number,
  anchoPantalla: number,
): GrupoObjetos[] {
  if (objetos.length === 0) return [];
  // Cuántas celdas de 10 m ocupa una chincheta a este zoom.
  const celdasPorChincheta = (ANCHO_CHINCHETA / anchoPantalla) * (lngDelta / CELL_LNG_DEG);
  // Por debajo de una celda no hay nada que agrupar: dos objetos nunca
  // comparten celda, así que el bucle solo daría trabajo para nada.
  if (celdasPorChincheta <= 1) {
    return objetos.map(o => ({
      clave: `o${o.id}`,
      lat: (o.y + 0.5) * CELL_LAT_DEG,
      lng: (o.x + 0.5) * CELL_LNG_DEG,
      tipo: o.tipo,
      cuantos: 1,
      solo: o,
    }));
  }
  const paso = Math.ceil(celdasPorChincheta);
  const cajas = new Map<string, ObjetoMapa[]>();
  for (const o of objetos) {
    const k = `${Math.floor(o.x / paso)},${Math.floor(o.y / paso)}`;
    const v = cajas.get(k);
    if (v) v.push(o); else cajas.set(k, [o]);
  }
  const grupos: GrupoObjetos[] = [];
  for (const [k, v] of cajas) {
    if (v.length === 1) {
      const o = v[0];
      grupos.push({
        clave: `o${o.id}`,
        lat: (o.y + 0.5) * CELL_LAT_DEG,
        lng: (o.x + 0.5) * CELL_LNG_DEG,
        tipo: o.tipo,
        cuantos: 1,
        solo: o,
      });
      continue;
    }
    // El montón se pone en el medio de lo que lleva dentro —arrastrado hacia el
    // centro de su casilla— y enseña el dibujo de lo que más hay: un montón de
    // calabazas con cara de fantasma engaña.
    // Contando TODOS los tipos, no solo calabaza contra fantasma: un montón
    // de logos de una campaña salía con cara de fantasma.
    let sx = 0, sy = 0;
    const porTipo: Record<string, number> = {};
    for (const o of v) { sx += o.x; sy += o.y; porTipo[o.tipo] = (porTipo[o.tipo] ?? 0) + 1; }
    // A igualdad gana la calabaza, como antes: el montón no delata al fantasma.
    const tipo = Object.keys(porTipo).reduce((a, b) =>
      (porTipo[b] > porTipo[a] || (porTipo[b] === porTipo[a] && b === 'calabaza')) ? b : a);
    const [cx, cy] = k.split(',').map(Number);
    const centroX = (cx + 0.5) * paso;
    const centroY = (cy + 0.5) * paso;
    const mezcla = (medio: number, centro: number) =>
      medio + (centro - medio) * ARRASTRE_AL_CENTRO;
    grupos.push({
      clave: `g${k}`,
      lat: (mezcla(sy / v.length, centroY) + 0.5) * CELL_LAT_DEG,
      lng: (mezcla(sx / v.length, centroX) + 0.5) * CELL_LNG_DEG,
      tipo,
      cuantos: v.length,
      solo: null,
    });
  }
  return grupos;
}

/** Espera a una promesa, pero no para siempre.
 *
 *  `getCurrentPositionAsync` puede quedarse colgado sin resolver ni fallar —
 *  dentro de un edificio, con el GPS frío o con el ahorro de batería a tope—,
 *  y entonces el `await` no vuelve nunca y quien ha pulsado no ve NADA.
 *  Devuelve null al agotarse el tiempo, que es un resultado como otro
 *  cualquiera y se puede contar. */
function conTiempo<T>(promesa: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    promesa.catch(() => null),
    new Promise<null>(resolver => setTimeout(() => resolver(null), ms)),
  ]);
}

/** Ray-casting point-in-polygon. */
function pointInPolygonLatLng(lat: number, lng: number, poly: { latitude: number; longitude: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].latitude, yi = poly[i].longitude;
    const xj = poly[j].latitude, yj = poly[j].longitude;
    const intersect = ((yi > lng) !== (yj > lng)) && (lat < (xj - xi) * (lng - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Rasterize a closed polygon to the set of cells whose center falls inside it.
 *  Used when a runner closes a loop — every cell inside the loop becomes theirs. */
function rasterizePolygonToCells(polygon: { latitude: number; longitude: number }[]): { x: number; y: number }[] {
  if (polygon.length < 3) return [];
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const p of polygon) {
    if (p.latitude < minLat) minLat = p.latitude;
    if (p.latitude > maxLat) maxLat = p.latitude;
    if (p.longitude < minLng) minLng = p.longitude;
    if (p.longitude > maxLng) maxLng = p.longitude;
  }
  const sw = coordToCell(minLat, minLng);
  const ne = coordToCell(maxLat, maxLng);
  const cells: { x: number; y: number }[] = [];
  for (let y = sw.y; y <= ne.y; y++) {
    for (let x = sw.x; x <= ne.x; x++) {
      const cLat = (y + 0.5) * CELL_LAT_DEG;
      const cLng = (x + 0.5) * CELL_LNG_DEG;
      if (pointInPolygonLatLng(cLat, cLng, polygon)) cells.push({ x, y });
    }
  }
  return cells;
}

/** Caja visible en coordenadas de celda, redondeada hacia fuera a bloques.
 *
 *  El redondeo es lo que hace que mover el mapa un poco no dispare ningún
 *  recálculo: mientras sigas dentro del mismo bloque, la caja es la misma, la
 *  huella de cada dueño es la misma y los polígonos se reutilizan tal cual.
 *  BLOQUE = 64 celdas ≈ 640 m, y el margen evita que el territorio aparezca de
 *  golpe justo al borde de la pantalla. */
const VIEW_BLOCK = 64;
const VIEW_MARGIN = 0.6;
/** Límites de lo que se ve: norte, sur, este y oeste en grados. */
type VisibleBounds = { north: number; south: number; east: number; west: number };
function visibleCellBox(b: VisibleBounds): CellBox {
  const margenLat = (b.north - b.south) * VIEW_MARGIN / 2;
  const margenLng = (b.east - b.west) * VIEW_MARGIN / 2;
  const sw = coordToCell(b.south - margenLat, b.west - margenLng);
  const ne = coordToCell(b.north + margenLat, b.east + margenLng);
  const bloque = (v: number, arriba: boolean) =>
    (arriba ? Math.ceil((v + 1) / VIEW_BLOCK) : Math.floor(v / VIEW_BLOCK)) * VIEW_BLOCK;
  return {
    x0: bloque(sw.x, false), x1: bloque(ne.x, true),
    y0: bloque(sw.y, false), y1: bloque(ne.y, true),
  };
}
const sameBox = (a: CellBox | null, b: CellBox) =>
  !!a && a.x0 === b.x0 && a.x1 === b.x1 && a.y0 === b.y0 && a.y1 === b.y1;
// El filtro GPS, la auto-pausa y el anti-deriva están en src/tracking/runTracker.ts.

const MAP_STYLE = [
  { elementType: 'geometry', stylers: [{ color: '#1a1a2e' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#999999' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#1a1a2e' }] },
  { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#2a2a4a' }] },
  { featureType: 'road.arterial', elementType: 'geometry', stylers: [{ color: '#333355' }] },
  { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#3d3d66' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#161633' }] },
  { featureType: 'poi', stylers: [{ visibility: 'off' }] },
  { featureType: 'transit', stylers: [{ visibility: 'off' }] },
  { featureType: 'landscape', elementType: 'geometry', stylers: [{ color: '#16213e' }] },
];

/** Color del rival generado vía HSL para garantizar diversidad. El espacio
 *  HSL nos da infinitos tonos distintos en vez de chocar con un palette
 *  de 10 colores fijos. Pasamos `owner_id` (UUID) como seed cuando esté
 *  disponible — más único que el display_name y estable entre sesiones.
 *
 *  - Saturación 70%, luminosidad 55% → siempre se ve bien sobre el mapa oscuro
 *  - Saltamos el rango 0-50° (rojo-naranja) para no chocar con TU naranja (#FF6600 ≈ 24°)
 *  - Resultado: dos rivales distintos casi nunca tienen el mismo color. */
/** HSL a hexadecimal.
 *
 *  Hace falta porque el color se devuelve en HEXADECIMAL y no como
 *  `hsl(...)`: al dibujar el territorio se le pega la transparencia detrás
 *  (`#4A7BE880`), y eso solo funciona con hexadecimal. Con `hsl(220, 70%,
 *  55%)80` sale una cadena que no es un color, el mapa la da por opaca y el
 *  territorio del rival tapaba las calles. El tuyo no, porque siempre fue
 *  `#FF5500`. */
function hslAHex(h: number, s: number, l: number): string {
  const a = s * Math.min(l, 1 - l);
  const canal = (n: number) => {
    const k = (n + h / 30) % 12;
    const v = l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
    return Math.round(255 * v).toString(16).padStart(2, '0');
  };
  return `#${canal(0)}${canal(8)}${canal(4)}`;
}

function getRivalColor(seed: string): string {
  if (!seed) return hslAHex(220, 0.7, 0.55); // azul fallback
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash) + seed.charCodeAt(i);
    hash |= 0;
  }
  // Hue en [50, 360) — salta el rojo-naranja del usuario propio.
  const hue = 50 + (Math.abs(hash) % 310);
  return hslAHex(hue, 0.7, 0.55);
}

interface Coord { latitude: number; longitude: number; }
interface ConqueredZone { coords: Coord[]; area: number; points: number; }

interface Props {
  user: { username: string; id: string } | null;
  onNavigateToShop?: () => void;
}

// Conversiones Coord[] <-> polygon-clipping format [lng, lat][]
type Ring = [number, number][];
function coordsToRing(coords: Coord[]): Ring {
  return coords.map(c => [c.longitude, c.latitude]);
}
function ringToCoords(ring: Ring): Coord[] {
  return ring.map(([lng, lat]) => ({ latitude: lat, longitude: lng }));
}

/** Unión de dos polígonos */
function polyUnion(a: Coord[], b: Coord[]): Coord[][] {
  try {
    const result = polygonClipping.union(
      [coordsToRing(a)],
      [coordsToRing(b)]
    );
    return result.map(poly => ringToCoords(poly[0]));
  } catch { return [a]; }
}

/** Bounding box rápido de un polígono */
function polyBBox(coords: Coord[]): { minLat: number; maxLat: number; minLng: number; maxLng: number } {
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const c of coords) {
    if (c.latitude < minLat) minLat = c.latitude;
    if (c.latitude > maxLat) maxLat = c.latitude;
    if (c.longitude < minLng) minLng = c.longitude;
    if (c.longitude > maxLng) maxLng = c.longitude;
  }
  return { minLat, maxLat, minLng, maxLng };
}

/** ¿Se solapan dos bounding boxes? */
function bboxOverlap(
  a: { minLat: number; maxLat: number; minLng: number; maxLng: number },
  b: { minLat: number; maxLat: number; minLng: number; maxLng: number },
): boolean {
  return a.minLat <= b.maxLat && a.maxLat >= b.minLat &&
         a.minLng <= b.maxLng && a.maxLng >= b.minLng;
}

/** Sutherland-Hodgman polygon clipping — intersección de dos polígonos (fallback) */
function clipPolygons(subject: Coord[], clip: Coord[]): Coord[] {
  let output = [...subject];
  for (let i = 0; i < clip.length && output.length > 0; i++) {
    const input = [...output];
    output = [];
    const edgeStart = clip[i];
    const edgeEnd = clip[(i + 1) % clip.length];
    for (let j = 0; j < input.length; j++) {
      const current = input[j];
      const prev = input[(j + input.length - 1) % input.length];
      const currInside = isInsideEdge(current, edgeStart, edgeEnd);
      const prevInside = isInsideEdge(prev, edgeStart, edgeEnd);
      if (currInside) {
        if (!prevInside) {
          const inter = lineIntersect(prev, current, edgeStart, edgeEnd);
          if (inter) output.push(inter);
        }
        output.push(current);
      } else if (prevInside) {
        const inter = lineIntersect(prev, current, edgeStart, edgeEnd);
        if (inter) output.push(inter);
      }
    }
  }
  return output;
}

function isInsideEdge(p: Coord, edgeStart: Coord, edgeEnd: Coord): boolean {
  return (edgeEnd.longitude - edgeStart.longitude) * (p.latitude - edgeStart.latitude) -
         (edgeEnd.latitude - edgeStart.latitude) * (p.longitude - edgeStart.longitude) >= 0;
}

function lineIntersect(a1: Coord, a2: Coord, b1: Coord, b2: Coord): Coord | null {
  const d1 = { latitude: a2.latitude - a1.latitude, longitude: a2.longitude - a1.longitude };
  const d2 = { latitude: b2.latitude - b1.latitude, longitude: b2.longitude - b1.longitude };
  const cross = d1.latitude * d2.longitude - d1.longitude * d2.latitude;
  if (Math.abs(cross) < 1e-12) return null;
  const t = ((b1.latitude - a1.latitude) * d2.longitude - (b1.longitude - a1.longitude) * d2.latitude) / cross;
  return {
    latitude: a1.latitude + t * d1.latitude,
    longitude: a1.longitude + t * d1.longitude,
  };
}

/** Douglas-Peucker path simplification — reduce puntos conservando la forma */
function simplifyPath(points: Coord[], tolerance: number): Coord[] {
  if (points.length <= 3) return points;
  let maxDist = 0;
  let maxIdx = 0;
  const first = points[0];
  const last = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const d = perpendicularDist(points[i], first, last);
    if (d > maxDist) { maxDist = d; maxIdx = i; }
  }
  if (maxDist > tolerance) {
    const left = simplifyPath(points.slice(0, maxIdx + 1), tolerance);
    const right = simplifyPath(points.slice(maxIdx), tolerance);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

function perpendicularDist(point: Coord, lineStart: Coord, lineEnd: Coord): number {
  const dx = lineEnd.latitude - lineStart.latitude;
  const dy = lineEnd.longitude - lineStart.longitude;
  if (dx === 0 && dy === 0) {
    return Math.sqrt((point.latitude - lineStart.latitude) ** 2 + (point.longitude - lineStart.longitude) ** 2);
  }
  const t = ((point.latitude - lineStart.latitude) * dx + (point.longitude - lineStart.longitude) * dy) / (dx * dx + dy * dy);
  const tc = Math.max(0, Math.min(1, t));
  const projLat = lineStart.latitude + tc * dx;
  const projLng = lineStart.longitude + tc * dy;
  return Math.sqrt((point.latitude - projLat) ** 2 + (point.longitude - projLng) ** 2);
}

// Calcula el área del polígono en km²
function polygonArea(coords: Coord[]): number {
  let area = 0;
  const n = coords.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area += coords[i].longitude * coords[j].latitude;
    area -= coords[j].longitude * coords[i].latitude;
  }
  // Convertir a km² aproximado
  return Math.abs(area) * 111 * 111 * Math.cos(coords[0].latitude * Math.PI / 180) / 2;
}


/** Una fila del desglose de puntos del resumen post-carrera. `highlight` pinta
 *  el valor en naranja (para multiplicadores, que son lo "premium"). */
function BreakdownRow({ label, value, hint, highlight, malo }:
  { label: string; value: string; hint?: string; highlight?: boolean; malo?: boolean }) {
  return (
    <View style={styles.breakdownRow}>
      <View style={{ flex: 1 }}>
        <Text style={styles.breakdownLabel}>{label}</Text>
        {hint ? <Text style={styles.breakdownHint}>{hint}</Text> : null}
      </View>
      {/* `malo` pinta la cifra en rojo. Lo que resta no puede salir del mismo
          color que lo que suma. */}
      <Text style={[styles.breakdownValue, highlight && styles.breakdownValueHi, malo && styles.breakdownValueMalo]}>
        {value}
      </Text>
    </View>
  );
}

export default function MapScreen({ user, onNavigateToShop }: Props) {
  // Los sonidos de los logos, cargados de antemano: el primero que pilles no
  // debe llegar tarde.
  useEffect(() => { prepararSonidosLogo(); }, []);
  const [isRunning, setIsRunning] = useState(false);
  const [runTime, setRunTime] = useState(0);
  // `distance` es la distancia OFICIAL, ahora medida por velocidad GPS (Doppler):
  // integramos speed×dt en vez de sumar saltos de posición (inmune al zigzag de
  // drift que inflaba la distancia 3×). Ver handleLocationUpdate.
  const [distance, setDistance] = useState(0);
  // Método VIEJO (suma de saltos de posición) en paralelo. SOLO para comparar
  // con el nuevo en el resumen y validar cuál acierta en este móvil. Temporal.
  const [distancePosDelta, setDistancePosDelta] = useState(0);
  const [currentPath, setCurrentPath] = useState<Coord[]>([]);
  const [conqueredZones, setConqueredZones] = useState<ConqueredZone[]>([]);
  const [totalPoints, setTotalPoints] = useState(0);
  const [totalXP, setTotalXP] = useState(0);
  // Celdas robadas a rivales en total (vida del usuario). Usado para el
  // desbloqueo progresivo de taunts: cada 10 robos desbloquea el siguiente
  // mensaje y la siguiente respuesta. Se refresca tras cada saveRun.
  const [totalSteals, setTotalSteals] = useState(0);
  // Calabazas recogidas: cada una abre un mensaje de Halloween. Se pide junto
  // con el resto de las cifras y se refresca tras cada carrera, que es cuando
  // el servidor decide si has pisado alguna.
  const [calabazas, setCalabazas] = useState(0);
  // Halloween lo enciende el panel, no la fecha del teléfono: la versión con
  // las calabazas se publica semanas antes y Apple aprueba cuando quiere.
  const [halloweenActivo, setHalloweenActivo] = useState(false);
  /** Hay una campaña de marca para este corredor: los objetos del mapa se ven
   *  aunque Halloween esté apagado. */
  const [campanaActiva, setCampanaActiva] = useState(false);
  // True mientras saveRun + loadCells están en vuelo después de pulsar STOP.
  // Mostramos LoadingScreen para que el usuario sienta que algo está pasando
  // entre pulsar STOP y aparecer el resumen.
  const [savingRun, setSavingRun] = useState(false);
  const [runSummary, setRunSummary] = useState<{
    visible: boolean; distance: number; distancePosDelta?: number; time: number; points: number; xp: number; zones: number;
    breakdown?: {
      kmPoints: number; cellPoints: number; newCells?: number; stolenCells?: number;
      loopBonus: number; streakMultiplier: number; pbMultiplier: number;
      streakDays: number; beatPB: boolean; dobleBienvenida?: boolean;
      objetos?: number; puntosObjetos?: number;
      calabazas?: number; puntosCalabazas?: number;
      /** Un número por cada fantasma pisado: lo que le tocó a cada uno. */
      fantasmas?: number[]; puntosFantasmas?: number;
      /** Los logos de una campaña de marca cogidos por el camino. */
      campana?: { nombre: string; cuantos: number; puntos: number } | null;
      cercadas?: number; puntosCerco?: number;
      tope?: number; topeAplicado?: boolean; puntosBrutos?: number;
    } | null;
  } | null>(null);
  const [loopDetected, setLoopDetected] = useState(false);
  // Espejo síncrono de "¿se cerró un círculo en esta carrera?". loopDetected es
  // state (async) y stopRun necesita leer el valor al vuelo para mandar
  // `loopClosed` al backend, que calcula el bono de loop autoritativo. Se pone
  // a true dentro de closeLoop y se resetea al iniciar carrera.
  const loopClosedRef = useRef(false);
  // Grid (v2): cells claimed in the current run live in a Set keyed by "x,y".
  // The polygon system above still runs in parallel during the v1.5 → v1.6 transition
  // until we're confident enough to delete it.
  const claimedCellsRef = useRef<Set<string>>(new Set());
  const [claimedCellsTick, setClaimedCellsTick] = useState(0); // bump to force re-render
  // Generación de polígonos: se incrementa SOLO cuando hay un cambio "duro"
  // de fuente de datos (al terminar una carrera, tras reload de cells). Su
  // función es entrar en la key de cada <Polygon> para forzar a RN-Maps a
  // desmontar y remontar TODOS los polígonos, en vez de reusar la instancia
  // anterior (que a veces cachea el render y se queda con coords obsoletos
  // — el bug "rejilla de celdas" que pedía cerrar/abrir la app). Ojo: no
  // bumpear durante la carrera, RN-Maps reusa polígonos eficientemente
  // mientras solo crecen.
  const [polygonGeneration, setPolygonGeneration] = useState(0);
  // Defensa extra contra el bug "rejilla solapada": al terminar una carrera
  // ocultamos TODOS los polígonos durante un frame antes de remontarlos. El
  // unmount completo (no por cambio de key, que RN-Maps a veces ignora a
  // nivel nativo) fuerza a la capa nativa de Google Maps a destruir las
  // instancias Polygon viejas. Luego el `true` las monta limpias. Esto pasa
  // detrás del LoadingScreen (`savingRun`), así que el usuario no ve flicker.
  const [polygonsVisible, setPolygonsVisible] = useState(true);
  // Tarjeta para compartir en redes. Se rellena al terminar la carrera (con la
  // captura del mapa y los robos) y se abre desde el botón del resumen.
  const [shareCard, setShareCard] = useState<ShareRunData | null>(null);
  const [shareVisible, setShareVisible] = useState(false);
  // True mientras el botón de refrescar el mapa está recargando. Deshabilita el
  // botón y muestra spinner para evitar dobles toques.
  const [refreshingMap, setRefreshingMap] = useState(false);
  // Registro de la carrera en curso: distancia, celdas, auto-pausa. La lógica
  // está en src/tracking/runTracker.ts y se comprueba con `npm run test:gps`.
  const trackerRef = useRef<RunTracker | null>(null);
  const handleReadingRef = useRef<(r: GpsReading, live: boolean) => ReadingOutcome | null>(() => null);
  const [territorio, setTerritorio] = useState<MapTerritory>(TERRITORIO_VACIO);
  /** Objetos del mapa (calabazas). Son un extra: si no llegan, el mapa va
   *  igual. Se guardan también en una referencia porque el aviso de "la has
   *  cogido" se comprueba dentro del manejador del GPS, que no ve el estado. */
  const [objetos, setObjetos] = useState<ObjetoMapa[]>([]);
  const objetosRef = useRef<ObjetoMapa[]>([]);
  /** Dónde se pidieron los logos por última vez DURANTE la carrera, y cuándo
   *  se intentó (ver pedirObjetosEnCarrera). Null = aún no en esta carrera. */
  const objetosCarreraRef = useRef<{ latitude: number; longitude: number } | null>(null);
  const objetosIntentoRef = useRef(0);
  // Las chinchetas de las calabazas necesitan un rato "en directo" al nacer.
  //
  // react-native-maps, con tracksViewChanges={false}, dibuja la chincheta UNA
  // vez en el instante en que se crea y no la vuelve a mirar. En Android eso
  // pasa antes de que la imagen de la calabaza haya terminado de cargar, así
  // que captura un cuadro VACÍO y se queda así: calabazas invisibles hasta que
  // mueves el mapa (lo que crea chinchetas nuevas) y que vuelven a
  // desaparecer. En iPhone no ocurre, por eso allí se veían bien.
  //
  // La solución es dejarlas en directo un segundo largo cada vez que cambia la
  // lista, y apagarlo después: tenerlo siempre encendido redibuja cada
  // chincheta en cada fotograma y hunde el mapa.
  const [objetosEnDirecto, setObjetosEnDirecto] = useState(true);
  const [objetoCogido, setObjetoCogido] = useState<ObjetoMapa | null>(null);
  /** Zona de la que se calculan y dibujan los territorios. El servidor manda
   *  bastante más de lo que cabe en pantalla (redondea a casillas de 1,3 km
   *  para poder reutilizar la respuesta entre usuarios), y calcular la forma de
   *  todo eso era trabajo tirado: con mucha gente en el mapa, medio segundo de
   *  tirón cada vez que mueves el dedo. */
  const [viewBox, setViewBox] = useState<CellBox | null>(null);
  /** Polígonos ya calculados por dueño. Al mover el mapa, los dueños cuyas
   *  celdas no han cambiado se reutilizan en vez de recalcularse. */
  const unionCacheRef = useRef(new Map<string, { firma: string; polys: UnionedPolygon[] }>());
  const [selectedZone, setSelectedZone] = useState<RemoteZone | null>(null);
  // Modal de "aviso destacado" (prominent disclosure) que Google Play exige
  // mostrar ANTES de invocar el diálogo del sistema para
  // ACCESS_BACKGROUND_LOCATION. La política requiere que el usuario haga
  // una acción afirmativa explícita dentro de la app reconociendo qué datos
  // se recogen y por qué. Sin esto, rechazo automático en revisión.
  const [bgDisclosureVisible, setBgDisclosureVisible] = useState(false);
  // Aviso destacado equivalente para el permiso de ubicación FOREGROUND.
  // Rechazo de Google (jul-2026, "Divulgación insuficiente y poco destacada"):
  // pedíamos ACCESS_FINE_LOCATION a pelo al montar el mapa, sin divulgación
  // previa dentro de la app. TODO diálogo de permiso de ubicación debe ir
  // precedido inmediatamente de su aviso. Se resuelve como promesa para
  // poder await-ear la decisión del usuario en los flujos async.
  const [fgDisclosureVisible, setFgDisclosureVisible] = useState(false);
  const fgDisclosureResolveRef = useRef<((accepted: boolean) => void) | null>(null);
  const [userXP, setUserXP] = useState(0);
  const [mapRegion, setMapRegion] = useState(DEFAULT_REGION);
  const [cityName, setCityName] = useState('...');
  const [mapLoading, setMapLoading] = useState(true);
  const [popup, setPopup] = useState<{ visible: boolean; type: PopupType; points: number; rivalName?: string }>({
    visible: false, type: 'conquered', points: 0,
  });
  const [showTaunts, setShowTaunts] = useState(false);
  // Taunt inbox: unread items from backend. Processed one at a time — show
  // currentTaunt, when user dismisses or responds, advance to the next one.
  const [tauntQueue, setTauntQueue] = useState<TauntInbox[]>([]);
  const [currentTaunt, setCurrentTaunt] = useState<TauntInbox | null>(null);
  // When responding to a robo_notif or a received taunt, this stores the target
  // user and run so the TauntSelector knows where to send the message.
  const [tauntTarget, setTauntTarget] = useState<{ toUserId: string; toName: string; runId: string | null; mode: 'taunt' | 'response'; notifId?: string; varios?: Ladron[] } | null>(null);
  const [selectedRivalZone, setSelectedRivalZone] = useState<RemoteZone | null>(null);
  // Marcador de territorio del rival cuya zona acabas de tocar. Se pide al
  // abrir la tarjeta, no junto a las celdas: es una consulta por usuario y no
  // tiene sentido calcularla para todos los que salen en pantalla.
  // Fotos de perfil por dueño. Llegan aparte de las celdas porque son la
  // imagen en base64, no una URL: repetirlas por celda disparaba el tamaño de
  // la respuesta a decenas de MB.
  const ownerAvatarsRef = useRef<Record<string, string | null>>({});
  const [zoomedOutTooMuch, setZoomedOutTooMuch] = useState(false);
  /** El botón de centrar está buscándote. Sin esto no se distingue "no ha
      funcionado" de "está tardando", que es justo lo que pasaba. */
  const [centrando, setCentrando] = useState(false);
  /** El zoom, redondeado a escalones, para agrupar las calabazas al pintar.
   *  Redondeado a propósito: `currentDelta` es una referencia y no repinta, y
   *  guardar el valor exacto repintaría el mapa en cada fotograma del gesto. */
  const [escalonZoom, setEscalonZoom] = useState(0);
  const [buscadorAbierto, setBuscadorAbierto] = useState(false);
  /** La ciudad que estás MIRANDO, si no es la tuya. Solo para el cartelito:
      `cityName` no se toca porque es la que se guarda con la carrera, y mirar
      Madrid un momento no puede hacer que tu carrera salga en Madrid. */
  const [ciudadMirando, setCiudadMirando] = useState<string | null>(null);
  const [speedWarning, setSpeedWarning] = useState(false);
  // Aviso de señal: si durante la carrera no entra ningún punto válido, el
  // cronómetro corre pero no se registra NADA, y el usuario no se entera hasta
  // el final —cuando la carrera se descarta por "demasiado corta" y se pierde.
  // Esto lo dice en cuanto pasan 25 segundos sin una lectura utilizable.
  const [gpsWeak, setGpsWeak] = useState(false);
  /** Durante la carrera se puede cambiar entre la pantalla de datos (tiempo,
   *  km, frase) y el mapa, para ver por dónde vas. En el mapa, el botón de
   *  empezar se convierte en los controles de la carrera. */
  const [showRunMap, setShowRunMap] = useState(false);
  /** Arranque de carrera EN VUELO: desde que se pulsa INICIAR (o «Aceptar y
   *  continuar» en el aviso de permiso) hasta que la carrera está en marcha.
   *
   *  En iPhone con la ubicación en «Mientras se usa», la primera carrera tras
   *  abrir la app tarda 1,5 s en arrancar (lo que espera expo-location a ver si
   *  iOS saca su diálogo de «Permitir siempre»). En ese rato el mapa seguía
   *  enseñando INICIAR CARRERA como si no se hubiera pulsado nada, se podía
   *  volver a pulsar (cae justo debajo de «Aceptar y continuar») y podía
   *  colarse un cartel de robo: las dos cosas dejaban la carrera en marcha SIN
   *  pantalla de carrera y sin PARAR (24-dic-2026). Mientras dura: el botón
   *  dice EMPEZANDO…, no admite otro toque y los carteles esperan.
   *
   *  La referencia guarda la HORA y caduca sola (TOPE_ARRANQUE_MS): pase lo
   *  que pase en el arranque, el botón de empezar no se queda muerto. */
  const [arranqueDesde, setArranqueDesde] = useState(0);
  const arrancando = arranqueDesde > 0;
  const arranqueDesdeRef = useRef(0);
  const marcarArrancando = (si: boolean) => {
    const desde = si ? Date.now() : 0;
    arranqueDesdeRef.current = desde;
    setArranqueDesde(desde);
  };
  const hayArranqueEnVuelo = () =>
    arranqueDesdeRef.current > 0 && Date.now() - arranqueDesdeRef.current < TOPE_ARRANQUE_MS;
  useEffect(() => {
    if (!arranqueDesde) return;
    const t = setTimeout(() => setArranqueDesde(0), TOPE_ARRANQUE_MS);
    return () => clearTimeout(t);
  }, [arranqueDesde]);
  /** Si ya hemos avisado de que no hay señal, para vibrar solo en los cambios
   *  y no cada vez que el vigilante comprueba. */
  const gpsWarnedRef = useRef(false);
  /** El zoom de la cámara se fija una sola vez por carrera (ver más abajo). */
  const runCameraSetRef = useRef(false);
  const lastGoodPointRef = useRef<number>(0);
  const gpsWatchTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const [currentSpeed, setCurrentSpeed] = useState(0);
  // Frase motivacional que rota cada minuto durante la carrera (sustituye km/h).
  const [runPhrase, setRunPhrase] = useState(() => randomPhrase());
  useEffect(() => {
    if (!isRunning) return;
    setRunPhrase(p => randomPhrase(p));
    const id = setInterval(() => setRunPhrase(p => randomPhrase(p)), 60000);
    return () => clearInterval(id);
  }, [isRunning]);

  // La carrera que se quedó sin mandar, al abrir la app.
  //
  // Si el móvil se quedó sin cobertura, o la app se cerró mientras guardaba
  // —le pasó a Oriol15 el 4-oct con una carrera larga—, la carrera está
  // esperando en el disco. Se manda aquí y se borra si el servidor la acepta.
  //
  // Si vuelve a fallar se queda donde está y se reintentará la próxima vez: no
  // se borra jamás sin confirmación, que es justo el fallo que había.
  useEffect(() => {
    let cancelado = false;
    // Si esa copia es la de una carrera que SE ESTÁ guardando ahora mismo (la
    // pantalla se rehízo entre PARAR y la respuesta), no se manda otra vez:
    // contaría doble. Si ese envío falla, la copia se queda y se manda la
    // próxima vez que se abra la app.
    if (guardandoCarrera > 0) return;
    (async () => {
      let guardada: string | null = null;
      try { guardada = await AsyncStorage.getItem(CARRERA_PENDIENTE); } catch { return; }
      // Otra vez DESPUÉS de leer el disco (23-oct-2026, medido en el emulador:
      // dos POST /runs de la misma carrera, y el servidor aceptó los dos). La
      // marca de arriba solo la ponía stopRun, y la lectura tarda: si la
      // pantalla se rehacía mientras este mismo envío iba de camino, la nueva
      // leía la copia, no veía ninguna marca y la mandaba otra vez.
      if (!guardada || cancelado || guardandoCarrera > 0) return;
      // Este envío también cuenta como "guardándose", hasta que la copia se
      // borra (o falla): así una pantalla rehecha entretanto no la repite.
      guardandoCarrera++;
      try {
        // Una vuelta grande se guardó apretada (ver copiaCarrera): aquí vuelve
        // a ser la carrera de siempre, con todas sus casillas.
        const carrera = soltarCarrera<CellRunPayload>(guardada);
        const res = await api.saveRun(carrera);
        await borrarCopiaSiEsLaMisma(guardada);
        if (cancelado) return;
        // `duplicate` llega cuando esa carrera ya estaba guardada: el envío sí
        // había llegado y lo que falló fue la respuesta. Tampoco hay que
        // avisar de nada, pero la copia sobra igual.
        if (!res?.duplicate) {
          Alert.alert(
            'Carrera recuperada',
            'La carrera que no se pudo guardar ya está contada. No has perdido nada.',
          );
          loadCells();
        }
      } catch (e) {
        console.warn('[pendiente] no se pudo mandar todavía:', e);
      } finally {
        guardandoCarrera--;
      }
    })();
    return () => { cancelado = true; };
  }, []);
  const [isPaused, setIsPaused] = useState(false);
  // Splits (parciales): pace per completed km. Recorded when distance crosses an integer km.
  const [splits, setSplits] = useState<{ km: number; paceSecs: number }[]>([]);
  const splitsTrackingRef = useRef({ lastKm: 0, lastTime: 0 });
  const speedWarningTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const invalidSegments = useRef(0);
  const isRunningRef = useRef(false);
  const handleLocationUpdateRef = useRef<(loc: Location.LocationObject) => void>(() => {});

  const autoPauseTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  // Auto-pause silencioso: a los 20s sin movimiento la carrera se pausa sola
  // (sin modal). Cuando el GPS detecta que vuelves a moverte, se reanuda sola.
  // No es lo mismo que `isPaused` (pausa manual con el botón): el manual mantiene
  // la pausa hasta que pulses Reanudar; el auto se reanuda con movimiento.
  const [isAutoPaused, setIsAutoPaused] = useState(false);

  // Splits tracker: each time distance crosses an integer km, record the pace
  // for that km (current runTime minus the time at the previous km marker).
  useEffect(() => {
    if (!isRunning) return;
    const newKm = Math.floor(distance);
    if (newKm > splitsTrackingRef.current.lastKm && newKm > 0) {
      const paceSecs = runTime - splitsTrackingRef.current.lastTime;
      setSplits(prev => [...prev, { km: newKm, paceSecs }]);
      splitsTrackingRef.current = { lastKm: newKm, lastTime: runTime };
    }
  }, [distance, runTime, isRunning]);

  // Al volver a la app durante una carrera: cronómetro al día y repaso de los
  // puntos que la tarea de fondo dejó en disco. Eso solo pasa si corrió sin
  // nadie escuchando; lo normal es que lleguen en directo (bgReadingsListener).
  useEffect(() => {
    const handleAppState = async (nextState: AppStateStatus) => {
      if (!isRunningRef.current || nextState !== 'active') return;
      // Lo corrido con la pantalla apagada, pintado de una vez (ver
      // appALaVista). Antes que nada: es lo que el corredor viene a mirar.
      // Solo usa referencias y setters, así que vale la del primer pintado.
      pintarCarrera();
      // Check for new robo notifications and incoming taunts.
      checkUnreadTaunts();
      // Force-recompute runTime from Date.now() math — catches up the timer
      // if the JS thread was suspended while the screen was off.
      if (runStartTimeRef.current) setRunTime(computeRunTime());

      // Si la tarea de fondo no está encendida (falló al empezar y también al
      // reintentar), se vuelve a encender aquí — salvo en pausa MANUAL, que la
      // apaga a propósito. OJO: esto NO ve un servicio que Android haya
      // tumbado con la tarea aún registrada — hasStartedLocationUpdatesAsync
      // solo mira si la tarea está registrada, no si el servicio sigue vivo.
      // Eso queda para después de Halloween (§14). Sin borrar el disco: lo que
      // haya ahí es de esta carrera y se recoge justo debajo. Sin esto, con la
      // pantalla apagada no se registraba nada y no había forma de saberlo.
      // Y se vuelve a mirar después del `await`: si entretanto se ha parado o
      // pausado, encenderla dejaría el servicio huérfano.
      const c = carreraViva;
      if (c && !c.enPausa) {
        try {
          const encendida = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
          if (!encendida && carreraViva === c && !c.enPausa) {
            console.warn('[BG Location] apagada con la carrera en marcha; se vuelve a encender');
            await arrancarTareaDeFondo();
          }
        } catch (e) {
          console.warn('[BG Location] no se pudo comprobar al volver a la app:', e);
        }
      }

      const persisted = await loadAndClearPersistedBgBuffer();
      persisted.sort((a, b) => a.timestamp - b.timestamp);
      // Solo lo de ESTA carrera. Si quedaran puntos de una anterior —porque la
      // app murió sin poder limpiarlos— meterlos aquí le sumaría a la de ahora
      // un trozo que nadie ha corrido hoy.
      const arranque = runStartTimeRef.current ?? 0;
      for (const r of persisted) {
        if (r.timestamp < arranque) continue;
        handleReadingRef.current(r, false);
      }

      // Reanudar el vigilante de primer plano si se perdió. vigilarPosicion
      // no lo arranca en PAUSA: antes, volver a la app con la carrera en pausa
      // lo encendía, y eso pasa siempre que Android rehace la pantalla.
      if (isRunningRef.current) vigilarPosicion();
    };

    const sub = AppState.addEventListener('change', handleAppState);
    // El oyente de fondo NO se toca aquí: si hay carrera viva tiene que seguir
    // recogiendo puntos sin pantalla (ver el efecto de desmontaje, más abajo).
    return () => { sub.remove(); };
  }, []);

  /** Al abrir la app: si quedó un seguimiento de ubicación en marcha, matarlo.
   *
   *  Si Android tumba la app a mitad de carrera, `stopRun` nunca llega a
   *  ejecutarse y el servicio de ubicación SIGUE VIVO: el corredor se queda con
   *  "CORRR — Carrera en curso · Registrando tu recorrido" en la barra para
   *  siempre, gastando batería, con la app cerrada y sin forma de pararlo más
   *  que desinstalando. Lo contó un corredor el 14-oct-2026 con una foto.
   *
   *  OJO, que esto ya mató carreras vivas (23-oct-2026): montarse NO quiere
   *  decir que el JavaScript haya arrancado de cero. Android puede destruir la
   *  ventana con la carrera en marcha y React Native vuelve a montar la
   *  pantalla con el mismo JavaScript; esto paraba entonces la tarea de fondo
   *  de una carrera VIVA y Android tiraba los puntos retenidos ("Task or
   *  consumer not found"). Por eso, si hay carrera viva, se retoma y no se
   *  para nada. Solo sin carrera viva es de verdad un huérfano: el proceso
   *  arrancó de cero.
   *
   *  El buffer NO se toca: esos puntos son lo único que queda de lo que
   *  corrió, y tirarlos cierra la puerta a devolvérselo. */
  useEffect(() => {
    montadoRef.current = true;
    const viva = carreraViva;
    if (viva) {
      restaurarCarreraViva(viva);
      return;
    }
    pararSeguimientoHuerfano();
  }, []);

  // Las animaciones del antiguo loading screen (pulseAnim + rotateAnim)
  // se eliminaron al reemplazar el spinner inline por el componente
  // <LoadingScreen />. Éste tiene su propia Animated.Value interna del aro
  // que gira, así que los Animated.loop de aquí eran código muerto
  // gastando ciclos sin renderizar nada.

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Wall-clock-based timer state: setInterval misses ticks when the JS thread is
  // suspended (screen off, deep doze). By recomputing runTime from Date.now()
  // every tick, we self-heal — the next interval that fires will jump straight
  // to the correct elapsed time. AppState 'active' also forces a recompute.
  const runStartTimeRef = useRef<number | null>(null);
  const pauseStartedAtRef = useRef<number | null>(null);
  const pausedAccumulatedRef = useRef<number>(0);
  const computeRunTime = () => {
    if (!runStartTimeRef.current) return 0;
    const pausedNow = pauseStartedAtRef.current ? Date.now() - pauseStartedAtRef.current : 0;
    return Math.floor((Date.now() - runStartTimeRef.current - pausedAccumulatedRef.current - pausedNow) / 1000);
  };
  const locationRef = useRef<any>(null);
  const pathRef = useRef<Coord[]>([]);
  const [pathSegments, setPathSegments] = useState<Coord[][]>([]);
  /** Espejo síncrono de pathSegments, para dejarlo en la carrera viva al
   *  desmontar: el estado puede ir un pintado por detrás. */
  const segmentosRef = useRef<Coord[][]>([]);
  /** Lo último pintado de la carrera, para dejarlo en la carrera viva al
   *  desmontar (el desmontaje no ve el estado actual, solo referencias). */
  const pintadoRef = useRef({ totalPoints, conqueredZones });
  pintadoRef.current = { totalPoints, conqueredZones };
  /** Al retomar la carrera viva, el vigilante de primer plano espera hasta
   *  esta hora (ver restaurarCarreraViva), y este es su aplazamiento. */
  const vigilarDesdeRef = useRef(0);
  const vigilarLuegoRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Si esta pantalla sigue montada. Un `await` del GPS que vuelve después de
   *  desmontarse no puede dejar un vigilante colgado de una pantalla muerta. */
  const montadoRef = useRef(true);
  /** Hay un watchPositionAsync en camino: que no se pidan dos a la vez (al
   *  volver a la app lo piden la restauración y el cambio de estado). */
  const vigilandoRef = useRef(false);

  // Al desmontarse la pantalla con una carrera en marcha (Android destruye la
  // ventana con el móvil guardado), la carrera NO se acaba: se deja todo en la
  // carrera viva y los puntos de fondo siguen entrando ahí. Y se limpia lo que
  // antes quedaba zombi: relojes y el vigilante de primer plano, que seguían
  // vivos llamando a una pantalla que ya no existe.
  useEffect(() => () => {
    montadoRef.current = false;
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    if (autoPauseTimer.current) { clearInterval(autoPauseTimer.current); autoPauseTimer.current = null; }
    if (gpsWatchTimer.current) { clearInterval(gpsWatchTimer.current); gpsWatchTimer.current = null; }
    if (vigilarLuegoRef.current) { clearTimeout(vigilarLuegoRef.current); vigilarLuegoRef.current = null; }
    if (locationRef.current) { locationRef.current.remove(); locationRef.current = null; }
    const c = carreraViva;
    if (!c) { bgReadingsListener = null; return; }
    // Solo si es ESTA pantalla la que la llevaba. Una que la estaba retomando
    // también cuenta: restaurarCarreraViva rellena las referencias de golpe,
    // antes de esperar a nada, así que ya tienen lo bueno.
    if (isRunningRef.current && trackerRef.current === c.tracker) {
      c.pausaDesde = pauseStartedAtRef.current;
      c.pausaAcumulada = pausedAccumulatedRef.current;
      c.path = pathRef.current;
      c.segmentos = segmentosRef.current;
      c.circuloCerrado = loopClosedRef.current;
      c.puntosCirculo = pintadoRef.current.totalPoints;
      c.zonas = pintadoRef.current.conqueredZones;
    }
    bgReadingsListener = readings => { for (const r of readings) meterEnCarreraViva(r); };
  }, []);
  const mapRef = useRef<MapView>(null);
  const currentDelta = useRef({ latDelta: 0.02, lngDelta: 0.02 });
  /** Última caja pedida al servidor y cuándo, para no pedirla dos veces
   *  seguidas (ver loadCellsSiNueva). */
  const ultimaPeticionRef = useRef<{ clave: string; t: number } | null>(null);

  const reverseGeocode = async (lat: number, lng: number) => {
    try {
      const results = await Location.reverseGeocodeAsync({ latitude: lat, longitude: lng });
      if (results.length > 0) {
        setCityName((results[0].city || results[0].region || '').toUpperCase());
      }
    } catch {}
  };

  const centerOnUser = (lat: number, lng: number) => {
    const region = {
      latitude: lat,
      longitude: lng,
      latitudeDelta: 0.012,
      longitudeDelta: 0.012,
    };
    setMapRegion(region);
    mapRef.current?.animateToRegion(region, 800);
  };

  /** El botón de "llévame a mi sitio".
   *
   *  Antes era `getCurrentPositionAsync({ High })` dentro de un `try/catch {}`
   *  vacío: si el GPS tardaba, si no había permiso o si la lectura no llegaba
   *  nunca, el botón se quedaba mudo. Eso es lo que se veía como "a veces no
   *  funciona" — no fallaba, es que no contestaba y nadie lo decía.
   *
   *  Ahora: se mueve YA con lo último que sabe el móvil, afina después, y si
   *  no hay forma, lo dice. `Balanced` en vez de `High` porque para centrar un
   *  mapa de 1,3 km de ancho sobran 100 m de precisión y llega mucho antes. */
  const irAMiUbicacion = async () => {
    if (centrando) return;          // doble toque: el segundo no hace nada
    setCentrando(true);
    setCiudadMirando(null);         // vuelves a lo tuyo: fuera el cartelito
    try {
      if (!(await ensureForegroundPermission())) {
        Alert.alert(
          'CORRR no sabe dónde estás',
          'Para llevarte a tu sitio del mapa necesita el permiso de ubicación. '
          + 'Se le da en los ajustes del móvil, en los permisos de CORRR.',
        );
        return;
      }

      // Lo último que sabe el móvil es instantáneo y casi siempre vale: el
      // mapa se mueve en el acto en vez de dejarte mirando una pantalla
      // quieta mientras el GPS despierta.
      const ultima = await conTiempo(Location.getLastKnownPositionAsync(), 2000);
      if (ultima) centerOnUser(ultima.coords.latitude, ultima.coords.longitude);

      const precisa = await conTiempo(
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
        10000,
      );
      if (precisa) {
        centerOnUser(precisa.coords.latitude, precisa.coords.longitude);
        reverseGeocode(precisa.coords.latitude, precisa.coords.longitude);
      } else if (!ultima) {
        Alert.alert(
          'No se encuentra tu ubicación',
          'El GPS no contesta. Suele pasar bajo techo: sal a cielo abierto o '
          + 'inténtalo otra vez en un momento.',
        );
      }
      // Si la precisa no llegó pero la última sí, el mapa ya se ha movido:
      // no se avisa de nada, porque desde fuera ha funcionado.
    } finally {
      setCentrando(false);
    }
  };

  /** Llevar el mapa a otra ciudad desde el buscador.
   *
   *  0,03 de ancho (unos 3 km) a propósito: por debajo del tope que esconde el
   *  territorio (MAX_DELTA_FOR_CELLS), así se llega viendo las celdas y no un
   *  mapa gris con el cartel de "acércate". */
  const irACiudad = (ciudad: string, lat: number, lng: number) => {
    const region = { latitude: lat, longitude: lng, latitudeDelta: 0.03, longitudeDelta: 0.03 };
    setCiudadMirando(ciudad);
    setMapRegion(region);
    mapRef.current?.animateToRegion(region, 800);
  };

  useEffect(() => {
    // Red de seguridad: pase lo que pase con la carga inicial (red, permiso,
    // una petición que se cuelga sin resolver durante un redeploy del
    // backend…), el mapa NUNCA debe quedarse atascado en "ACTUALIZANDO MAPA".
    // A los 8s lo mostramos sí o sí; el mapa es usable aunque el territorio tarde.
    const mapLoadingSafety = setTimeout(() => setMapLoading(false), 8000);
    (async () => {
      // 1) Lo último que se vio, del disco, al instante (6-nov-2026). Hasta la
      // 1.11.14 el mapa esperaba a /zones/nearby —zonas antiguas que ya no se
      // pintan, 156 KB por petición y tres peticiones en cada arranque— y el
      // territorio se pedía primero para Madrid (DEFAULT_REGION) y luego dos
      // veces más. Ahora se pinta el territorio guardado de la última vista y
      // se enseña el mapa; el GPS y el servidor lo ponen al día después.
      let vista: Vista | null = null;
      if (user?.id) {
        vista = await leerUltimaVista(user.id);
        if (vista) {
          setMapRegion(vista);
          currentDelta.current = { latDelta: vista.latitudeDelta, lngDelta: vista.longitudeDelta };
          const guardado = await leerTerritorio(user.id, cajaDeVista(
            vista.latitude, vista.longitude, vista.latitudeDelta, vista.longitudeDelta).clave);
          if (guardado) recibirTerritorio(guardado, null);
          setMapLoading(false);
        }
      }
      // Sin nada guardado (primera vez): el territorio de Madrid mientras
      // llega la posición, como antes, y el mapa sale con esa respuesta.
      if (!vista) loadCells(DEFAULT_REGION.latitude, DEFAULT_REGION.longitude);

      // Rechazo Google jul-2026: aquí se pedía el permiso a pelo al montar
      // el mapa. Ahora el diálogo del sistema solo aparece tras aceptar el
      // aviso destacado (ensureForegroundPermission). Si el usuario dice
      // "Ahora no", el mapa sigue funcionando sobre la última vista y se le
      // volverá a ofrecer al pulsar "Iniciar carrera".
      const granted = await ensureForegroundPermission();
      if (granted) {
        try {
          // Primero intentar última ubicación conocida (instantáneo)
          const lastKnown = await Location.getLastKnownPositionAsync();
          if (lastKnown) {
            centerOnUser(lastKnown.coords.latitude, lastKnown.coords.longitude);
            loadCellsSiNueva(lastKnown.coords.latitude, lastKnown.coords.longitude);
            reverseGeocode(lastKnown.coords.latitude, lastKnown.coords.longitude);
          }
          // Luego obtener ubicación precisa
          const loc = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.High,
            timeInterval: 10000,
          });
          centerOnUser(loc.coords.latitude, loc.coords.longitude);
          loadCellsSiNueva(loc.coords.latitude, loc.coords.longitude);
          reverseGeocode(loc.coords.latitude, loc.coords.longitude);
          checkUnreadTaunts();
        } catch (e) {
          console.warn('[Location] Error getting position:', e);
          setMapLoading(false);
        }
      } else {
        console.warn('[Location] Permission denied');
        setMapLoading(false);
      }
    })();
    return () => clearTimeout(mapLoadingSafety);
  }, []);

  // Los logos se pintan si estoy apuntado a algún reto.
  const comprobarRetos = () => {
    api.getRetos().then(r => { if (r) setCampanaActiva(r.retos.some(x => x.apuntado)); }).catch(() => {});
  };

  const loadUserXP = async () => {
    // Estas dos PRIMERO y sin esperar: son dos datos sueltos, y si van detrás
    // de las estadísticas se quedan colgando de la petición más pesada de la
    // app. Medido en el iPhone: la app tardaba 18 segundos en enterarse de que
    // Halloween estaba encendido, y hasta entonces no pintaba una calabaza.
    // Solo se cambia si hay respuesta: si no se ha podido preguntar, se deja
    // como estaba en vez de apagar el evento.
    api.getAjustes().then(a => { if (a) setHalloweenActivo(a.halloween); }).catch(() => {});
    comprobarRetos();
    api.getCalabazasMias().then(setCalabazas).catch(() => {});
    try {
      const data = await api.getMyStats();
      if (data?.stats?.total_points) {
        // Backend computa total_xp = floor(total_points/100) + bonus_xp.
        // Fallback al cálculo antiguo si el backend no lo manda todavía.
        setUserXP(data.stats.total_xp ?? Math.floor(data.stats.total_points / 100));
      }
      // total_steals viene del backend (campo añadido para desbloqueo de
      // taunts). Si una build vieja del backend no lo manda, defaulteamos a 0
      // y el usuario empieza con solo el primer mensaje desbloqueado.
      setTotalSteals(data?.stats?.total_steals ?? 0);
    } catch {}
  };

  // Al arrancar Y cada vez que se vuelve a la app. El interruptor de Halloween
  // se puede dar en cualquier momento desde el panel, y nadie cierra la app del
  // todo para enterarse: si solo se mirara al arrancar, quien la tuviera en
  // segundo plano no vería las calabazas aparecer.
  /** Las calabazas y los fantasmas ya agrupados, listos para pintar. Depende
   *  del escalón de zoom, no del zoom exacto: así no se rehace mientras mueves
   *  el dedo. */
  const gruposObjetos = useMemo(
    () => agruparObjetos(objetos, Math.pow(1.4, escalonZoom), Dimensions.get('window').width),
    [objetos, escalonZoom],
  );

  // Va por `gruposObjetos` y no por `objetos`: al cambiar el zoom se rehacen
  // los montones, nacen chinchetas nuevas, y en Android una chincheta con una
  // imagen dentro necesita ese margen o se queda en blanco (§9 del CLAUDE.md).
  useEffect(() => {
    if (gruposObjetos.length === 0) return;
    setObjetosEnDirecto(true);
    const t = setTimeout(() => setObjetosEnDirecto(false), 1500);
    return () => clearTimeout(t);
  }, [gruposObjetos]);

  useEffect(() => {
    loadUserXP();
    const sub = AppState.addEventListener('change', (estado) => {
      if (estado === 'active') loadUserXP();
    });
    return () => sub.remove();
  }, []);

  // Temporizador para recargar celdas al mover el mapa. Con retardo: mientras
  // arrastras se disparan muchos onRegionChangeComplete seguidos y no tiene
  // sentido pedirle al servidor una consulta por cada uno.
  const regionReloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Cancelar el temporizador al salir de la pantalla: si no, puede dispararse
  // una recarga sobre un componente ya desmontado.
  useEffect(() => () => {
    if (regionReloadTimer.current) clearTimeout(regionReloadTimer.current);
  }, []);

  /** La caja que se pide al servidor para un centro y un zoom, y su clave en
   *  la caché del móvil. Radio mínimo ~1 km: tras una carrera la cámara está
   *  en zoom 17 (encuadre pequeño); sin el mínimo, un "Refrescar" a ese zoom
   *  traería solo un trozo y el resto del run desaparecería. Con el mínimo,
   *  el refresh cubre un run típico. */
  const cajaDeVista = (lat: number, lng: number, latDelta: number, lngDelta: number) => {
    const halfLat = Math.max(latDelta / 2, 0.01);
    const halfLng = Math.max(lngDelta / 2, 0.01);
    const north = lat + halfLat, south = lat - halfLat, east = lng + halfLng, west = lng - halfLng;
    return { north, south, east, west, clave: claveDeCaja(cajaDelServidor(north, south, east, west)) };
  };

  /** Territorio recibido, del servidor o del disco: fotos, estado y, si viene
   *  del servidor (con clave), a la caché del móvil bajo la clave de su caja. */
  const recibirTerritorio = (t: MapTerritory, clave: string | null) => {
    // Acumulamos las fotos en vez de reemplazarlas: al moverte por el mapa
    // cada carga trae solo los dueños de ese encuadre, y no queremos perder
    // la foto de uno cuya zona acabas de dejar atrás.
    if (t.owners) {
      for (const [id, o] of Object.entries(t.owners)) ownerAvatarsRef.current[id] = o.avatar;
    }
    setTerritorio(t);
    if (clave && user?.id) guardarTerritorio(user.id, clave, t).catch(() => {});
  };

  /** Pide al servidor el territorio del encuadre (y las calabazas), lo pinta
   *  y lo guarda en el móvil. Y quita la pantalla de carga si aún estaba:
   *  desde el 6-nov-2026 el mapa espera al TERRITORIO (o al guardado), no a
   *  las zonas antiguas. */
  const loadCells = async (lat?: number, lng?: number) => {
    try {
      // Skip when zoomed out — would return thousands of cells and choke the map.
      //
      // Las calabazas y los fantasmas se van con el territorio, al mismo
      // umbral. Antes solo se vaciaba el territorio y ellos se quedaban
      // colgados de la última carga: al alejar el mapa desaparecía todo lo
      // conquistado y quedaban las calabazas flotando sobre una ciudad vacía,
      // además amontonadas unas encima de otras. Se ven donde se ve el
      // territorio, y si no, no se ven.
      if (currentDelta.current.latDelta > MAX_DELTA_FOR_CELLS) {
        setTerritorio(TERRITORIO_VACIO);
        objetosRef.current = [];
        setObjetos([]);
        return;
      }
      const useLat = lat ?? mapRegion.latitude;
      const useLng = lng ?? mapRegion.longitude;
      // Use the current viewport's delta to compute the bounding box. We could
      // be more precise by reading the actual region from onRegionChangeComplete,
      // but ±latDelta gives us roughly what's on screen.
      const caja = cajaDeVista(useLat, useLng, currentDelta.current.latDelta, currentDelta.current.lngDelta);
      ultimaPeticionRef.current = { clave: caja.clave, t: Date.now() };
      // Las dos peticiones A LA VEZ. Iban una detrás de otra, y como el
      // territorio de una ciudad llena son más de cien mil celdas, las
      // calabazas no empezaban a pedirse hasta que acababa lo gordo: tardaban
      // un siglo en aparecer aunque sean cuatro datos.
      const [t, objs] = await Promise.all([
        api.getMapTerritory(caja.north, caja.south, caja.east, caja.west),
        api.getObjetos(caja.north, caja.south, caja.east, caja.west),
      ]);
      // Igual: si la petición falló (null), se conservan las que ya había.
      if (objs) {
        await prepararTipos(objs.tipos);
        objetosRef.current = objs.objetos;
        setObjetos(objs.objetos);
      }
      recibirTerritorio(t, caja.clave);
      if (user?.id) {
        guardarUltimaVista(user.id, {
          latitude: useLat, longitude: useLng,
          latitudeDelta: currentDelta.current.latDelta, longitudeDelta: currentDelta.current.lngDelta,
        }).catch(() => {});
      }
    } catch {}
    finally {
      setMapLoading(false);
    }
  };

  /** Como loadCells, pero no repite la misma caja si se pidió hace menos de
   *  15 s: al arrancar se pide con la última posición, con la del GPS y al
   *  montarse el mapa, y las tres caen casi siempre en la misma casilla; y al
   *  mover el mapa un poco dentro de la misma casilla tampoco hace falta. */
  const loadCellsSiNueva = (lat: number, lng: number) => {
    const caja = cajaDeVista(lat, lng, currentDelta.current.latDelta, currentDelta.current.lngDelta);
    const u = ultimaPeticionRef.current;
    if (u && u.clave === caja.clave && Date.now() - u.t < 15_000) return;
    loadCells(lat, lng);
  };

  /** Los logos alrededor del corredor, DURANTE la carrera (29-nov-2026, Iban:
   *  «los sonidos no suenan al pasar por un logo»). Durante la carrera el mapa
   *  no se recarga (onRegionChangeComplete), así que el aviso en vivo —sonido,
   *  vibración y cartel— solo conocía los logos de la caja pedida ANTES de
   *  pulsar INICIAR (±0,01°, unos 2,2 × 1,7 km alrededor del centro del mapa;
   *  y ninguno si el mapa estaba alejado). Los de más allá los daba el servidor
   *  al guardar, en silencio. Ahora se piden con el primer punto de la carrera
   *  y otra vez cada vez que el corredor se aleja OBJETOS_RECARGA_M de donde
   *  se pidieron: con la caja de ±0,01° siempre quedan 400 m de margen por
   *  delante. Solo los objetos, no el territorio. Con la pantalla apagada
   *  también: va todo en referencias, y se pinta solo si hay pantalla. */
  const pedirObjetosEnCarrera = (coord: Coord) => {
    const ultimo = objetosCarreraRef.current;
    const ahora = Date.now();
    if (ahora - objetosIntentoRef.current < OBJETOS_RECARGA_MIN_MS) return;
    if (ultimo && metrosAprox(ultimo, coord) < OBJETOS_RECARGA_M) return;
    objetosIntentoRef.current = ahora;
    const caja = cajaDeVista(coord.latitude, coord.longitude, 0, 0);
    api.getObjetos(caja.north, caja.south, caja.east, caja.west).then(objs => {
      // null es «no he podido preguntar»: se queda la lista que había.
      if (!objs || !isRunningRef.current) return;
      objetosCarreraRef.current = { latitude: coord.latitude, longitude: coord.longitude };
      objetosRef.current = objs.objetos.filter(o => !pilladosEnCarrera.has(o.id));
      prepararTipos(objs.tipos)
        .then(() => { if (appALaVista() && isRunningRef.current) setObjetos(objetosRef.current); })
        .catch(() => {});
    });
  };

  /** Tras una carrera: recarga las celdas del servidor cubriendo TODO el bounding
   *  box del run (a partir de claimedCellsRef), no solo el viewport tight de zoom
   *  17. Permite luego VACIAR claimedCellsRef y pintar SOLO la verdad del servidor,
   *  igual que al reabrir la app → sin dobles tonos ni solapes de la capa local. */
  const loadCellsForRunArea = async () => {
    if (claimedCellsRef.current.size === 0) { await loadCells(); return; }
    try {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      claimedCellsRef.current.forEach(k => {
        const ci = k.indexOf(',');
        const x = parseInt(k.slice(0, ci), 10);
        const y = parseInt(k.slice(ci + 1), 10);
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      });
      const pad = 2; // celdas de margen alrededor del run
      let north = (maxY + 1 + pad) * CELL_LAT_DEG;
      let south = (minY - pad) * CELL_LAT_DEG;
      let east  = (maxX + 1 + pad) * CELL_LNG_DEG;
      let west  = (minX - pad) * CELL_LNG_DEG;
      // Radio mínimo ~1km, MISMO criterio que loadCells. Sin esto, la caja era
      // solo la de la carrera recién terminada (una vuelta de 200m ≈ 130m de
      // caja) y como abajo hacemos setTerritorio(t) —que REEMPLAZA, no
      // fusiona— todo el territorio conquistado antes que cayera fuera de esa
      // caja desaparecía del mapa al terminar de correr. Los datos seguían en
      // el servidor: era solo que dejábamos de pedirlos.
      const MIN_HALF_LAT = 0.01;
      const MIN_HALF_LNG = 0.01;
      const centerLat = (north + south) / 2;
      const centerLng = (east + west) / 2;
      if ((north - south) / 2 < MIN_HALF_LAT) {
        north = centerLat + MIN_HALF_LAT;
        south = centerLat - MIN_HALF_LAT;
      }
      if ((east - west) / 2 < MIN_HALF_LNG) {
        east = centerLng + MIN_HALF_LNG;
        west = centerLng - MIN_HALF_LNG;
      }
      const t = await api.getMapTerritory(north, south, east, west);
      recibirTerritorio(t, claveDeCaja(cajaDelServidor(north, south, east, west)));
    } catch {
      await loadCells().catch(() => {});
    }
  };

  /** Refrescar el mapa a mano (botón de la cabecera). Recarga celdas y
   *  fuerza el remount limpio de los polígonos (mismo truco que stopRun:
   *  ocultar → recargar → bump generación → mostrar). Resuelve el caso de
   *  "perímetro marcado pero interior opaco" tras una carrera SIN tener que
   *  salir y volver a entrar al mapa. */
  const refreshMap = async () => {
    if (refreshingMap) return; // evita dobles toques
    setRefreshingMap(true);
    try {
      setPolygonsVisible(false);
      await loadCells();
      // NO vaciamos claimedCellsRef (igual que en stopRun desde v1.10.9):
      // loadCells solo trae el viewport actual, así que el set local garantiza
      // que las celdas fuera de pantalla sigan pintadas. myCellsUnion deduplica.
      setClaimedCellsTick(t => t + 1);
      setPolygonGeneration(g => g + 1);
      await new Promise(r => setTimeout(r, 50)); // deja que el unmount llegue a nativo
      setPolygonsVisible(true);
    } catch {}
    finally {
      setRefreshingMap(false);
    }
  };

  // Carrera importada del Apple Watch (ver App.tsx): recargar el mapa para que se
  // vea su territorio, con la recarga SEGURA del botón de refrescar (ocultar
  // polígonos → recargar → mostrar). La 1.11.6 (11) usaba loadCells a secas: el
  // territorio nuevo cambiaba la forma de los polígonos, se quitaban y añadían en
  // la misma pasada, y en iPhone la capa de compatibilidad de react-native-maps
  // insertaba un hijo nulo → la app se cerraba (NSInvalidArgumentException
  // "object cannot be nil", informe del 16-sep-2026 16:15). Por ref, para llamar
  // siempre a la refreshMap actual y no a la del primer render.
  const refreshMapRef = useRef(refreshMap);
  refreshMapRef.current = refreshMap;
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(RUNS_IMPORTED_EVENT, () => {
      if (!isRunningRef.current) refreshMapRef.current();
    });
    return () => sub.remove();
  }, []);

  // Al apuntarse o borrarse de un reto, sus logos salen o se van ya.
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(RETOS_CAMBIADOS_EVENT, () => {
      comprobarRetos();
      if (!isRunningRef.current) refreshMapRef.current();
    });
    return () => sub.remove();
  }, []);

  /** Fetch unread taunts and queue them. Called on mount + on AppState 'active'.
   *  Each item gets shown one at a time via the tauntQueue useEffect below. */
  // Ids de taunts ya encolados esta sesión. Evita que el sondeo periódico
  // re-encole los mismos no-leídos una y otra vez (crearía modales duplicados).
  // Un taunt leído deja de venir en getUnreadTaunts, así que el set solo crece
  // con los que están pendientes de mostrarse — tamaño acotado.
  const enqueuedTauntIdsRef = useRef<Set<string>>(new Set());
  // La franja de «te han robado»: los nombres de quien te ha quitado cosas
  // desde la última vez que la cerraste. Se guarda en el móvil para que siga
  // ahí si cierras y vuelves a abrir la app.
  const CLAVE_LADRONES = 'franja_ladrones_v1';
  const [ladrones, setLadrones] = useState<Ladron[]>([]);
  // Selector de «¿a quién se lo mandas?»; notifId = el aviso que lo abrió (si lo hubo).
  const [elegirLadrones, setElegirLadrones] = useState<{ notifId?: string } | null>(null);
  useEffect(() => {
    AsyncStorage.getItem(CLAVE_LADRONES)
      .then(v => { if (v) { const l = JSON.parse(v); if (Array.isArray(l)) setLadrones(l); } })
      .catch(() => {});
  }, []);
  const anadirLadrones = (robos: TauntInbox[]) => {
    setLadrones(prev => {
      let lista = [...prev];
      for (const t of robos) {
        const id = t.from_user_id ?? t.id;
        // Si ya estaba, pasa al final (el que te ha robado más reciente).
        lista = lista.filter(l => l.id !== id);
        lista.push({ id, nombre: t.from_user_name ?? 'Alguien', runId: t.run_id ?? null });
      }
      lista = lista.slice(-50);
      AsyncStorage.setItem(CLAVE_LADRONES, JSON.stringify(lista)).catch(() => {});
      return lista;
    });
  };
  const cerrarFranjaLadrones = () => {
    setLadrones([]);
    AsyncStorage.removeItem(CLAVE_LADRONES).catch(() => {});
  };
  const checkUnreadTaunts = async () => {
    try {
      const { taunts } = await api.getUnreadTaunts();
      if (!taunts || taunts.length === 0) return;
      const fresh = taunts.filter(t => !enqueuedTauntIdsRef.current.has(t.id));
      if (fresh.length === 0) return;
      for (const t of fresh) enqueuedTauntIdsRef.current.add(t.id);
      // Los robos se juntan: UN solo aviso (el del último ladrón) y todos los
      // nombres a la franja negra de arriba. Antes salía un aviso por ladrón,
      // uno detrás de otro, y tras una semana sin entrar eran hasta 15.
      const robos = fresh.filter(t => t.mode === 'robo_notif');
      const resto = fresh.filter(t => t.mode !== 'robo_notif');
      let cola = resto;
      if (robos.length > 0) {
        const ultimo = robos[robos.length - 1];
        cola = [...resto, ultimo];
        anadirLadrones(robos);
        const sobran = robos.slice(0, -1).map(t => t.id);
        if (sobran.length > 0) api.markTauntsRead(sobran).catch(() => {});
      }
      setTauntQueue(prev => [...prev, ...cola]);
    } catch {}
  };

  // Drain the queue: when currentTaunt is null, pop the head of the queue.
  useEffect(() => {
    if (!currentTaunt && tauntQueue.length > 0) {
      const [next, ...rest] = tauntQueue;
      setCurrentTaunt(next);
      setTauntQueue(rest);
    }
  }, [tauntQueue, currentTaunt]);

  // Presentación DIFERIDA de los avisos de robo/mensaje. En iOS un <Modal> no
  // llega a presentarse si se monta mientras otro se está cerrando, ni si vive
  // en un subárbol con display:'none' (MapScreen se oculta así al cambiar de
  // pestaña, ver App.tsx). El resultado era que el aviso "te han robado" no
  // salía al abrir la app y solo aparecía cuando el usuario toqueteaba el menú
  // inferior y algo forzaba un re-render. Aquí esperamos a que no haya ningún
  // otro modal en pantalla y damos un respiro antes de presentar.
  const [tauntReady, setTauntReady] = useState(false);
  useEffect(() => {
    // Tampoco mientras se arranca una carrera ni con un aviso de permiso a la
    // vista (24-dic-2026): el cartel que salía en ese hueco se ponía DELANTE
    // de la pantalla de carrera, iOS ya no la presentaba y, al cerrar el
    // cartel, quedaba el mapa con la carrera en marcha y sin botón de PARAR.
    // Y en iPhone, tampoco con la pantalla de carrera puesta: encima de ella
    // iOS no presenta nada, así que el cartel se perdía sin verse y atascaba
    // la cola. Espera a que se mire el mapa o a que acabe la carrera.
    const blocked = mapLoading || savingRun || !!runSummary?.visible || popup.visible || showTaunts
      || arrancando || bgDisclosureVisible || fgDisclosureVisible
      || (Platform.OS === 'ios' && isRunning && !showRunMap);
    if (!currentTaunt || blocked) { setTauntReady(false); return; }
    const t = setTimeout(() => setTauntReady(true), 350);
    return () => clearTimeout(t);
  }, [currentTaunt, mapLoading, savingRun, runSummary?.visible, popup.visible, showTaunts,
    arrancando, bgDisclosureVisible, fgDisclosureVisible, isRunning, showRunMap]);

  // Lo mismo para el final de la carrera. El resumen se montaba en el instante
  // en que se cerraba la cartela de "zona conquistada", y en iOS un modal que
  // se monta mientras otro se cierra no llega a presentarse: salía la cartela
  // y después nada. La carrera sí se guardaba, pero no veías ni km ni tiempo
  // ni puntos. Ahora cada uno espera a que el anterior haya terminado de irse.
  const [popupReady, setPopupReady] = useState(false);
  useEffect(() => {
    if (!popup.visible || savingRun) { setPopupReady(false); return; }
    const t = setTimeout(() => setPopupReady(true), 350);
    return () => clearTimeout(t);
  }, [popup.visible, savingRun]);
  const [summaryReady, setSummaryReady] = useState(false);
  useEffect(() => {
    if (!runSummary?.visible || savingRun || popup.visible) { setSummaryReady(false); return; }
    const t = setTimeout(() => setSummaryReady(true), 350);
    return () => clearTimeout(t);
  }, [runSummary?.visible, savingRun, popup.visible]);

  // La pantalla de carrera y los dos avisos de permiso TIENEN que salir: si
  // iOS no llega a presentarlos (había otro modal delante), se vuelven a
  // presentar solos (ver utils/modalQueSale). Mientras se sabe que hay otro
  // modal a la vista no se gasta ningún intento: se espera a que se cierre.
  const otroModalALaVista = (!!currentTaunt && tauntReady) || (popup.visible && popupReady)
    || showTaunts || !!elegirLadrones || savingRun || (!!runSummary?.visible && summaryReady);
  const pantallaCarrera = useModalQueSale(
    isRunning && !showRunMap,
    otroModalALaVista || bgDisclosureVisible || fgDisclosureVisible,
  );
  const avisoPermisoFondo = useModalQueSale(bgDisclosureVisible, otroModalALaVista || mapLoading);
  const avisoPermisoUbicacion = useModalQueSale(fgDisclosureVisible, otroModalALaVista || mapLoading);

  /** Pasar del aviso "te han robado" al selector de mensajes.
   *
   *  Antes esto cerraba el aviso y abría el selector 320 ms después. Ese hueco
   *  entre los dos modales es donde se perdía la respuesta: si el selector no
   *  llegaba a presentarse —pasa en iOS cuando uno se está cerrando— el
   *  usuario se quedaba sin nada Y la notificación ya se había marcado como
   *  leída, así que tampoco podía reintentarlo. Visto en producción: un
   *  robo_notif leído sin ningún taunt detrás.
   *
   *  Dos cambios:
   *
   *  1. Se MONTA el selector antes de desmontar el aviso, no al revés. Sin
   *     hueco entre ambos no hay carrera que perder.
   *  2. La notificación ya NO se marca como leída aquí. Se marca al enviar el
   *     mensaje de verdad (o si el usuario cierra el selector sin enviar). Si
   *     algo falla por el camino, el aviso sigue ahí la próxima vez en vez de
   *     desaparecer sin dejar rastro. */
  const respondToTaunt = (t: TauntInbox, mode: 'taunt' | 'response') => {
    if (!t.from_user_id) return;
    setTauntTarget({
      toUserId: t.from_user_id,
      toName: t.from_user_name ?? 'Rival',
      runId: t.run_id,
      mode,
      notifId: t.id,   // para marcarla leída cuando de verdad se resuelva
    });
    setShowTaunts(true);
    // El aviso se retira DESPUÉS, ya con el selector montado encima.
    setTauntReady(false);
    setTimeout(() => setCurrentTaunt(null), 60);
  };

  // Sondeo periódico del inbox mientras la app está abierta. Antes solo se
  // consultaba al montar y al volver a foreground → si la app ya estaba abierta,
  // un mensaje/respuesta entrante NO aparecía hasta minimizar y reabrir (de ahí
  // el "la respuesta no le llega a B"). Con un poll cada 45s los taunts y
  // responses entrantes salen solos. Pausado durante la carrera para no
  // distraer; al terminar, el foreground/siguiente tick lo recoge.
  useEffect(() => {
    if (isRunning) return;
    const id = setInterval(() => { checkUnreadTaunts(); }, 45_000);
    return () => clearInterval(id);
  }, [isRunning]);

  // Y sin esperar al sondeo cuando llega o se pulsa una notificación: pulsar
  // el aviso y que no salga nada hasta medio minuto después es lo que hacía
  // que pareciera que la app no se enteraba.
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(CHECK_TAUNTS_EVENT, () => { checkUnreadTaunts(); });
    return () => sub.remove();
  }, []);

  /** Une las celdas de un dueño en polígonos, reutilizando el resultado si ese
   *  dueño no ha cambiado. Unir es lo caro de todo el mapa. */
  const unionCached = (clave: string, tiras: Tira[]): UnionedPolygon[] => {
    const firma = stripsFingerprint(tiras);
    const guardado = unionCacheRef.current.get(clave);
    if (guardado && guardado.firma === firma) return guardado.polys;
    const polys = unionStripsToPolygons(tiras);
    unionCacheRef.current.set(clave, { firma, polys });
    // Tope de memoria: con muchos dueños vistos a lo largo de una sesión, la
    // caché crecería sin freno. Al pasarse, se tira la entrada más antigua.
    if (unionCacheRef.current.size > 60) {
      const vieja = unionCacheRef.current.keys().next().value;
      if (vieja !== undefined) unionCacheRef.current.delete(vieja);
    }
    return polys;
  };

  // Pre-computed unions of cells per owner. Rebuilt only when the territory or
  // this-run claims change — polygon-clipping is too expensive to do per render.
  const myCellsUnion = useMemo(() => {
    const { duenos, tiras: plano } = territorio;
    const tiras: Tira[] = [];
    for (let i = 0; i < plano.length; i += 4) {
      if (!duenos[plano[i]]?.mine) continue;
      pushClipped(tiras, viewBox, plano[i + 1], plano[i + 2], plano[i + 3]);
    }
    // Las celdas de la carrera en curso van SIEMPRE, se esté mirando donde se
    // esté: es el rastro que el corredor está viendo pintarse en directo.
    if (claimedCellsRef.current.size > 0) {
      const enCurso: { x: number; y: number }[] = [];
      claimedCellsRef.current.forEach(k => {
        const ci = k.indexOf(',');
        enCurso.push({ x: parseInt(k.slice(0, ci), 10), y: parseInt(k.slice(ci + 1), 10) });
      });
      for (const t of cellsToStrips(enCurso)) tiras.push(t);
    }
    return unionCached('yo', tiras);
  }, [territorio, claimedCellsTick, viewBox]);

  /** Rival cells grouped by owner → one merged polygon per owner. Each carries
   *  the owner metadata so taps still resolve to the rival info modal. */
  const rivalCellsUnions = useMemo(() => {
    const { duenos, tiras: plano } = territorio;
    const porDueno = new Map<number, Tira[]>();
    for (let i = 0; i < plano.length; i += 4) {
      const d = plano[i];
      if (!duenos[d] || duenos[d].mine) continue;
      let lista = porDueno.get(d);
      if (!lista) { lista = []; porDueno.set(d, lista); }
      pushClipped(lista, viewBox, plano[i + 1], plano[i + 2], plano[i + 3]);
    }
    const out: { ownerId: string; ownerName: string | undefined; ownerWarCry: string | null | undefined; ownerAvatar: string | null | undefined; ownerColor: string | undefined; polygons: UnionedPolygon[] }[] = [];
    porDueno.forEach((tiras, d) => {
      if (tiras.length === 0) return;
      const o = duenos[d];
      out.push({
        ownerId: o.id,
        ownerName: o.name ?? undefined,
        ownerWarCry: o.warCry,
        ownerAvatar: ownerAvatarsRef.current[o.id] ?? null,
        ownerColor: o.color,
        polygons: unionCached(o.id, tiras),
      });
    });
    return out;
  }, [territorio, viewBox]);

  /** Con qué punto anterior se cierra el circuito, o -1 si no se cierra.
   *
   *  Solo dentro del tramo ACTUAL. Antes se buscaba el cierre contra todos los
   *  puntos de la carrera, saltando por encima de los huecos del GPS: un tramo
   *  perdido "cerraba" contra la ida y la zona se quedaba manzanas por las que
   *  nadie había pasado. Por un hueco no se sabe por dónde se fue.
   *
   *  El cierre se busca contra CUALQUIER punto anterior, no solo el inicio:
   *  sales de casa, das una vuelta cerrada y sigues; el circuito está cerrado
   *  aunque acabes lejos. Los 200 m de recorrido entre los dos puntos evitan
   *  que un ida y vuelta corto o estar parado cuenten como circuito.
   */
  const findLoopStart = (path: Coord[]): number => {
    if (path.length < 10) return -1;
    const current = path[path.length - 1];
    let travelled = 0;
    for (let i = path.length - 1; i > 0; i--) {
      travelled += getDistance(path[i - 1], path[i]);
      if (travelled < LOOP_MIN_PERIMETER_M) continue;
      if (getDistance(path[i - 1], current) < LOOP_CLOSE_DIST_M) return i - 1;
    }
    return -1;
  };

  const checkLoop = (path: Coord[]) => findLoopStart(path) >= 0;

  const closeLoop = async (path: Coord[]) => {
    setLoopDetected(true);

    // La zona es EL CIRCUITO que se ha cerrado, no toda la carrera.
    //
    // Antes, si el GPS se había cortado alguna vez, esto usaba la envolvente
    // convexa de todos los puntos: la figura más pequeña que los envuelve,
    // cruzando manzanas en diagonal. Con ella se robaban zonas rivales por las
    // que no se había pasado, y el contorno guardado no se parecía al
    // recorrido (Ibanto, 20-sep: un lado recto de 343 m atravesando el
    // Eixample). Ahora se usa el tramo del recorrido que cierra el circuito,
    // simplificado a 3 m, que es por donde se ha corrido de verdad.
    const inicio = findLoopStart(path);
    const loopPath = inicio >= 0 ? path.slice(inicio) : path;
    const snapped = simplifyPath(loopPath, 0.00003); // ~3m tolerancia

    // Asegurar que el polígono está cerrado
    if (snapped.length >= 3) {
      const first = snapped[0];
      const last = snapped[snapped.length - 1];
      if (getDistance(first, last) > 5) {
        snapped.push({ ...first });
      }
    }

    // Las celdas NO salen de aquí. El territorio lo decide RunTracker.finish()
    // al terminar la carrera: rellena el interior de cada circuito cerrado de
    // verdad, nunca a través de un hueco del GPS. `snapped` se usa solo para el
    // polígono de la zona (sistema antiguo): el área, el robo de zonas rivales
    // y lo que se guarda en la tabla de zonas.

    const area = polygonArea(snapped);

    // Hasta el 6-nov-2026 aquí se cruzaba el circuito con las ZONAS antiguas
    // (polígonos de la 1.5, /zones/nearby) para avisar en vivo de un robo. Ya
    // no se cargan: el robo de verdad lo decide el servidor con las celdas al
    // guardar la carrera, y sale en el resumen y en el aviso al robado.

    // Marca síncrona de cierre de loop para que stopRun mande `loopClosed` al
    // backend (que calcula el bono autoritativo). El bono real lo decide el
    // servidor; aquí solo computamos un PREVIEW plano (25 / 50 si ≥3km) para el
    // popup y el contador en vivo. Eliminado el término legacy `stealCount * 25`
    // (zonas-polígono v1.5) que casi nunca se disparaba en el mundo de celdas y
    // creaba incoherencia con el cálculo server-side.
    loopClosedRef.current = true;
    const loopPoints = distance >= 3 ? 50 : 25;

    // Merge new zone with existing own zones (union, not stack)
    setConqueredZones(prev => {
      let merged = snapped;
      const remaining: ConqueredZone[] = [];
      for (const z of prev) {
        if (z.area <= 0) { remaining.push(z); continue; }
        // Try to union with existing own zone
        try {
          const bbox1 = polyBBox(merged);
          const bbox2 = polyBBox(z.coords);
          if (bboxOverlap(bbox1, bbox2)) {
            const unionResult = polyUnion(merged, z.coords);
            if (unionResult.length > 0 && unionResult[0].length >= 3) {
              merged = unionResult[0]; // Merged into one bigger zone
              continue; // Don't keep the old zone separately
            }
          }
        } catch {}
        remaining.push(z); // No overlap, keep separate
      }
      return [
        ...remaining,
        { coords: merged, area: polygonArea(merged), points: 100 },
      ];
    });
    setTotalPoints(p => p + loopPoints);

    setPopup({ visible: true, type: 'conquered', points: loopPoints });

    pathRef.current = [path[path.length - 1]];
    setCurrentPath([path[path.length - 1]]);
    segmentosRef.current = [];
    setPathSegments([]);
    setLoopDetected(false);
  };

  // Garantiza el permiso de ubicación foreground CUMPLIENDO la política de
  // divulgación destacada: si ya está concedido no muestra nada; si no,
  // enseña primero el aviso propio y solo tras "Aceptar" invoca el diálogo
  // del sistema. Nunca llamar a requestForegroundPermissionsAsync directo.
  const ensureForegroundPermission = async (): Promise<boolean> => {
    const { status: existing } = await Location.getForegroundPermissionsAsync();
    if (existing === 'granted') return true;
    const accepted = await new Promise<boolean>(resolve => {
      fgDisclosureResolveRef.current = resolve;
      setFgDisclosureVisible(true);
    });
    if (!accepted) return false;
    const { status } = await Location.requestForegroundPermissionsAsync();
    return status === 'granted';
  };

  const handleFgDisclosureAccept = () => {
    setFgDisclosureVisible(false);
    fgDisclosureResolveRef.current?.(true);
    fgDisclosureResolveRef.current = null;
  };

  const handleFgDisclosureDecline = () => {
    setFgDisclosureVisible(false);
    fgDisclosureResolveRef.current?.(false);
    fgDisclosureResolveRef.current = null;
  };

  // Mientras corres mirando el mapa, el menú de abajo se esconde: la pantalla
  // de carrera a pantalla completa ya lo tapaba, y al abrir el mapa volvía a
  // aparecer. Cambiar de pestaña en plena carrera no lleva a nada bueno — el
  // sitio para parar es el botón PARAR.
  useEffect(() => {
    DeviceEventEmitter.emit(RUN_TABS_EVENT, isRunning);
  }, [isRunning]);

  // Aviso físico al quedarse sin señal. Corriendo no se mira la pantalla: el
  // cartel solo lo ve quien ya sospecha algo. Dos vibraciones largas al
  // perderla y una corta al recuperarla, que se notan con el móvil en el
  // brazo o en el bolsillo.
  //
  // Pero NO mientras el GPS engancha al empezar (23-oct-2026, Iban en su
  // Xiaomi): con el GPS frío la primera lectura puede tardar más de 25 s, y
  // entonces saltaban el cartel "no se está registrando" y las dos vibraciones
  // largas sin que se hubiera PERDIDO nada — aún no había habido señal. Eso
  // invita a parar y volver a empezar, que es justo lo que no hay que hacer.
  // Mientras en esta carrera no haya entrado ninguna lectura buena se dice
  // "Buscando GPS…" y no vibra; en cuanto la ha habido, el aviso es el de
  // siempre. El trazo dice si la ha habido: solo crece con lecturas buenas,
  // empieza vacío en cada carrera y se recupera al retomar la carrera viva.
  //
  // Con TOPE de tiempo: si todas las lecturas se rechazan (ubicación
  // "aproximada" en Android 12+ o sin "Ubicación exacta" en iPhone, ~2 km de
  // precisión; o un GPS que nunca baja de 20 m), el trazo no crece nunca y sin
  // tope se correría la carrera entera viendo "Buscando GPS…" para acabar con
  // 0,00 km. Pasado el tope vuelven el aviso de siempre y la vibración. runTime
  // sirve: avanza cada segundo, sin contar la pausa manual, y sin lecturas
  // aceptadas la auto-pausa no salta (tracker.tick).
  const buscandoGps = isRunning && !isPaused && currentPath.length === 0 && pathSegments.length === 0
    && runTime < TOPE_BUSCANDO_GPS_S;
  useEffect(() => {
    if (!isRunning) { gpsWarnedRef.current = false; return; }
    if (buscandoGps) return;
    if (gpsWeak && !gpsWarnedRef.current) {
      gpsWarnedRef.current = true;
      Vibration.vibrate([0, 600, 300, 600]);
    } else if (!gpsWeak && gpsWarnedRef.current) {
      gpsWarnedRef.current = false;
      Vibration.vibrate(250);
    }
  }, [gpsWeak, isRunning, buscandoGps]);

  // Vigilante de señal: si llevamos 25 s sin una lectura GPS utilizable, la
  // carrera no está registrando nada y hay que decirlo. Sin esto el usuario
  // ve el cronómetro correr y se entera al final, cuando ya la ha perdido.
  const startGpsWatchTimer = () => {
    if (gpsWatchTimer.current) clearInterval(gpsWatchTimer.current);
    gpsWatchTimer.current = setInterval(() => {
      if (!isRunningRef.current) return;
      setGpsWeak(Date.now() - lastGoodPointRef.current > 25000);
    }, 3000);
  };

  // Auto-pausa silenciosa: cada 3 s el registro mira si llevas 20 s sin
  // moverte y congela cronómetro y distancia; el primer punto con movimiento
  // real la levanta. A los 6 s quieto, la velocidad mostrada se desvanece
  // hacia 0 en vez de quedarse clavada en los km/h que llevabas.
  const startAutoPauseTimer = () => {
    if (autoPauseTimer.current) clearInterval(autoPauseTimer.current);
    autoPauseTimer.current = setInterval(() => {
      const tr = trackerRef.current;
      if (!isRunningRef.current || !tr) return;
      const state = tr.tick(Date.now());
      if (state === 'autopause') {
        setIsAutoPaused(true);
        pauseStartedAtRef.current = Date.now();
        setCurrentSpeed(0);
      } else if (state === 'fade') {
        setCurrentSpeed(prev => (prev < 0.5 ? 0 : prev * 0.6));
      }
    }, 3000);
  };

  // La tarea de fondo arranca SIEMPRE, no solo con el permiso "Siempre".
  // Con "Mientras se usa la app" también funciona —en Android como servicio en
  // primer plano con su notificación, en iOS porque se inicia con la app
  // abierta y el modo de fondo de ubicación activado—, lo dice el propio
  // código nativo de expo-location. Exigíamos "Siempre", que casi nadie da y
  // que iOS ni ofrece a la primera: para la mayoría, apagar la pantalla dejaba
  // de registrar. El contador se paraba y ese tramo se perdía.
  //
  // Esto es "empezar de limpio" (borra lo que haya en disco y enciende); para
  // volver a encenderla a mitad de carrera sin tirar puntos, arrancarTareaDeFondo.
  const startBackgroundUpdates = async () => {
    await borrarBufferDeFondo();
    await arrancarTareaDeFondo();
  };

  const startRun = async () => {
    // Un solo arranque a la vez (ver `arrancando`).
    if (isRunningRef.current || hayArranqueEnVuelo()) return;
    marcarArrancando(true);
    let granted = false;
    try {
      granted = await ensureForegroundPermission();
    } catch (err) {
      console.warn('[startRun] no se pudo comprobar el permiso de ubicación:', err);
    }
    if (!granted) {
      marcarArrancando(false);
      Alert.alert('Permiso necesario', 'CORRR necesita tu ubicación para registrar la carrera.');
      return;
    }
    // Aviso "Pantalla activa" eliminado en v1.6.2 — el foreground service
    // sobrevive a la pantalla apagada perfectamente, ya no hay riesgo real.

    // Si el permiso de background ya está concedido de una sesión anterior,
    // saltamos el aviso destacado y arrancamos directo. Solo lo mostramos
    // cuando vamos a invocar de verdad el diálogo del sistema.
    let existingBgStatus: string | null = null;
    try {
      ({ status: existingBgStatus } = await Location.getBackgroundPermissionsAsync());
    } catch (err) {
      // Si no se puede saber, se pregunta: el aviso de abajo lleva al mismo sitio.
      console.warn('[startRun] no se pudo leer el permiso de segundo plano:', err);
    }
    // Aquí acaba este tramo: lo que siga (doStartRun, o el aviso y luego
    // doStartRun) vuelve a marcarlo. Con el aviso a la vista el botón de
    // empezar queda tapado, y si el aviso no llegara a salir tiene que seguir
    // respondiendo.
    marcarArrancando(false);
    if (existingBgStatus === 'granted') {
      doStartRun();
      return;
    }

    // Aviso destacado obligatorio por política de Google Play antes de
    // pedir ACCESS_BACKGROUND_LOCATION. Cuando el usuario pulse "Aceptar"
    // en el modal, handleBgDisclosureAccept llama a doStartRun y allí se
    // dispara el diálogo del sistema.
    setBgDisclosureVisible(true);
  };

  const handleBgDisclosureAccept = () => {
    setBgDisclosureVisible(false);
    doStartRun();
  };

  const handleBgDisclosureDecline = () => {
    setBgDisclosureVisible(false);
    Alert.alert(
      'Permiso necesario',
      'Sin acceso a la ubicación en background CORRR no puede registrar tu carrera cuando bloqueas la pantalla. Vuelve a pulsar "Iniciar carrera" cuando quieras intentarlo.',
    );
  };

  const doStartRun = async () => {
    // Ni el permiso de background ni mantener la pantalla activa son
    // imprescindibles para correr: mejoran la experiencia, pero la carrera
    // funciona sin ellos. Antes iban sin protección justo ANTES de
    // setIsRunning(true), así que si cualquiera de los dos fallaba o se
    // quedaba colgado, la función se cortaba y la carrera no arrancaba: el
    // usuario se quedaba mirando el mapa, viendo su posición moverse, sin que
    // pasara nada y sin ningún mensaje.
    //
    // Ahora se intentan, se registra el fallo si lo hay, y la carrera arranca
    // igual. Nunca al revés.
    //
    // Y de uno en uno: un segundo toque (en INICIAR o en «Aceptar y continuar»)
    // mientras este espera montaba otra carrera encima.
    if (isRunningRef.current || hayArranqueEnVuelo()) return;
    marcarArrancando(true);
    try {
      await Location.requestBackgroundPermissionsAsync();
    } catch (err) {
      console.warn('[startRun] permiso de background no disponible:', err);
    }

    try {
      await activateScreenAwake();
    } catch (err) {
      console.warn('[startRun] no se pudo mantener la pantalla activa:', err);
    }

    setIsRunning(true);
    // El botón de empezar desaparece en este mismo pintado; la marca de la
    // referencia se suelta más abajo, cuando la carrera ya cuenta como empezada.
    setArranqueDesde(0);
    // Los logos se vuelven a pedir con el primer punto (pedirObjetosEnCarrera).
    pilladosEnCarrera.clear();
    objetosCarreraRef.current = null;
    objetosIntentoRef.current = 0;
    lastGoodPointRef.current = Date.now();
    setGpsWeak(false);
    setShowRunMap(false);
    runCameraSetRef.current = false;
    // Sin recorte hasta que el mapa vuelva a moverse: el encuadre guardado es
    // el de la cámara de la carrera y cortaría el territorio recién ganado.
    setViewBox(null);
    setRunTime(0);
    runStartTimeRef.current = Date.now();
    pauseStartedAtRef.current = null;
    pausedAccumulatedRef.current = 0;
    setDistance(0);
    setDistancePosDelta(0);
    setTotalPoints(0);
    setConqueredZones([]);
    // Registro nuevo para cada carrera: nada de la anterior se arrastra.
    trackerRef.current = new RunTracker(Date.now());
    claimedCellsRef.current = trackerRef.current.cells;
    // La carrera, también fuera de la pantalla: si Android la desmonta con el
    // móvil guardado, al volver se retoma esta misma (ver CarreraViva).
    carreraViva = {
      tracker: trackerRef.current,
      inicio: runStartTimeRef.current,
      pausaDesde: null,
      pausaAcumulada: 0,
      enPausa: false,
      path: [],
      segmentos: [],
      circuloCerrado: false,
      puntosCirculo: 0,
      zonas: [],
    };
    setClaimedCellsTick(t => t + 1);
    setSplits([]);
    splitsTrackingRef.current = { lastKm: 0, lastTime: 0 };
    setCurrentPath([]);
    setLoopDetected(false);
    loopClosedRef.current = false; // reset del espejo síncrono de cierre de loop
    setSpeedWarning(false);
    setIsAutoPaused(false);

    setCurrentSpeed(0);
    segmentosRef.current = [];
    setPathSegments([]);
    invalidSegments.current = 0;
    pathRef.current = [];

    arrancarRelojes();

    // Todo listo ANTES de pedirle nada al GPS: un punto que llegara antes se
    // quedaba sin nadie que lo procesara. Y la carrera cuenta como empezada ya,
    // para que STOP responda aunque el GPS tarde en dar la primera posición.
    isRunningRef.current = true;
    arranqueDesdeRef.current = 0;
    // Mientras se corre, el detector de Android se calla: si no, saltaría el
    // aviso "¿has salido a correr?" justo después de pulsar EMPEZAR.
    marcarCarreraEnMarcha(true);
    engancharCarrera();

    // PRIMERO lo que registra: la tarea de fondo y el vigilante de primer
    // plano. Antes iba delante un `await getCurrentPositionAsync(Balanced)`
    // para centrar el mapa, y en Android esa petición NO CADUCA nunca (Play
    // Services la pide sin fecha de fin): con el GPS frío —el Xiaomi de Iban,
    // 23-oct-2026— no volvía, y mientras tanto no había servicio, ni
    // notificación "Carrera en curso", ni lecturas: 0,00 km. Él lo veía como
    // "tengo que reiniciar varias veces hasta que el GPS coge y cuenta".
    await startBackgroundUpdates();
    vigilarPosicion();

    // Centrar el mapa, DESPUÉS y sin esperar a nada: la última posición
    // conocida es instantánea, y con un tope por si tampoco vuelve. Si para
    // entonces ya llegó el primer punto, no se toca: ese ya centró a zoom 17
    // (ver handleLocationUpdate) y esto lo devolvería a un zoom de barrio.
    conTiempo(Location.getLastKnownPositionAsync(), 2000).then(loc => {
      if (!loc || runCameraSetRef.current || !isRunningRef.current) return;
      mapRef.current?.animateToRegion({
        latitude: loc.coords.latitude,
        longitude: loc.coords.longitude,
        latitudeDelta: 0.02,
        longitudeDelta: 0.02,
      }, 800);
    });
  };

  /** Un punto GPS venga de donde venga —vigilante de primer plano, tarea de
   *  fondo o lo guardado en disco—. Un único camino: antes eran dos con
   *  reglas distintas, y el de pantalla apagada perdía calles enteras.
   *
   *  Estaba DENTRO de doStartRun; se sacó (23-oct-2026) para poder volver a
   *  engancharlo cuando Android rehace la pantalla a mitad de carrera. */
  const handleReading = (r: GpsReading, live: boolean): ReadingOutcome | null => {
    const tr = trackerRef.current;
    if (!tr || !isRunningRef.current) return null;
    const out = tr.addReading(r);
    if (out.kind === 'duplicate' || out.kind === 'skip') return out;
    pedirObjetosEnCarrera(out.coord);

    // Sin pantalla, el punto se apunta pero no se pinta (ver appALaVista): lo
    // pinta pintarCarrera al volver. Solo cambia lo que se VE; km, celdas,
    // trazo, pausas y logos cogidos van igual que siempre.
    const pintar = appALaVista();
    lastGoodPointRef.current = Date.now();
    if (out.kind === 'teleport') {
      // Hueco sin puntos (túnel, señal perdida): tramo visual nuevo.
      if (pathRef.current.length > 1) {
        const done = [...pathRef.current];
        segmentosRef.current = [...segmentosRef.current, done];
        if (pintar) setPathSegments(segmentosRef.current);
      }
      pathRef.current = [out.coord];
      if (pintar) setCurrentPath([out.coord]);
    } else {
      pathRef.current = [...pathRef.current, out.coord];
      if (pintar) setCurrentPath([...pathRef.current]);
      // Velocidad con EMA: un spike aislado de deriva apenas mueve la aguja.
      if (out.moved && pintar) setCurrentSpeed(prev => prev * 0.7 + out.speedKmh * 0.3);
      if (out.cellsChanged) {
        if (pintar) setClaimedCellsTick(t => t + 1);
        // ¿Había un objeto en esta celda? El servidor es quien lo da por
        // bueno al guardar la carrera; esto es solo para que se entere en
        // el momento, que es la gracia.
        const celda = coordToCell(out.coord.latitude, out.coord.longitude);
        // Los logos, a dos cuadrados (20 m), igual que el servidor. Hasta la
        // 1.11.14 aquí solo valía el cuadrado exacto: pasabas por la acera a
        // 15 m, el logo seguía en el mapa, y luego el servidor te lo daba al
        // guardar (Iban, 6-nov: «hasta que no he pasado por encima, nada»).
        const pillado = objetosRef.current.find(o => DE_HALLOWEEN.includes(o.tipo)
          ? (o.x === celda.x && o.y === celda.y)
          : (Math.abs(o.x - celda.x) <= RADIO_LOGO && Math.abs(o.y - celda.y) <= RADIO_LOGO));
        if (pillado) {
          pilladosEnCarrera.add(pillado.id);
          objetosRef.current = objetosRef.current.filter(o => o.id !== pillado.id);
          // Los logos de campaña suenan (uno para los simples y otro para los
          // dobles); si el sonido no puede, y en lo de Halloween, vibra como
          // siempre. También con el móvil en el bolsillo: no pinta nada.
          if (DE_HALLOWEEN.includes(pillado.tipo) || !sonarLogo(pillado.tipo)) {
            Vibration.vibrate([0, 120, 80, 120]);
          }
          if (pintar) {
            setObjetos(objetosRef.current);
            setObjetoCogido(pillado);
            setTimeout(() => setObjetoCogido(null), 4000);
          }
        }
      }
    }
    if (out.resumed) {
      if (pintar) setIsAutoPaused(false);
      if (pauseStartedAtRef.current) {
        // Con la hora del punto, no la de ahora: ver finDePausa.
        pausedAccumulatedRef.current += finDePausa(pauseStartedAtRef.current, r);
        pauseStartedAtRef.current = null;
      }
    }
    if (pintar) {
      setDistance(tr.distanceKm);
      setDistancePosDelta(tr.positionKm);
      setSpeedWarning(false);
      // La señal ha vuelto YA, no en el próximo repaso del vigilante (cada 3 s).
      // Hace falta por "Buscando GPS…": si el vigilante ya la daba por débil
      // mientras se buscaba, al llegar el primer punto dejaría de buscarse y,
      // hasta ese repaso, saltaría "Sin señal" con vibración justo al engancharse.
      setGpsWeak(false);
    }

    if (live && pintar && out.kind === 'accept' && !loopDetected && pathRef.current.length >= 10) {
      if (checkLoop(pathRef.current)) closeLoop([...pathRef.current]);
    }
    return out;
  };

  /** Pinta de una vez la carrera tal como está en el registro. Al volver a la
   *  app: con la pantalla apagada los puntos se apuntan sin pintarse (ver
   *  appALaVista), y esto es lo que la pone al día de golpe, en UN solo cambio
   *  de pantalla en vez de cientos. */
  const pintarCarrera = () => {
    const tr = trackerRef.current;
    if (!tr || !isRunningRef.current) return;
    setPathSegments(segmentosRef.current);
    setCurrentPath([...pathRef.current]);
    setClaimedCellsTick(t => t + 1);
    setObjetos(objetosRef.current);
    setDistance(tr.distanceKm);
    setDistancePosDelta(tr.positionKm);
    setIsAutoPaused(tr.autoPaused);
    setSpeedWarning(false);
    // La misma cuenta que el vigilante de señal, sin esperar a su repaso.
    setGpsWeak(Date.now() - lastGoodPointRef.current > 25000);
  };

  const handleLocationUpdate = (loc: Location.LocationObject) => {
    const out = handleReading(toReading(loc), true);
    // Sin pantalla, la cámara tampoco se mueve: cada movimiento se quedaba en
    // la cola de Android y al volver se hacían todos seguidos (ver appALaVista).
    if (!out || out.kind !== 'accept' || !appALaVista()) return;
    // El mapa sigue al corredor. El zoom se fija UNA vez, en el primer
    // punto: antes se imponía en cada lectura, así que si abrías el mapa a
    // mitad de carrera y te alejabas para ver el barrio, el siguiente punto
    // te devolvía al zoom 17.
    const heading = loc.coords.heading;
    const zoom = runCameraSetRef.current ? undefined : 17;
    runCameraSetRef.current = true;
    if (heading != null && heading >= 0 && out.speedKmh > 2) {
      // En marcha, el mapa gira hacia donde vas.
      mapRef.current?.animateCamera({ center: out.coord, heading, pitch: 45, ...(zoom ? { zoom } : {}) }, { duration: 500 });
    } else {
      mapRef.current?.animateCamera({ center: out.coord, pitch: 0, ...(zoom ? { zoom } : {}) }, { duration: 500 });
    }
  };

  /** Engancha los puntos GPS a ESTA pantalla: los del vigilante de primer
   *  plano y los de la tarea de fondo. Se llama al empezar la carrera y al
   *  retomarla cuando Android ha rehecho la pantalla (restaurarCarreraViva). */
  const engancharCarrera = () => {
    handleLocationUpdateRef.current = handleLocationUpdate;
    handleReadingRef.current = handleReading;
    bgReadingsListener = readings => {
      for (const r of readings) handleReadingRef.current(r, false);
    };
  };

  /** Cronómetro, auto-pausa y vigilante de señal. Se recalcula desde la hora
   *  real en cada tic, así que un tic perdido con la pantalla apagada se
   *  corrige solo en el siguiente. */
  const arrancarRelojes = () => {
    startGpsWatchTimer();
    startAutoPauseTimer();
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = setInterval(() => setRunTime(computeRunTime()), 1000);
  };

  /** El vigilante de primer plano (watchPositionAsync), uno solo.
   *
   *  Al volver a la app lo piden a la vez la restauración y el cambio de
   *  estado; sin el cerrojo salían dos y uno se quedaba colgado para siempre.
   *  Y si mientras llegaba se ha parado, pausado o desmontado la pantalla, se
   *  quita en vez de quedarse mandando puntos a nadie. */
  const vigilarPosicion = async () => {
    if (!montadoRef.current || locationRef.current || vigilandoRef.current) return;
    if (!isRunningRef.current || carreraViva?.enPausa) return;
    // Recién retomada la carrera viva, se espera (ver restaurarCarreraViva).
    // Solo usa referencias, así que vale llamar a la de cualquier pintado.
    const espera = vigilarDesdeRef.current - Date.now();
    if (espera > 0) {
      if (!vigilarLuegoRef.current) {
        vigilarLuegoRef.current = setTimeout(() => {
          vigilarLuegoRef.current = null;
          vigilarPosicion();
        }, espera);
      }
      return;
    }
    vigilandoRef.current = true;
    try {
      const sub = await Location.watchPositionAsync(
        { accuracy: Location.Accuracy.BestForNavigation, distanceInterval: 8, timeInterval: 3000 },
        loc => handleLocationUpdateRef.current(loc),
      );
      if (!montadoRef.current || !isRunningRef.current || carreraViva?.enPausa || locationRef.current) {
        sub.remove();
        return;
      }
      locationRef.current = sub;
    } catch (err) {
      console.warn('[GPS] no se pudo vigilar la posición:', err);
    } finally {
      vigilandoRef.current = false;
    }
  };

  /** Retomar la carrera viva al volver a montarse la pantalla.
   *
   *  Pasa cuando Android destruye la ventana con el móvil guardado y React
   *  Native la rehace con el mismo JavaScript (ver CarreraViva). Antes salía
   *  "INICIAR CARRERA" con 0,0 km y se paraba la tarea de fondo; ahora se
   *  pinta la misma carrera, con su tiempo, sus km, su trazo y su pausa, y se
   *  vuelve a enganchar todo. Si estaba en PAUSA, sigue en pausa. */
  const restaurarCarreraViva = async (c: CarreraViva) => {
    // Todo lo que no espera, de golpe y ANTES de cualquier `await`: así no hay
    // ni un instante con el botón de empezar a la vista (crearía otra carrera
    // encima de esta) ni con PARAR o PAUSAR pulsables y las referencias aún
    // vacías (PARAR no haría nada, y PAUSAR contaría la pausa como corrida).
    runStartTimeRef.current = c.inicio;
    pauseStartedAtRef.current = c.pausaDesde;
    pausedAccumulatedRef.current = c.pausaAcumulada;
    trackerRef.current = c.tracker;
    claimedCellsRef.current = c.tracker.cells;
    pathRef.current = c.path;
    segmentosRef.current = c.segmentos;
    loopClosedRef.current = c.circuloCerrado;
    // Por si la pantalla se desmonta antes de volver a pintarse: el
    // desmontaje lee de aquí y dejaría a cero los puntos y las zonas.
    pintadoRef.current = { totalPoints: c.puntosCirculo, conqueredZones: c.zonas };
    setIsRunning(true);
    marcarCarreraEnMarcha(true);
    setCurrentPath([...c.path]);
    setPathSegments(c.segmentos);
    setTotalPoints(c.puntosCirculo);
    setConqueredZones(c.zonas);
    setIsPaused(c.enPausa);
    // La auto-pausa, de quien la decide (el registro), no de un pintado que
    // puede ir uno por detrás.
    setIsAutoPaused(c.tracker.autoPaused);
    setDistance(c.tracker.distanceKm);
    setDistancePosDelta(c.tracker.positionKm);
    setClaimedCellsTick(t => t + 1);
    setRunTime(computeRunTime());
    // Los parciales siguen desde donde va: si no, el salto de 0 a lo corrido
    // apuntaría un kilómetro falso.
    splitsTrackingRef.current = { lastKm: Math.floor(c.tracker.distanceKm), lastTime: computeRunTime() };
    setGpsWeak(false);
    setShowRunMap(false);
    runCameraSetRef.current = false;
    setViewBox(null);
    lastGoodPointRef.current = Date.now();
    // El vigilante de primer plano, unos segundos más tarde. Con la pantalla
    // apagada Android retiene los puntos de fondo y los suelta todos juntos
    // al volver; el registro tira como repetido todo punto anterior al
    // último, así que si un punto NUEVO del vigilante entrara antes que esa
    // tanda, se perdería entero lo corrido en el bolsillo. En el emulador la
    // tanda llegó en el mismo instante de volver; esto es el margen. Mientras
    // tanto los puntos siguen entrando por la tarea de fondo.
    vigilarDesdeRef.current = Date.now() + ESPERA_VIGILANTE_AL_RETOMAR_MS;

    isRunningRef.current = true;
    engancharCarrera();

    // Lo que la tarea de fondo haya dejado en disco, al registro. Con carrera
    // viva los puntos entran en directo y esto suele venir vacío, pero si hay
    // algo es lo único que queda de ese tramo.
    const enDisco = (await loadAndClearPersistedBgBuffer()).filter(r => r.timestamp >= c.inicio);
    // Si mientras tanto se ha parado la carrera, aquí no hay nada que retomar.
    if (carreraViva !== c) return;
    for (const r of enDisco) {
      // Y si se ha desmontado otra vez, a la carrera viva, no a esta pantalla.
      if (montadoRef.current) handleReadingRef.current(r, false);
      else meterEnCarreraViva(r);
    }
    if (!montadoRef.current || c.enPausa) return;

    arrancarRelojes();
    try {
      await activateScreenAwake();
    } catch (err) {
      console.warn('[carrera viva] no se pudo mantener la pantalla activa:', err);
    }
    // La tarea de fondo debería seguir viva (es la que ha traído los puntos
    // sin pantalla). Si no lo está, se arranca SIN borrar el disco, al revés
    // que startBackgroundUpdates: aquí no hay nada viejo que limpiar.
    try {
      const registrada = await TaskManager.isTaskRegisteredAsync(BACKGROUND_LOCATION_TASK);
      if (!registrada && carreraViva === c && !c.enPausa) {
        await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, BG_LOCATION_OPTIONS);
      }
    } catch (e) {
      console.warn('[carrera viva] no se pudo reanudar la tarea de fondo:', e);
    }
    await vigilarPosicion();
  };

  const pauseRun = async () => {
    setIsPaused(true);
    // En la carrera viva al momento: si Android rehace la pantalla en pausa,
    // al volver tiene que seguir en pausa y no reanudarse sola.
    if (carreraViva) carreraViva.enPausa = true;
    // Manual pause overrides any auto-pause that may have been active.
    trackerRef.current?.pause();
    setIsAutoPaused(false);
    pauseStartedAtRef.current = Date.now();
    if (autoPauseTimer.current) { clearInterval(autoPauseTimer.current); autoPauseTimer.current = null; }
    if (gpsWatchTimer.current) { clearInterval(gpsWatchTimer.current); gpsWatchTimer.current = null; }
    setGpsWeak(false);
    setShowRunMap(false);
    runCameraSetRef.current = false;
    // Sin recorte hasta que el mapa vuelva a moverse: el encuadre guardado es
    // el de la cámara de la carrera y cortaría el territorio recién ganado.
    setViewBox(null);
    deactivateScreenAwake();
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    if (locationRef.current) { locationRef.current.remove(); locationRef.current = null; }
    // Parar background task al pausar
    try {
      const isTask = await TaskManager.isTaskRegisteredAsync(BACKGROUND_LOCATION_TASK);
      if (isTask) await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
    } catch {}
    await borrarBufferDeFondo();
  };

  const resumeRun = async () => {
    setIsPaused(false);
    if (carreraViva) carreraViva.enPausa = false;
    setIsAutoPaused(false);
    // Accumulate the paused duration so the timer math skips over it.
    if (pauseStartedAtRef.current) {
      pausedAccumulatedRef.current += Date.now() - pauseStartedAtRef.current;
      pauseStartedAtRef.current = null;
    }
    // Lo andado en pausa no cuenta: el primer punto empieza tramo nuevo.
    trackerRef.current?.resume(Date.now());
    await activateScreenAwake();
    // El aviso de señal se paraba en la pausa y no volvía a arrancar.
    lastGoodPointRef.current = Date.now();
    arrancarRelojes();

    await startBackgroundUpdates();
    await vigilarPosicion();
  };

  const stopRun = async () => {
    // Guard de idempotencia: si stopRun ya se está ejecutando, ignoramos
    // taps adicionales. Sin esto, un doble tap rápido en STOP llamaba a
    // api.saveRun() dos veces y la carrera contaba doble en stats.
    if (!isRunningRef.current) return;
    isRunningRef.current = false;
    // Fuera la carrera viva: desde aquí la carrera es la que se guarda, y si
    // la pantalla se rehiciera ahora no hay nada que retomar.
    carreraViva = null;
    pilladosEnCarrera.clear();
    objetosCarreraRef.current = null;
    setIsRunning(false);
    marcarCarreraEnMarcha(false);
    setIsPaused(false);
    setIsAutoPaused(false);
    // Freeze the final time before clearing the timer refs.
    setRunTime(computeRunTime());
    // Hora real de la carrera, para el servidor (ver saveRun más abajo).
    const runStartedAtMs = runStartTimeRef.current ?? Date.now();
    const runEndedAtMs = Date.now();
    runStartTimeRef.current = null;
    pauseStartedAtRef.current = null;
    pausedAccumulatedRef.current = 0;
    if (autoPauseTimer.current) { clearInterval(autoPauseTimer.current); autoPauseTimer.current = null; }
    if (gpsWatchTimer.current) { clearInterval(gpsWatchTimer.current); gpsWatchTimer.current = null; }
    setGpsWeak(false);
    setShowRunMap(false);
    runCameraSetRef.current = false;
    // Sin recorte hasta que el mapa vuelva a moverse: el encuadre guardado es
    // el de la cámara de la carrera y cortaría el territorio recién ganado.
    setViewBox(null);
    deactivateScreenAwake();
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    // Limpiar también la ref del watcher para que si se reentra (bug futuro),
    // no intentemos remover un subscription ya cerrado. Antes solo se llamaba
    // .remove() pero la ref quedaba colgando.
    if (locationRef.current) { locationRef.current.remove(); locationRef.current = null; }
    bgReadingsListener = null;
    // Parar background task si estaba activo
    try {
      const isTask = await TaskManager.isTaskRegisteredAsync(BACKGROUND_LOCATION_TASK);
      if (isTask) await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
    } catch {}
    await borrarBufferDeFondo();

    // Si no cerró loop durante la carrera, comprobar si está cerca del inicio al parar
    let cerroCirculoAlParar = false;
    let caminoParaPintar: Coord[] | null = null;
    const allPts = [...pathSegments.flat(), ...pathRef.current];
    if (!loopDetected && allPts.length >= 10) {
      const start = allPts[0];
      const end = allPts[allPts.length - 1];
      const distToStart = getDistance(start, end);
      console.log(`[StopRun] Auto-close check: pts=${allPts.length} distToStart=${distToStart.toFixed(0)}m`);
      if (distToStart < 50) {
        console.log('[StopRun] Auto-cerrando loop');
        pathRef.current.push(start);
        // OJO con el orden: `closeLoop` recorta y une POLÍGONOS contra cada
        // zona rival y cada zona propia, y es con diferencia lo más caro que
        // hace la app. En una carrera larga, un Android justo de memoria se
        // queda ahí y el sistema mata la app — y la carrera todavía no existía
        // en ningún sitio, así que se perdía entera. Le pasó a Oriol15 el
        // 4-oct: pulsó parar, se quedó pensando y se cerró sola.
        //
        // Así que aquí solo se APUNTA que cerró el círculo (que es lo único
        // que necesita el servidor) y el trabajo de pintar se hace al final,
        // con la carrera ya guardada y a salvo.
        cerroCirculoAlParar = true;
        caminoParaPintar = [...pathRef.current];
      }
    }

    // Rellenar SOLO los circuitos que de verdad se cerraron (RunTracker.finish):
    // nunca a través de un hueco, nunca la diagonal imaginaria de A a B.
    const tracker = trackerRef.current;
    let loopsFound = 0;
    if (tracker) {
      loopsFound = tracker.finish().loops;
      claimedCellsRef.current = tracker.cells;
      setClaimedCellsTick(t => t + 1);
    }
    // La distancia de la carrera: la que se veía en pantalla y la que se
    // guarda. Antes el resumen enseñaba la de velocidad y se guardaba el mayor
    // de los dos métodos, así que el resumen y el historial no cuadraban.
    const runDistanceKm = tracker ? tracker.distanceKm : Math.max(distance, distancePosDelta);
    const runPosKm = tracker ? tracker.positionKm : distancePosDelta;

    // 10 pts/km (v1.7 economy). The final total here is a client-side ESTIMATE
    // that assumes every claimed cell is new (1 pt each). The backend recomputes
    // authoritative points (knows which are robbed → 2 pts) and applies streak +
    // PB multipliers — we use res.points (returned by saveRun) in the summary modal.
    const kmPoints = Math.round(runDistanceKm * 10);
    const cellCount = claimedCellsRef.current.size;
    const estimatedCellPoints = cellCount; // assume all new (1 pt each)
    const finalPoints = totalPoints + kmPoints + estimatedCellPoints;
    // XP = puntos totales ÷ 100
    const earnedXP = Math.floor(finalPoints / 100);
    setTotalXP(earnedXP);

    const zonesCount = conqueredZones.filter(z => z.area > 0).length;

    // Anti-noise + anti-cheat: una carrera solo cuenta si el corredor se ha
    // movido de verdad. Doble criterio (deben cumplirse AMBOS):
    //   1. ≥ 5 celdas (antes 3, pero 3 las podía dar GPS drift al sentarse).
    //   2. ≥ 50m de distancia acumulada (drift suma típicamente <20m en una
    //      sesión de 1-2 min; un caminante real cubre 50m en ~40s).
    // Si falla cualquiera de los dos, descartamos la carrera y avisamos.
    const MIN_CELLS_FOR_VALID_RUN = 5;
    const MIN_DISTANCE_KM_FOR_VALID_RUN = 0.05; // 50m
    const isValidRun =
      cellCount >= MIN_CELLS_FOR_VALID_RUN &&
      runDistanceKm >= MIN_DISTANCE_KM_FOR_VALID_RUN;

    if (isValidRun) {
      const closedZones = conqueredZones.filter(z => z.area > 0);
      // Grid (v2): convert the Set of "x,y" keys into the {x,y} objects the
      // backend expects. Sent alongside zones during the transition.
      const claimedCells: { x: number; y: number }[] = [];
      claimedCellsRef.current.forEach(k => {
        const [xs, ys] = k.split(',');
        claimedCells.push({ x: parseInt(xs, 10), y: parseInt(ys, 10) });
      });
      // Activamos el LoadingScreen mientras la carrera se guarda y los cells
      // se recargan. Se desactiva en finally para cubrir éxito y error.
      setSavingRun(true);
      const carrera: CellRunPayload = {
        // El mayor de los dos métodos, el mismo criterio que ya se usaba para
        // decidir si la carrera es válida. Guardar solo el Doppler era
        // incoherente: una carrera podía pasar la validación por posición y
        // registrarse luego con los kilómetros del método que había fallado.
        distanceKm: runDistanceKm,
        durationSecs: runTime,
        points: finalPoints, // client estimate — backend ignores and recomputes
        loopBonus: totalPoints, // legacy: preview de bonos de loop (backend lo clampa)
        loopClosed: loopClosedRef.current || loopsFound > 0 || cerroCirculoAlParar, // v1.10.10: el backend calcula el bono autoritativo
        xp: earnedXP,
        zonesCount,
        zones: closedZones.map(z => ({ coords: z.coords, area: z.area, points: z.points })),
        claimedCells,
        // Con la hora real el servidor detecta si una carrera del Apple Watch
        // importada después es esta misma, grabada a la vez con el reloj.
        source: 'app',
        // Cifras técnicas, sin coordenadas: para poder entender después por qué
        // una carrera reclamó lo que reclamó (ver RunTracker.diag).
        diag: tracker ? { ...tracker.diag } : undefined,
        startedAt: new Date(runStartedAtMs).toISOString(),
        endedAt: new Date(runEndedAtMs).toISOString(),
      };

      // ANTES de mandarla: la carrera se guarda en el móvil.
      //
      // Hasta hoy no existía en ninguna parte hasta que el servidor la
      // confirmaba. Si la app se caía, se quedaba sin memoria, se quedaba sin
      // batería o el usuario la deslizaba, la carrera entera desaparecía — una
      // hora en la calle a la basura, y en Halloween además con sus calabazas y
      // sus fantasmas dentro.
      //
      // Ahora se escribe aquí, se intenta mandar, y SOLO SE BORRA cuando el
      // servidor confirma. Si algo sale mal, se queda esperando y se reintenta
      // sola al volver a abrir la app.
      //
      // El contador de envíos en marcha (guardandoCarrera) se resta UNA sola vez: si algo de lo que va detrás del `then` lanzara,
      // el `catch` también pasaría por aquí y el contador quedaría en negativo.
      guardandoCarrera++;
      let envioTerminado = false;
      const terminarEnvio = () => {
        if (envioTerminado) return;
        envioTerminado = true;
        guardandoCarrera--;
      };
      // Apretada si es una vuelta grande (10-nov-2026, ver copiaCarrera): en
      // Android una copia de más de ~2 MiB se escribía pero no se podía volver
      // a leer, y la carrera se perdía aunque estuviera en el disco.
      const copia = apretarCarrera(carrera);
      try {
        await AsyncStorage.setItem(CARRERA_PENDIENTE, copia);
      } catch (e) {
        console.warn('[pendiente] no se pudo guardar la copia en el móvil:', e);
      }

      api.saveRun(carrera).then(async (res) => {
        // Confirmada: ya no hace falta la copia del móvil — si sigue siendo
        // esta (ver borrarCopiaSiEsLaMisma).
        await borrarCopiaSiEsLaMisma(copia);
        terminarEnvio();
        // Ocultar polígonos ANTES del reload: cuando polygonsVisible=false
        // el render del array colapsa a `false` y React desmonta TODOS los
        // <Polygon>, lo que obliga a la capa nativa de Google Maps a
        // destruir las instancias antiguas (RN-Maps a veces no las destruye
        // si solo cambia la key dentro de un array).
        setPolygonsVisible(false);
        // Recargar las celdas del servidor sobre TODA el área del run (no solo el
        // viewport tight de zoom 17) y VACIAR claimedCellsRef → el mapa post-
        // carrera queda IGUAL que al reabrir la app: solo la verdad del servidor,
        // sin el doble tono / solapes que dejaba la capa local (claimedCellsRef)
        // encima de un territorio desactualizado. Antes NO vaciábamos para no
        // perder las celdas fuera del viewport, pero eso causaba el ruido visual;
        // al traer el área ENTERA del run, vaciar es seguro y consistente.
        await loadCellsForRunArea();
        claimedCellsRef.current = new Set();
        setClaimedCellsTick(t => t + 1);
        setPolygonGeneration(g => g + 1);
        // Esperar 1-2 frames para que el commit de `false` llegue al nativo
        // antes de volver a montar. Sin esta espera React batchearía
        // false→true en el mismo render y nativo nunca vería el unmount.
        await new Promise(r => setTimeout(r, 50));
        setPolygonsVisible(true);
        // Refrescar total_steals para que el desbloqueo de taunts se aplique
        // inmediatamente si el usuario ha cruzado un múltiplo de 10 en esta
        // carrera. Re-lee también XP, que sobreescribimos abajo si vino auth.
        loadUserXP();
        // Crear el resumen con valores AUTORITATIVOS del backend si están
        // disponibles. Antes teníamos un patrón setRunSummary(prev => ...)
        // que era no-op porque runSummary todavía era null (se seteaí en
        // .finally), así que los puntos del backend nunca llegaban al modal.
        const authPoints = typeof res.points === 'number' ? res.points : finalPoints;
        const authXP = typeof res.points === 'number'
          ? Math.floor(res.points / 100)
          : earnedXP;
        // Apagamos LoadingScreen y mostramos resumen en el MISMO render para
        // que React 18 los batchee en una sola transición visual (sin que el
        // resumen "pestañee" sobre el loading).
        setSavingRun(false);
        setRunSummary({
          visible: true,
          distance: runDistanceKm,
          distancePosDelta: runPosKm,
          time: runTime,
          points: authPoints,
          xp: authXP,
          zones: zonesCount,
          breakdown: res.breakdown ?? null,
        });
        setTotalXP(authXP);

        // ── Tarjeta para compartir ──────────────────────────────────────────
        // Agrupamos las celdas robadas por víctima para el bloque rojo. El
        // La tarjeta NO lleva mapa a propósito: publicar el recorrido revela
        // dónde vive el usuario (las carreras salen y vuelven de casa).
        const stealsByName = new Map<string, number>();
        for (const sc of res.stolenCells ?? []) {
          if (!sc.prevOwnerName) continue;
          stealsByName.set(sc.prevOwnerName, (stealsByName.get(sc.prevOwnerName) ?? 0) + 1);
        }
        const steals: ShareSteal[] = [...stealsByName].map(([name, count]) => ({ name, count }));
        // La frase se elige UNA vez aquí, no en cada render: si no, cambiaría
        // sola mientras el usuario mira la tarjeta.
        setShareCard({
          distance: runDistanceKm, time: runTime, points: authPoints,
          cells: cellCount,
          runnerName: user?.username ?? 'Corredor',
          phrase: randomSharePhrase(steals.length > 0),
          city: cityName, steals,
        });
        // Show the "ZONA ROBADA" popup for either system: polygon zones (v1.5)
        // or grid cells (v1.6+). Most runs from v1.6+ will only have stolenCells.
        const hasStolen = (res.stolenZones && res.stolenZones.length > 0) ||
                         (res.stolenCells && res.stolenCells.length > 0);
        if (hasStolen) {
          const names = new Set<string>();
          let stolenPoints = 0;
          if (res.stolenZones) {
            for (const sz of res.stolenZones) {
              if (sz.ownerName) names.add(sz.ownerName);
              stolenPoints += sz.points || 0;
            }
          }
          // Cuenta de celdas robadas en este popup — variable local, no
          // confundir con cellCount del scope exterior (que es el total de
          // celdas claimed en la carrera).
          let stolenCellCount = 0;
          if (res.stolenCells) {
            for (const sc of res.stolenCells) {
              if (sc.prevOwnerName) names.add(sc.prevOwnerName);
              stolenCellCount++;
            }
          }
          // Cada celda robada = 5 pts para el popup (número celebratorio;
          // los puntos reales los calcula el backend).
          stolenPoints += stolenCellCount * 5;
          setPopup({
            visible: true,
            type: 'stolen_by_you',
            points: stolenPoints,
            rivalName: Array.from(names).join(', '),
          });
        } else {
          // Territorio virgen (sin owner previo): mostrar "ZONA CONQUISTADA".
          // Antes esta rama no existía y el popup de conquista solo se disparaba
          // desde el sistema legacy de loops-polígono (closeLoop), nunca desde el
          // flujo real de saveRun con celdas — así que conquistar territorio
          // nuevo sin robar a nadie nunca mostraba nada.
          const newCells = res.newCellCount ?? res.breakdown?.newCells ?? claimedCells.length;
          if (newCells > 0) {
            setPopup({
              visible: true,
              type: 'conquered',
              points: newCells,
            });
          }
        }
      }).catch((err) => {
        terminarEnvio();
        // Si el backend falla, igualmente mostramos resumen con valores
        // estimados — la carrera sí ocurrió y el usuario merece ver lo que
        // hizo aunque no se haya guardado. También alertamos para que sepa
        // que la carrera está perdida (auth expiró, red, etc).
        Alert.alert(
          'No se ha podido guardar todavía',
          'Tu carrera está a salvo en el móvil. Se mandará sola la próxima vez que abras CORRR.',
        );
        console.warn('[StopRun] no se pudo guardar:', String(err?.message ?? err));
        setSavingRun(false);
        setRunSummary({
          visible: true,
          distance: runDistanceKm,
          distancePosDelta: runPosKm,
          time: runTime,
          points: finalPoints,
          xp: earnedXP,
          zones: zonesCount,
        });
      });
      // (sin .finally — setSavingRun(false) se hace en cada branch para
      // batchear en el mismo render que setRunSummary).
    }

    // Y ahora sí, lo caro: recortar y unir los polígonos para pintar la zona.
    // Va AQUÍ, con la carrera ya guardada en el móvil y mandada: si esto se
    // atraganta en un teléfono justo de memoria, lo peor que pasa es que no se
    // vea bien pintada una zona. La carrera ya no se pierde.
    if (caminoParaPintar) {
      try { await closeLoop(caminoParaPintar); } catch (e) { console.warn('[StopRun] no se pudo pintar la zona:', e); }
    }

    setCurrentPath([]);
    pathRef.current = [];
    // Limpiar también pathSegments (líneas discontinuas con dots). Antes
    // quedaban renderizadas encima de las celdas tras terminar la carrera y
    // creaban el efecto "rejilla con puntos" que pedía cerrar/abrir la app.
    // Las celdas (myCellsUnion) ya reflejan el recorrido, no hace falta la
    // polyline encima.
    segmentosRef.current = [];
    setPathSegments([]);

    // Reset camera to north-up flat view
    mapRef.current?.animateCamera({ heading: 0, pitch: 0 }, { duration: 500 });

    // Carrera inválida (muy corta): aviso breve, sin LoadingScreen ni resumen.
    if (!isValidRun && (cellCount > 0 || runDistanceKm > 0)) {
      Alert.alert(
        'Carrera demasiado corta',
        'No has cubierto suficiente distancia. La carrera no se ha guardado.',
        [{ text: 'OK' }],
      );
    }
  };

  const formatTime = (secs: number) => {
    const m = Math.floor(secs / 60).toString().padStart(2, '0');
    const s = (secs % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };

  // pace removed — now showing km/h directly from GPS speed

  // Carga inicial del mapa: el LoadingScreen con el personaje pixelado
  // sustituye al spinner anterior. Como es un Modal, podemos hacer return
  // null del resto del árbol mientras carga (más rápido) o renderizar la
  // app completa y dejar que el modal lo tape. Optamos por la primera para
  // no inicializar MapView hasta tener datos.
  if (mapLoading) {
    return <LoadingScreen visible subtitle="ACTUALIZANDO MAPA" />;
  }

  return (
    <View style={styles.container}>
      <ZonePopup
        visible={popup.visible && popupReady}
        type={popup.type}
        points={popup.points}
        rivalName={popup.rivalName}
        onClose={() => setPopup(p => ({ ...p, visible: false }))}
        onRespond={() => setShowTaunts(true)}
      />

      {/* Robo notif arriving via the inbox (someone stole from us): render the
          existing "te han robado" image with a "Devolver" button. Marks as read
          on dismissal. On Respond opens TauntSelector mode='taunt'. */}
      {currentTaunt?.mode === 'robo_notif' && tauntReady && (
        <ZonePopup
          visible
          type="stolen_from_you"
          rivalName={currentTaunt.from_user_name ?? 'Rival'}
          onClose={async () => {
            try { await api.markTauntsRead([currentTaunt.id]); } catch {}
            setCurrentTaunt(null);
          }}
          onRespond={() => {
            // Con varios ladrones se elige a quién; con uno solo, como siempre.
            if (ladrones.length > 1) {
              const notifId = currentTaunt.id;
              setElegirLadrones({ notifId });
              setTauntReady(false);
              setTimeout(() => setCurrentTaunt(null), 60);
            } else {
              respondToTaunt(currentTaunt, 'taunt');
            }
          }}
        />
      )}

      {/* Received taunt or response: full-screen taunt image.
       *
       *  REGLA de cierre del hilo:
       *  - mode 'taunt'    → la víctima (que sufrió el robo) le manda un
       *                      mensaje al ladrón. El ladrón puede DEVOLVER UNA
       *                      única vez con mode='response'.
       *  - mode 'response' → es la respuesta del ladrón. Aquí termina el hilo:
       *                      NO se muestra botón DEVOLVER para evitar el bucle
       *                      infinito (response → response → response...).
       *                      Solo se puede cerrar el modal. */}
      {(currentTaunt?.mode === 'taunt' || currentTaunt?.mode === 'response') && currentTaunt.taunt_id && tauntReady && (
        <Modal transparent visible animationType="fade" statusBarTranslucent>
          <View style={styles.tauntReceivedContainer}>
            {/* La imagen va la PRIMERA: ahora es absoluta y a pantalla
                completa, así que los hermanos posteriores (X, remitente,
                botón) pintan por encima de ella. */}
            {(() => {
              const img = tauntImageById(currentTaunt.mode, currentTaunt.taunt_id);
              // Sin dibujo en la app: o es un vacile del panel (§9-sexies),
              // que llega con su texto y se pinta en una tarjeta, o es de
              // una versión más nueva y no se enseña nada.
              if (!img) {
                return currentTaunt.texto || currentTaunt.imagen
                  ? <VacileTarjeta grande texto={currentTaunt.texto ?? ''} imagen={currentTaunt.imagen} pestana={currentTaunt.pestana} />
                  : null;
              }
              return (
                <Image
                  source={img}
                  style={styles.tauntReceivedImage}
                  resizeMode="contain"
                />
              );
            })()}
            <TouchableOpacity
              style={styles.tauntReceivedClose}
              onPress={async () => {
                try { await api.markTauntsRead([currentTaunt.id]); } catch {}
                setCurrentTaunt(null);
              }}
            >
              <Ionicons name="close" size={28} color="#fff" />
            </TouchableOpacity>
            <Text style={styles.tauntReceivedFrom}>
              {currentTaunt.from_user_name ?? 'Rival'} te ha enviado un mensaje
            </Text>
            {currentTaunt.mode === 'taunt' ? (
              <TouchableOpacity
                style={styles.tauntReceivedRespond}
                onPress={() => respondToTaunt(currentTaunt, 'response')}
              >
                <Ionicons name="flame" size={18} color="#000" />
                <Text style={styles.tauntReceivedRespondText}>DEVOLVER</Text>
              </TouchableOpacity>
            ) : (
              // mode === 'response': fin del hilo. Botón neutral solo para
              // cerrar el modal — sin opción de seguir respondiendo.
              <TouchableOpacity
                style={[styles.tauntReceivedRespond, styles.tauntReceivedDismiss]}
                onPress={async () => {
                  try { await api.markTauntsRead([currentTaunt.id]); } catch {}
                  setCurrentTaunt(null);
                }}
              >
                <Text style={styles.tauntReceivedDismissText}>CERRAR</Text>
              </TouchableOpacity>
            )}
          </View>
        </Modal>
      )}

      <TauntSelector
        visible={showTaunts}
        mode={tauntTarget?.mode ?? 'taunt'}
        rivalName={tauntTarget?.toName}
        // Desbloqueo progresivo: el primero siempre disponible, +1 cada 10
        // celdas robadas (capped a 10). Mismo umbral para taunts y responses
        // — el usuario lo entiende como "subes de nivel robando".
        unlockedCount={Math.max(1, Math.min(10, 1 + Math.floor(totalSteals / 10)))}
        totalSteals={totalSteals}
        calabazas={calabazas}
        halloweenActivo={halloweenActivo}
        onSend={async (messageId) => {
          // Either the user is responding to a robo/received taunt (tauntTarget
          // is set), or responding to their OWN post-run "stolen_by_you" popup
          // (no specific target — we fall back to alerting only).
          if (tauntTarget?.varios) {
            // Mismo mensaje a cada ladrón elegido, cada uno en su hilo. Un 409
            // (hilo ya contestado) no corta a los demás.
            const enviados: string[] = [];
            let fallos = 0;
            for (const l of tauntTarget.varios) {
              try {
                await api.sendTaunt(l.id, messageId, 'taunt', l.runId || undefined);
                enviados.push(l.id);
              } catch (e: any) {
                if (e?.status === 409) enviados.push(l.id); else fallos++;
              }
            }
            if (enviados.length > 0) {
              Alert.alert('💬 Mensaje enviado',
                enviados.length === 1 ? 'Has enviado tu mensaje.' : `Has enviado tu mensaje a ${enviados.length} personas.`);
              // Los contestados salen de la franja; los demás se quedan.
              setLadrones(prev => {
                const lista = prev.filter(l => !enviados.includes(l.id));
                if (lista.length === 0) AsyncStorage.removeItem(CLAVE_LADRONES).catch(() => {});
                else AsyncStorage.setItem(CLAVE_LADRONES, JSON.stringify(lista)).catch(() => {});
                return lista;
              });
            }
            if (fallos > 0) Alert.alert('Error', `No se pudo enviar a ${fallos}. Inténtalo de nuevo desde la franja.`);
            if (tauntTarget.notifId) { try { await api.markTauntsRead([tauntTarget.notifId]); } catch {} }
            setCurrentTaunt(null);
          } else if (tauntTarget) {
            try {
              await api.sendTaunt(tauntTarget.toUserId, messageId, tauntTarget.mode, tauntTarget.runId || undefined);
              Alert.alert('💬 Mensaje enviado', `Has enviado un mensaje a ${tauntTarget.toName}`);
              // La notificación se marca leída AQUÍ, cuando el mensaje ha salido
              // de verdad. Se usa notifId y no currentTaunt porque el aviso ya
              // está cerrado a estas alturas — y marcarla antes de tiempo era
              // justo lo que dejaba al usuario sin aviso y sin respuesta cuando
              // el selector no llegaba a abrirse.
              if (tauntTarget.notifId) {
                try { await api.markTauntsRead([tauntTarget.notifId]); } catch {}
              }
              setCurrentTaunt(null);
            } catch (e: any) {
              // 409 = hilo ya cerrado (ya hay un taunt/response previo para
              // este run). Mensaje específico en vez del genérico para que el
              // usuario entienda por qué no se envía. También marcamos como
              // leído el inbox item para que no le aparezca otra vez.
              if (e?.status === 409) {
                Alert.alert('Hilo cerrado', e?.body?.error ?? 'En este hilo solo se permite un mensaje y una respuesta.');
                // Hilo cerrado: no hay nada que reintentar, así que sí se marca
                // leída para no volver a ofrecer algo imposible.
                if (tauntTarget.notifId) {
                  try { await api.markTauntsRead([tauntTarget.notifId]); } catch {}
                }
                setCurrentTaunt(null);
              } else {
                Alert.alert('Error', 'No se pudo enviar el mensaje. Inténtalo de nuevo.');
              }
            }
          } else {
            // Legacy path: post-run stolen_by_you popup → user picks taunt but
            // we don't know specific target. Just confirm visually.
            Alert.alert('💬 Mensaje enviado', 'Tu mensaje ha sido enviado.');
          }
          setShowTaunts(false);
          setTauntTarget(null);
        }}
        onClose={() => { setShowTaunts(false); setTauntTarget(null); }}
      />

      {/* LoadingScreen post-carrera: cubre la pantalla entre STOP y resumen.
          Personaje pixelado + logo + slogan estilo grafiti. Aparece solo
          mientras saveRun + loadCells están en vuelo (savingRun = true). */}
      <LoadingScreen visible={savingRun} />

      {/* Resumen post-carrera. Espera a que se cierre la cartela de zona: iOS
          no presenta bien dos <Modal> a la vez — el segundo se quedaba en el
          limbo y solo aparecía cuando algo forzaba un re-render (cambiar de
          pestaña a Perfil/Stats/Ranking). Encadenándolos, primero se ve la
          cartela y al cerrarla aparece el resumen, que es además el orden
          narrativo correcto. Si no hubo cartela, sale directo. */}
      {runSummary?.visible && summaryReady && (
        <Modal transparent visible animationType="fade" statusBarTranslucent>
          <View style={styles.summaryOverlay}>
            <View style={styles.summaryCard}>
              <Text style={styles.summaryTitle}>CARRERA COMPLETADA</Text>

              <View style={styles.summaryStats}>
                <View style={styles.summaryStat}>
                  <Text style={styles.summaryStatValue}>{runSummary.distance.toFixed(2)}</Text>
                  <Text style={styles.summaryStatLabel}>km</Text>
                </View>
                <View style={styles.summaryDivider} />
                <View style={styles.summaryStat}>
                  <Text style={styles.summaryStatValue}>{formatTime(runSummary.time)}</Text>
                  <Text style={styles.summaryStatLabel}>tiempo</Text>
                </View>
                <View style={styles.summaryDivider} />
                <View style={styles.summaryStat}>
                  <Text style={styles.summaryStatValue}>{runSummary.zones}</Text>
                  <Text style={styles.summaryStatLabel}>zonas</Text>
                </View>
              </View>

              <View style={styles.summaryPoints}>
                <View style={styles.summaryPointsRow}>
                  <Ionicons name="flame" size={20} color={colors.orange} />
                  <Text style={styles.summaryPointsValue}>{runSummary.points}</Text>
                  <Text style={styles.summaryPointsLabel}>puntos</Text>
                </View>
                <View style={styles.summaryXpRow}>
                  <Ionicons name="star" size={18} color="#FFD700" />
                  <Text style={styles.summaryXpValue}>+{runSummary.xp} XP</Text>
                </View>
              </View>

              {/* Desglose de puntos (v1.10.10): hace visible de dónde sale el
                  total. Antes el usuario veía un número opaco; ahora ve km,
                  celdas, robos, bono de cierre y multiplicadores. */}
              {runSummary.breakdown && (
                <View style={styles.summaryBreakdown}>
                  <BreakdownRow label="Distancia" value={`+${runSummary.breakdown.kmPoints}`} hint={`${runSummary.distance.toFixed(2)} km`} />
                  {(runSummary.breakdown.newCells ?? 0) > 0 && (
                    <BreakdownRow label="Celdas nuevas" value={`+${runSummary.breakdown.newCells}`} hint={`${runSummary.breakdown.newCells} × 1`} />
                  )}
                  {(runSummary.breakdown.stolenCells ?? 0) > 0 && (
                    <BreakdownRow label="Celdas robadas" value={`+${(runSummary.breakdown.stolenCells ?? 0) * 2}`} hint={`${runSummary.breakdown.stolenCells} × 2`} />
                  )}
                  {runSummary.breakdown.loopBonus > 0 && (
                    <BreakdownRow label="Cierre de círculo" value={`+${runSummary.breakdown.loopBonus}`} hint="¡zona cerrada!" />
                  )}
                  {/* Lo de DENTRO del cerco. Es lo que más puntos da con
                      diferencia y era justo lo que no se enseñaba: el total
                      salía por las nubes y ninguna línea lo explicaba. */}
                  {(runSummary.breakdown.puntosCerco ?? 0) > 0 && (
                    <BreakdownRow
                      label="Lo de dentro del cerco"
                      value={`+${runSummary.breakdown.puntosCerco}`}
                      hint={`${(runSummary.breakdown.cercadas ?? 0).toLocaleString('es-ES')} celdas rodeadas`}
                      highlight
                    />
                  )}
                  {runSummary.breakdown.pbMultiplier > 1 && (
                    <BreakdownRow label="Récord personal" value="×1.2" hint="nueva mejor distancia" highlight />
                  )}
                  {runSummary.breakdown.streakMultiplier > 1 && (
                    <BreakdownRow label={`Racha ${runSummary.breakdown.streakDays} días`} value="×1.5" hint="¡sigue así!" highlight />
                  )}
                  {runSummary.breakdown.dobleBienvenida && (
                    <BreakdownRow label="Primeros pasos" value="×2" hint="mientras tengas menos de 100 puntos" highlight />
                  )}
                  {/* Y si el tope ha mordido, se dice. Un total más bajo que la
                      suma de arriba, sin explicación, parece un error nuestro. */}
                  {runSummary.breakdown.topeAplicado && (
                    <BreakdownRow
                      label="Tope de esta carrera"
                      value={`${(runSummary.breakdown.tope ?? 0).toLocaleString('es-ES')}`}
                      hint={`salían ${(runSummary.breakdown.puntosBrutos ?? 0).toLocaleString('es-ES')} · 2.000 por km`}
                    />
                  )}
                  {/* Las calabazas van LAS ÚLTIMAS y después del tope, porque
                      se suman por fuera: 200 son 200 aunque la carrera se haya
                      topado. Puestas antes, la cuenta no salía. */}
                  {(runSummary.breakdown.calabazas ?? runSummary.breakdown.objetos ?? 0) > 0 && (
                    <BreakdownRow
                      label={`Calabazas (${runSummary.breakdown.calabazas ?? runSummary.breakdown.objetos})`}
                      value={`+${runSummary.breakdown.puntosCalabazas ?? runSummary.breakdown.puntosObjetos ?? 0}`}
                      hint={runSummary.breakdown.topeAplicado ? 'por el camino · aparte del tope' : 'por el camino'}
                      highlight
                    />
                  )}
                  {runSummary.breakdown.campana && (
                    <BreakdownRow
                      label={`${runSummary.breakdown.campana.nombre} (${runSummary.breakdown.campana.cuantos})`}
                      value={`+${runSummary.breakdown.campana.puntos}`}
                      hint={runSummary.breakdown.topeAplicado ? 'por el camino · aparte del tope' : 'por el camino'}
                      highlight
                    />
                  )}
                  {/* Los zombis van en su propia línea y en rojo. Sumados a las
                      calabazas darían un "Calabazas (2) -300" que no hay quien
                      entienda. */}
                  {/* Los fantasmas, uno por línea. Es donde se ve el truco o
                      trato: tres fantasmas pueden ser +500, nada y −1.000, y
                      sumarlos en una sola línea se cargaría la gracia. */}
                  {(runSummary.breakdown.fantasmas ?? []).map((p, i) => (
                    <BreakdownRow
                      key={`fantasma-${i}`}
                      label={p > 0 ? 'Fantasma · ¡trato!' : p < 0 ? 'Fantasma · ¡truco!' : 'Fantasma'}
                      value={p > 0 ? `+${p}` : p < 0 ? `${p}` : '0'}
                      hint={p === 0 ? 'te has librado' : undefined}
                      highlight={p > 0}
                      malo={p < 0}
                    />
                  ))}
                </View>
              )}

              {/* Compartir. Cierra el resumen antes de abrir la tarjeta: iOS no
                  presenta bien dos <Modal> a la vez (mismo motivo por el que el
                  resumen espera a la cartela de zona). */}
              {shareCard && (
                <TouchableOpacity
                  style={styles.summaryShareBtn}
                  onPress={() => { setRunSummary(null); setShareVisible(true); }}
                >
                  <Ionicons name="share-social" size={17} color={colors.orange} />
                  <Text style={styles.summaryShareBtnText}>COMPARTIR</Text>
                </TouchableOpacity>
              )}

              <TouchableOpacity
                style={styles.summaryBtn}
                onPress={() => setRunSummary(null)}
              >
                <Text style={styles.summaryBtnText}>CERRAR</Text>
              </TouchableOpacity>
            </View>
          </View>
        </Modal>
      )}

      {/* Tarjeta para compartir en redes (Instagram, WhatsApp…) */}
      <ShareRunCard
        visible={shareVisible}
        data={shareCard}
        onClose={() => setShareVisible(false)}
      />

      {/* Popup zona propia — centinela */}
      {selectedZone && (
        <Modal transparent visible animationType="fade" statusBarTranslucent>
          <View style={styles.summaryOverlay}>
            <View style={styles.zoneCard}>
              <TouchableOpacity style={styles.zoneCardClose} onPress={() => setSelectedZone(null)}>
                <Ionicons name="close" size={22} color={colors.textSecondary} />
              </TouchableOpacity>

              <Ionicons name="shield" size={40} color={colors.orange} />
              <Text style={styles.zoneCardTitle}>TU ZONA</Text>
              <Text style={styles.zoneCardPoints}>{selectedZone.points} pts</Text>
              {selectedZone.conquered_at && (
                <Text style={styles.zoneCardDate}>
                  Conquistada {new Date(selectedZone.conquered_at).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' })}
                </Text>
              )}

              <View style={styles.sentinelSection}>
                <Text style={styles.sentinelTitle}>🛡️ PROTEGER CON CENTINELA</Text>
                <Text style={styles.sentinelDesc}>Evita que te roben esta zona</Text>

                {[
                  { hours: 6, cost: 100 },
                  { hours: 12, cost: 250 },
                  { hours: 24, cost: 500 },
                ].map(opt => {
                  const canAfford = userXP >= opt.cost;
                  return (
                    <TouchableOpacity
                      key={opt.hours}
                      style={[styles.sentinelOption, !canAfford && styles.sentinelOptionLocked]}
                      onPress={() => {
                        if (canAfford) {
                          setUserXP(xp => xp - opt.cost);
                          Alert.alert(
                            '🛡️ Centinela activado',
                            `Tu zona está protegida durante ${opt.hours}h`,
                          );
                          setSelectedZone(null);
                          // TODO: enviar al backend
                        } else {
                          setSelectedZone(null);
                          onNavigateToShop?.();
                        }
                      }}
                    >
                      <View style={styles.sentinelOptionLeft}>
                        <Text style={styles.sentinelHours}>{opt.hours}h</Text>
                      </View>
                      {canAfford ? (
                        <View style={styles.sentinelOptionRight}>
                          <Ionicons name="star" size={14} color="#FFD700" />
                          <Text style={styles.sentinelCost}>{opt.cost} XP</Text>
                        </View>
                      ) : (
                        <View style={styles.sentinelOptionRight}>
                          <Ionicons name="cart" size={14} color={colors.orange} />
                          <Text style={styles.sentinelBuy}>Comprar XP</Text>
                        </View>
                      )}
                    </TouchableOpacity>
                  );
                })}

                <Text style={styles.sentinelBalance}>Tu saldo: ⭐ {userXP} XP</Text>
              </View>
            </View>
          </View>
        </Modal>
      )}

      {/* Popup zona rival — info + agregar amigo */}
      {/* Al tocar el territorio de alguien se abre SU FICHA: la misma que
          sale en el ranking. Antes aquí había otra tarjeta distinta y más
          pobre, así que la misma persona se veía de dos formas según por
          dónde llegaras. */}
      <FichaCorredor
        userId={selectedRivalZone?.owner_id ?? null}
        onClose={() => setSelectedRivalZone(null)}
        conAmigo
      />

      <BuscadorCiudad
        visible={buscadorAbierto}
        onClose={() => setBuscadorAbierto(false)}
        onIr={irACiudad}
      />

      <View style={styles.header}>
        {/* numberOfLines + el flex del contenedor son lo que impide que un
            nombre largo ("Sant Cugat del Vallès") empuje el botón de refrescar
            fuera de la pantalla. Antes este bloque crecía sin límite y el
            botón se salía por la derecha. */}
        <View style={styles.headerTitles}>
          <Text style={styles.cityLabel} numberOfLines={1}>{cityName}</Text>
          <Text style={styles.citySubtitle} numberOfLines={1}>{user?.username ?? 'Runner'}</Text>
        </View>
        {/* Botón de refrescar el mapa. Sustituye a los antiguos contadores de
            sesión (llama=puntos, bandera=zonas) que eran poco útiles. Recarga
            celdas/zonas y fuerza un remount limpio de los polígonos → arregla el
            caso "perímetro marcado pero interior opaco" tras una carrera sin
            tener que salir del mapa. */}
        <TouchableOpacity
          style={styles.refreshBtn}
          onPress={refreshMap}
          disabled={refreshingMap}
          activeOpacity={0.7}
        >
          {refreshingMap ? (
            <ActivityIndicator size="small" color={colors.orange} />
          ) : (
            <Ionicons name="refresh" size={20} color={colors.orange} />
          )}
          <Text style={styles.refreshBtnText}>{refreshingMap ? 'Actualizando' : 'Refrescar'}</Text>
        </TouchableOpacity>
      </View>
      <FranjaLadrones nombres={ladrones.map(l => l.nombre)} onCerrar={cerrarFranjaLadrones}
        onPulsar={() => setElegirLadrones({})} />
      <ElegirLadrones
        visible={!!elegirLadrones}
        ladrones={ladrones}
        onCancelar={() => {
          const n = elegirLadrones?.notifId;
          setElegirLadrones(null);
          if (n) api.markTauntsRead([n]).catch(() => {});
        }}
        onContinuar={(elegidos) => {
          const notifId = elegirLadrones?.notifId;
          setTauntTarget({
            toUserId: elegidos[0].id, toName: elegidos.length === 1 ? elegidos[0].nombre : `${elegidos.length} personas`,
            runId: elegidos[0].runId, mode: 'taunt', notifId, varios: elegidos,
          });
          setShowTaunts(true);
          // El selector de mensajes se monta antes de retirar este (iOS).
          setTimeout(() => setElegirLadrones(null), 60);
        }}
      />

      {/* MapView siempre montado en el árbol — durante la carrera lo tapa el
          runningScreen (overlay absoluto). Antes lo ocultábamos con display:
          'none', pero RN Maps no refresca bien los polígonos al volver visible
          y las celdas aparecían sueltas/sin unificar. Con overlay encima, el
          mapa nativo sigue vivo y al terminar la carrera se ve la unión
          correcta sin tener que cerrar/abrir la app. */}
      <View style={styles.mapContainer}>
        <MapView
          ref={mapRef}
          style={styles.map}
          provider={PROVIDER_GOOGLE}
          initialRegion={mapRegion}
          customMapStyle={MAP_STYLE}
          showsUserLocation
          showsMyLocationButton={false}
          showsCompass={false}
          toolbarEnabled={false}
          onRegionChangeComplete={(region) => {
            currentDelta.current = { latDelta: region.latitudeDelta, lngDelta: region.longitudeDelta };
            // Qué parte del territorio se calcula y dibuja. Se piden al mapa sus
            // límites REALES: con la cámara girada e inclinada de la carrera,
            // el centro y el zoom no dicen lo que se ve, y la caja salía más
            // pequeña de la cuenta — el territorio se cortaba en una recta
            // vertical por su borde (Ibanto, 21-sep, junto a la Sagrada
            // Família). Durante la carrera no se recorta nada: se dibuja todo
            // lo cargado. Solo se recalcula si el encuadre sale del bloque
            // actual, así que mover el mapa un poco no rehace ningún polígono.
            if (!isRunning) {
              const porRegion: VisibleBounds = {
                north: region.latitude + region.latitudeDelta / 2,
                south: region.latitude - region.latitudeDelta / 2,
                east: region.longitude + region.longitudeDelta / 2,
                west: region.longitude - region.longitudeDelta / 2,
              };
              const aplicar = (b: VisibleBounds) => {
                const caja = visibleCellBox(b);
                setViewBox(prev => (sameBox(prev, caja) ? prev : caja));
              };
              mapRef.current?.getMapBoundaries()
                .then(({ northEast, southWest }) => aplicar({
                  north: northEast.latitude, south: southWest.latitude,
                  east: northEast.longitude, west: southWest.longitude,
                }))
                .catch(() => aplicar(porRegion));
            }
            // Comprobar si está demasiado lejos para mostrar zonas
            // El aviso tiene que usar EL MISMO umbral que decide borrar las
            // celdas. Usaba el de las zonas (0.15) mientras el borrado usa el
            // de las celdas (0.02): entre esos dos valores el territorio
            // desaparecía del mapa sin que se mostrase ningún mensaje, y el
            // usuario solo veía esfumarse lo que había conquistado.
            setZoomedOutTooMuch(region.latitudeDelta > MAX_DELTA_FOR_CELLS);
            // Escalones de 1,4×: el agrupado solo se rehace cuando el zoom
            // cambia de verdad, no en cada pellizco.
            setEscalonZoom(Math.round(Math.log(region.longitudeDelta) / Math.log(1.4)));

            // Recargar el territorio de la zona a la que te has movido. Antes
            // esto no se hacía: las celdas eran las de tu posición inicial y
            // nada más, así que al desplazar el mapa a otra ciudad no aparecía
            // nada — parecía que tus carreras se habían perdido cuando lo que
            // pasaba es que nunca se pedían.
            //
            // Durante una carrera no se recarga: el mapa está tapado por la
            // pantalla de carrera y las celdas que importan son las que se
            // están pintando en vivo.
            if (!isRunning) {
              if (regionReloadTimer.current) clearTimeout(regionReloadTimer.current);
              regionReloadTimer.current = setTimeout(() => {
                loadCellsSiNueva(region.latitude, region.longitude);
              }, 600);
            }
            // Limitar al territorio español
            const clampedLat = Math.max(SPAIN_BOUNDS.south, Math.min(SPAIN_BOUNDS.north, region.latitude));
            const clampedLng = Math.max(SPAIN_BOUNDS.west, Math.min(SPAIN_BOUNDS.east, region.longitude));
            if (clampedLat !== region.latitude || clampedLng !== region.longitude) {
              mapRef.current?.animateToRegion({
                ...region,
                latitude: clampedLat,
                longitude: clampedLng,
              }, 300);
            }
          }}
        >
          {/* Grid v2 — unified territory polygons. Each owner's cells are merged
              into one (or several disjoint) polygons with a single perimeter
              stroke and no internal cell lines. polygon-clipping handles holes
              for surrounded enemy cells. Tappable rivals open the info modal.
              `polygonsVisible` se pone a false 1 frame al terminar una carrera
              para forzar el unmount de las instancias nativas (ver state). */}
          {polygonsVisible && rivalCellsUnions.map((rival, rivalIdx) =>
            rival.polygons.map((p, polyIdx) => {
              // UUID del owner → garantiza color único por usuario (no por nombre).
              // El color lo manda el servidor, que es quien puede repartirlos
              // sin que se parezcan entre sí. El de aquí es el respaldo para
              // cuando el servidor todavía no lo manda.
              const ownerColor = rival.ownerColor ?? getRivalColor(rival.ownerId);
              return (
                <Polygon
                  // La clave YA NO lleva el número de puntos del contorno.
                  // Con él, cualquier cambio en el territorio de un rival
                  // destruía su dibujo y creaba otro; con cientos en pantalla,
                  // eso es lo que hacía que refrescar diera tirones. Ahora el
                  // dibujo se queda y solo se le cambian las coordenadas.
                  // polygonGeneration sigue: al terminar una carrera bumpea y
                  // se remonta todo limpio de una vez.
                  key={`rival-${polygonGeneration}-${rival.ownerId}-${polyIdx}`}
                  coordinates={p.outer}
                  holes={p.holes.length > 0 ? p.holes : undefined}
                  fillColor={`${ownerColor}${RELLENO_TERRITORIO}`}
                  strokeColor={`${ownerColor}${BORDE_TERRITORIO}`}
                  strokeWidth={1.5}
                  tappable
                  onPress={() => {
                    // El territorio ya no se pide aquí: lo pide la propia
                    // ficha. Pedirlo en los dos sitios eran dos viajes al
                    // servidor por cada toque en el mapa.
                    setSelectedRivalZone({
                      id: `rival-${rival.ownerId}-${polyIdx}`,
                      polygon: p.outer,
                      area_km2: 0,
                      points: 0,
                      center_lat: 0,
                      center_lng: 0,
                      conquered_at: undefined,
                      owner_id: rival.ownerId,
                      owner_name: rival.ownerName,
                      owner_war_cry: rival.ownerWarCry,
                      is_mine: false,
                    });
                  }}
                />
              );
            })
          )}
          {polygonsVisible && myCellsUnion.map((p, i) => (
            <Polygon
              // Sin el número de puntos en la clave: durante una carrera el
              // territorio crece en cada celda nueva, y rehacer el dibujo
              // entero cada vez era el tirón más gordo del mapa en marcha.
              key={`mine-${polygonGeneration}-${i}`}
              coordinates={p.outer}
              holes={p.holes.length > 0 ? p.holes : undefined}
              fillColor={`${colors.orange}${RELLENO_TERRITORIO}`}
              strokeColor={`${colors.orange}${BORDE_TERRITORIO}`}
              strokeWidth={1.5}
              tappable
              onPress={() => Alert.alert('🟧 Tu territorio', 'Esta celda es tuya.')}
            />
          ))}

          {/* Ruta actual — segmentos anteriores (sin teleport lines) */}
          {pathSegments.map((seg, i) => seg.length > 1 && (
            <Polyline
              key={`seg-${i}`}
              coordinates={seg}
              strokeColor={colors.orangeLight}
              strokeWidth={4}
              lineDashPattern={[8, 4]}
              lineCap="round"
            />
          ))}
          {/* Segmento actual */}
          {currentPath.length > 1 && (
            <Polyline
              coordinates={currentPath}
              strokeColor={loopDetected ? colors.success : colors.orangeLight}
              strokeWidth={4}
              lineDashPattern={loopDetected ? undefined : [8, 4]}
              lineCap="round"
            />
          )}

          {/* Objetos del mapa: se cogen pasando por encima al correr. */}
          {/* Las calabazas solo si Halloween está encendido desde el panel: la
              versión se publica semanas antes del evento. */}
          {/* `!zoomedOutTooMuch` además de vaciarlos al cargar: entre que se
              aleja el mapa y termina la recarga hay unos fotogramas en los que
              el territorio ya no está y ellos todavía sí. */}
          {(halloweenActivo || campanaActiva) && !zoomedOutTooMuch && gruposObjetos.map(g => (
            <Marker
              key={`objeto-${g.clave}`}
              coordinate={{ latitude: g.lat, longitude: g.lng }}
              anchor={{ x: 0.5, y: 0.5 }}
              tracksViewChanges={objetosEnDirecto}
            >
              <View style={styles.chincheta}>
                <Image source={dibujoDe(g.tipo)} style={styles.objeto} resizeMode="contain" />
                {g.cuantos > 1 && (
                  <View style={styles.montonChapa}>
                    <Text style={styles.montonTexto}>{g.cuantos}</Text>
                  </View>
                )}
              </View>
            </Marker>
          ))}

          {/* Punto de inicio */}
          {currentPath.length > 0 && isRunning && (
            <Polygon
              coordinates={[
                { latitude: currentPath[0].latitude + 0.0001, longitude: currentPath[0].longitude },
                { latitude: currentPath[0].latitude - 0.0001, longitude: currentPath[0].longitude + 0.0001 },
                { latitude: currentPath[0].latitude - 0.0001, longitude: currentPath[0].longitude - 0.0001 },
              ]}
              fillColor={colors.success}
              strokeColor={colors.success}
              strokeWidth={1}
            />
          )}
        </MapView>

        {/* Banner: acércate para ver zonas */}
        {zoomedOutTooMuch && !isRunning && (
          <View style={styles.zoomBanner}>
            <Ionicons name="search-outline" size={16} color={colors.orange} />
            <Text style={styles.zoomBannerText}>Acércate para ver los territorios</Text>
          </View>
        )}

        {/* Botón centrar en mi ubicación (oculto mientras corres, el mapa ya te sigue) */}
        {!isRunning && (
          <>
            <TouchableOpacity
              style={[styles.centerBtn, styles.buscarBtn]}
              onPress={() => setBuscadorAbierto(true)}
            >
              <Ionicons name="search" size={20} color={colors.orange} />
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.centerBtn}
              onPress={irAMiUbicacion}
              disabled={centrando}
            >
              {centrando
                ? <ActivityIndicator size="small" color={colors.orange} />
                : <Ionicons name="locate" size={22} color={colors.orange} />}
            </TouchableOpacity>
          </>
        )}

        {/* Estás mirando otra ciudad. Sin esto, el mapa enseña un sitio que no
            es el tuyo y no hay forma de saber cuál ni cómo volver. */}
        {ciudadMirando && !isRunning && (
          <TouchableOpacity
            style={styles.mirandoBanner}
            onPress={() => { setCiudadMirando(null); irAMiUbicacion(); }}
            activeOpacity={0.85}
          >
            <Ionicons name="eye-outline" size={15} color={colors.orange} />
            <Text style={styles.mirandoTexto} numberOfLines={1}>{ciudadMirando}</Text>
            <Text style={styles.mirandoVolver}>VOLVER A LO MÍO</Text>
          </TouchableOpacity>
        )}

        {/* Loop detectado banner */}
        {loopDetected && (
          <View style={styles.loopBanner}>
            <Ionicons name="checkmark-circle" size={20} color={colors.success} />
            <Text style={styles.loopBannerText}>¡Zona cerrada! Calculando...</Text>
          </View>
        )}

        {/* Has pisado una calabaza. Sale aquí y en la pantalla de carrera,
            que es donde está mirando quien corre. */}
        {objetoCogido && (
          <View style={[styles.cogido, objetoCogido.puntos < 0 && styles.pisadoMalo]} pointerEvents="none">
            <Image source={dibujoDe(objetoCogido.tipo)} style={styles.objeto} resizeMode="contain" />
            <Text style={styles.cogidoTexto}>{textoObjeto(objetoCogido)}</Text>
          </View>
        )}

        {/* Anti-trampa: aviso velocidad excesiva */}
        {(buscandoGps || gpsWeak) && (
          // Corriendo, las cifras ocupan la franja de abajo: el aviso sube
          // para no quedar debajo de ellas. Al empezar, mientras aún no ha
          // habido ninguna lectura, no es "sin señal": es que la está buscando.
          <View style={[styles.gpsBanner, isRunning && styles.gpsBannerSobreCifras]}>
            <Ionicons name={buscandoGps ? 'locate' : 'warning'} size={18} color="#FFB300" />
            <Text style={styles.gpsBannerText}>
              {buscandoGps ? 'Buscando GPS…' : 'Sin señal GPS suficiente — no se está registrando'}
            </Text>
          </View>
        )}
        {speedWarning && (
          <View style={styles.speedBanner}>
            <Ionicons name="speedometer" size={18} color="#FF3B30" />
            <Text style={styles.speedBannerText}>Velocidad no válida — ¡corre, no conduzcas!</Text>
          </View>
        )}

        {/* Stats carrera */}
        {isRunning && (
          <View style={styles.runningOverlay}>
            <View style={styles.runStatItem}>
              <Text style={styles.runStatValue}>{distance.toFixed(2)}</Text>
              <Text style={styles.runStatLabel}>km</Text>
            </View>
            <View style={styles.runStatDivider} />
            <View style={styles.runStatItem}>
              <Text style={styles.runStatValue}>{currentSpeed.toFixed(1)}</Text>
              <Text style={styles.runStatLabel}>km/h</Text>
            </View>
            <View style={styles.runStatDivider} />
            <View style={styles.runStatItem}>
              <Text style={styles.runStatValue}>{formatTime(runTime)}</Text>
              <Text style={styles.runStatLabel}>tiempo</Text>
            </View>
          </View>
        )}

      </View>

      {/* Strava-mode fullscreen: durante la carrera lo renderizamos como Modal
          a nivel app para tapar TAMBIÉN la tab bar (Mapa/Stats/Ranking/...).
          Antes era un overlay solo dentro del mapContainer y dejaba el menú
          inferior visible — ahí no se podía pulsar (la app sigue en MapScreen)
          y le quitaba espacio a las parciales, que chocaban con los botones
          de pausa/stop. Ahora todo cabe holgado y los controles van dentro
          del propio modal. */}
      <Modal
        // Si iOS no llega a presentarla, se vuelve a montar sola (pantallaCarrera).
        key={`carrera-${pantallaCarrera.clave}`}
        visible={isRunning && !showRunMap}
        onShow={pantallaCarrera.onShow}
        transparent={false}
        animationType="fade"
        statusBarTranslucent
        // Bloqueamos el botón back físico de Android durante la carrera —
        // si no, el usuario podría salirse sin parar el GPS.
        onRequestClose={() => {}}
      >
        {/* Layout estilo Strava (en negro):
             - Logo pequeño + badge PAUSADO arriba.
             - 3 stats apilados con cifras MUY grandes (76px) y label encima.
             - Botón pill ancho abajo (PAUSAR en marcha; STOP + REANUDAR en pausa).
             - paddingBottom amplio para que el botón no quede por debajo de
               la nav bar de Android (Xiaomi, gestos, etc.). */}
        <View style={styles.runningScreen}>
          {/* Una sola fila arriba: logo, el estado (pausa) en el centro y
              MAPA a la derecha. Alto fijo para que aparecer o desaparecer el
              badge no mueva nada de lo de abajo. */}
          <View style={styles.runningTop}>
            <Image
              source={require('../../assets/icon.png')}
              style={styles.runningLogo}
              resizeMode="contain"
            />
            <View style={styles.runningTopCentro}>
              {(isPaused || isAutoPaused) && (
                <View style={styles.pausedBadge}>
                  <Ionicons name="pause" size={14} color={colors.orange} />
                  <Text style={styles.pausedBadgeText}>
                    {isAutoPaused && !isPaused ? 'AUTO-PAUSA' : 'PAUSADO'}
                  </Text>
                </View>
              )}
            </View>
            <TouchableOpacity
              style={styles.verMapaBtn}
              onPress={() => setShowRunMap(true)}
              activeOpacity={0.8}
              accessibilityLabel="Ver el mapa"
            >
              <Ionicons name="map" size={18} color={colors.orange} />
              <Text style={styles.verMapaText}>MAPA</Text>
            </TouchableOpacity>
          </View>

          {/* El cartel de sin señal vivía solo en el mapa, y el mapa está
              tapado por esta pantalla durante toda la carrera: nadie lo veía.
              Va FLOTANDO sobre el contenido: si empujara, al aparecer y
              desaparecer descolocaría el tiempo, la distancia y la frase. */}
          <View style={styles.avisoSlot} pointerEvents="none">
            {objetoCogido && (
              <View style={[styles.cogidoRun, objetoCogido.puntos < 0 && styles.pisadoMalo]}>
                <Image source={dibujoDe(objetoCogido.tipo)} style={styles.objeto} resizeMode="contain" />
                <Text style={styles.cogidoTexto}>{textoObjeto(objetoCogido)}</Text>
              </View>
            )}
            {(buscandoGps || gpsWeak) && (
              <View style={styles.gpsBannerRun}>
                <Ionicons name={buscandoGps ? 'locate' : 'warning'} size={18} color="#FFB300" />
                <Text style={styles.gpsBannerText}>
                  {buscandoGps ? 'Buscando GPS…' : 'Sin señal GPS — no se está registrando'}
                </Text>
              </View>
            )}
          </View>

          {/* Stats apilados verticales. flex:1 reparte espacio uniformemente
              entre los 3 bloques sin que se solapen con el botón de abajo. */}
          <View style={styles.statsStack}>
            <View style={styles.statBlockBig}>
              <Text style={styles.statBigLabel}>TIEMPO</Text>
              <Text style={styles.statBigValue}>{formatTime(runTime)}</Text>
            </View>
            <View style={styles.statBlockBig}>
              <Text style={styles.statBigLabel}>DISTANCIA (KM)</Text>
              <Text style={styles.statBigValue}>{distance.toFixed(2)}</Text>
            </View>
            <View style={styles.statBlockBig}>
              {USE_PHRASES_INSTEAD_OF_SPEED ? (
                <View style={styles.phraseBox}>
                  <Text
                    style={[styles.motivationalPhrase, { fontSize: phraseFontSize(runPhrase) }]}
                    adjustsFontSizeToFit
                    numberOfLines={4}
                    minimumFontScale={0.4}
                  >
                    {runPhrase}
                  </Text>
                </View>
              ) : (
                <>
                  <Text style={styles.statBigLabel}>VELOCIDAD (KM/H)</Text>
                  <Text style={styles.statBigValue}>{currentSpeed.toFixed(1)}</Text>
                </>
              )}
            </View>
          </View>

          {/* Controles abajo. En marcha = un único pill PAUSAR ancho.
              En pausa = STOP (rojo) + REANUDAR (verde) en fila. */}
          <View style={styles.runControlsInModal}>
            {!isPaused ? (
              <TouchableOpacity style={styles.pausePillBtn} onPress={pauseRun} activeOpacity={0.85}>
                <Ionicons name="pause" size={22} color="#fff" />
                <Text style={styles.pausePillText}>PAUSAR</Text>
              </TouchableOpacity>
            ) : (
              <View style={styles.pausedControlsRow}>
                <TouchableOpacity style={styles.stopPillBtn} onPress={stopRun} activeOpacity={0.85}>
                  <Ionicons name="stop" size={20} color="#fff" />
                  <Text style={styles.stopPillText}>PARAR</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.resumePillBtn} onPress={resumeRun} activeOpacity={0.85}>
                  <Ionicons name="play" size={20} color="#fff" />
                  <Text style={styles.resumePillText}>REANUDAR</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        </View>
      </Modal>

      <View style={styles.bottom}>
        {!isRunning && (
          <View style={styles.territoryRow}>
            {[
              { value: `${conqueredZones.filter(z => z.area > 0).length}`, label: 'Zonas' },
              { value: `${distance.toFixed(1)} km`, label: 'Distancia' },
              { value: `${totalPoints}`, label: 'Puntos' },
            ].map((s, i) => (
              <View key={i} style={styles.territoryStat}>
                <Text style={styles.territoryValue}>{s.value}</Text>
                <Text style={styles.territoryLabel}>{s.label}</Text>
              </View>
            ))}
          </View>
        )}

        {!isRunning && (
          <TouchableOpacity
            style={[styles.startBtn, arrancando && styles.startBtnArrancando]}
            onPress={startRun}
            disabled={arrancando}
            accessibilityState={{ disabled: arrancando, busy: arrancando }}
          >
            {arrancando
              ? <ActivityIndicator size="small" color="#fff" />
              : <Ionicons name="play" size={18} color="#fff" />}
            <Text style={styles.startBtnText}>{arrancando ? 'EMPEZANDO…' : 'INICIAR CARRERA'}</Text>
          </TouchableOpacity>
        )}

        {/* Corriendo: donde estaba INICIAR van los mandos de la carrera. Parar
            es el botón grande; al lado, pausar y volver a los datos.

            Se pintan SIEMPRE que hay carrera, no solo mirando el mapa
            (24-dic-2026). Con la pantalla de carrera puesta quedan tapados y
            no cambia nada; pero si esa pantalla no llega a salir (en iPhone
            puede pasar, ver utils/modalQueSale), esto es lo único que hay
            debajo: antes no se pintaba nada y el corredor se quedaba con el
            cronómetro en marcha y SIN ningún botón, ni para parar. */}
        {isRunning && (
          <View style={styles.runMapControls}>
            <TouchableOpacity
              style={styles.runMapSideBtn}
              onPress={isPaused ? resumeRun : pauseRun}
              activeOpacity={0.85}
              accessibilityLabel={isPaused ? 'Reanudar' : 'Pausar'}
            >
              <Ionicons name={isPaused ? 'play' : 'pause'} size={22} color={colors.textPrimary} />
            </TouchableOpacity>
            <TouchableOpacity style={styles.runMapStopBtn} onPress={stopRun} activeOpacity={0.85}>
              <Ionicons name="stop" size={20} color="#fff" />
              <Text style={styles.startBtnText}>PARAR</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.runMapSideBtn}
              // Si ya «debería» estar a la vista y se ha podido pulsar esto,
              // es que no lo está: se vuelve a presentar.
              onPress={() => (showRunMap ? setShowRunMap(false) : pantallaCarrera.reintentar())}
              activeOpacity={0.85}
              accessibilityLabel="Ver los datos de la carrera"
            >
              <Ionicons name="stats-chart" size={20} color={colors.textPrimary} />
            </TouchableOpacity>
          </View>
        )}
      </View>

      {/* Aviso destacado de ubicación FOREGROUND. Igual de obligatorio que el
          de background: el rechazo de jul-2026 fue por pedir este permiso al
          montar el mapa sin divulgación previa. Reutiliza los estilos del
          modal de background. */}
      <Modal
        key={`permiso-ubicacion-${avisoPermisoUbicacion.clave}`}
        onShow={avisoPermisoUbicacion.onShow}
        visible={fgDisclosureVisible}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={handleFgDisclosureDecline}
      >
        <View style={styles.bgDisclosureBackdrop}>
          <View style={styles.bgDisclosureCard}>
            <View style={styles.bgDisclosureHeader}>
              <Image source={require('../../assets/icon.png')} style={styles.bgDisclosureLogo} />
              <Text style={styles.bgDisclosureTitle}>Tu ubicación en CORRR</Text>
            </View>

            <Text style={styles.bgDisclosureLead}>
              CORRR recoge datos de ubicación para mostrar tu posición en el
              mapa, el territorio a tu alrededor y registrar tus carreras.
            </Text>

            <View style={styles.bgDisclosureSection}>
              <Text style={styles.bgDisclosureSectionTitle}>¿Qué datos recogemos?</Text>
              <Text style={styles.bgDisclosureSectionBody}>
                Tu posición GPS mientras usas la app: para centrar el mapa,
                enseñarte las celdas conquistadas cerca de ti y, durante una
                carrera, calcular distancia, ritmo y territorio.
              </Text>
            </View>

            <View style={styles.bgDisclosureSection}>
              <Text style={styles.bgDisclosureSectionTitle}>¿A dónde van tus datos?</Text>
              <Text style={styles.bgDisclosureSectionBody}>
                A tu cuenta de CORRR en nuestro servidor (EU, GDPR). No se
                ceden a terceros y puedes borrarlos cuando quieras desde
                Perfil → Eliminar cuenta.
              </Text>
            </View>

            <Text style={styles.bgDisclosureFootnote}>
              Tras pulsar "Aceptar y continuar", Android te pedirá
              confirmación del permiso de ubicación.
            </Text>

            <TouchableOpacity
              style={styles.bgDisclosureAcceptBtn}
              onPress={handleFgDisclosureAccept}
              activeOpacity={0.85}
            >
              <Text style={styles.bgDisclosureAcceptText}>Aceptar y continuar</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.bgDisclosureDeclineBtn}
              onPress={handleFgDisclosureDecline}
              activeOpacity={0.85}
            >
              <Text style={styles.bgDisclosureDeclineText}>Ahora no</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Aviso destacado de ubicación en background. OBLIGATORIO antes de
          invocar el diálogo de permiso del sistema (política de Google Play
          para ACCESS_BACKGROUND_LOCATION). Sin esto la app no pasa revisión.
          El usuario tiene que pulsar "Aceptar y continuar" para que tras eso
          se llame a requestBackgroundPermissionsAsync y aparezca el diálogo
          nativo de Android. Si pulsa "Ahora no", se cancela el inicio de la
          carrera. */}
      <Modal
        key={`permiso-fondo-${avisoPermisoFondo.clave}`}
        onShow={avisoPermisoFondo.onShow}
        visible={bgDisclosureVisible}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={handleBgDisclosureDecline}
      >
        <View style={styles.bgDisclosureBackdrop}>
          <View style={styles.bgDisclosureCard}>
            <View style={styles.bgDisclosureHeader}>
              <Image source={require('../../assets/icon.png')} style={styles.bgDisclosureLogo} />
              <Text style={styles.bgDisclosureTitle}>Permiso de ubicación</Text>
            </View>

            <Text style={styles.bgDisclosureLead}>
              CORRR recoge datos de ubicación para registrar tu carrera y el
              territorio que conquistas, incluso cuando la app está cerrada o
              no está en uso (pantalla bloqueada u otra app en primer plano).
            </Text>

            <View style={styles.bgDisclosureSection}>
              <Text style={styles.bgDisclosureSectionTitle}>¿Qué datos recogemos?</Text>
              <Text style={styles.bgDisclosureSectionBody}>
                Únicamente la ruta GPS de tu carrera mientras esté activa
                (desde "Iniciar carrera" hasta "Parar"). Se calcula
                distancia, ritmo y las celdas de territorio que pisas.
              </Text>
            </View>

            <View style={styles.bgDisclosureSection}>
              <Text style={styles.bgDisclosureSectionTitle}>¿Por qué en segundo plano?</Text>
              <Text style={styles.bgDisclosureSectionBody}>
                Android suspende las apps cuando la pantalla se bloquea. Sin
                el permiso en segundo plano se perderían tramos de tu carrera
                cada vez que apagues la pantalla, falseando la distancia y el
                territorio que conquistas.
              </Text>
            </View>

            <View style={styles.bgDisclosureSection}>
              <Text style={styles.bgDisclosureSectionTitle}>¿A dónde van tus datos?</Text>
              <Text style={styles.bgDisclosureSectionBody}>
                A tu cuenta de CORRR en nuestro servidor (EU, GDPR). No se
                ceden a terceros y puedes borrarlos cuando quieras desde
                Perfil → Eliminar cuenta.
              </Text>
            </View>

            <Text style={styles.bgDisclosureFootnote}>
              Tras pulsar "Aceptar y continuar", Android te pedirá confirmación.
              Elige "Permitir todo el tiempo" para mejor experiencia.
            </Text>

            <TouchableOpacity
              style={styles.bgDisclosureAcceptBtn}
              onPress={handleBgDisclosureAccept}
              activeOpacity={0.85}
            >
              <Text style={styles.bgDisclosureAcceptText}>Aceptar y continuar</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.bgDisclosureDeclineBtn}
              onPress={handleBgDisclosureDecline}
              activeOpacity={0.85}
            >
              <Text style={styles.bgDisclosureDeclineText}>Ahora no</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  // Loading screen
  loadingContainer: {
    flex: 1, backgroundColor: colors.bg,
    alignItems: 'center', justifyContent: 'center', gap: 20,
  },
  loadingLogo: { width: 100, height: 100, borderRadius: 24 },
  loadingTitle: {
    fontSize: 18, fontWeight: '900', color: colors.textPrimary,
    letterSpacing: 2, marginTop: 8,
  },
  loadingSubtitle: {
    fontSize: 14, color: colors.textSecondary, marginTop: 4,
  },
  header: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingHorizontal: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.sm,
  },
  // flexShrink deja que el bloque del título ceda ancho; minWidth 0 es
  // imprescindible en flexbox para que un texto pueda encogerse por debajo de
  // su tamaño natural (sin él, numberOfLines ni llega a aplicarse).
  headerTitles: { flexShrink: 1, minWidth: 0, marginRight: spacing.sm },
  cityLabel: { fontSize: 20, fontWeight: '900', color: colors.textPrimary, letterSpacing: 1 },
  citySubtitle: { fontSize: 12, color: colors.textSecondary },
  headerStats: { flexDirection: 'row', gap: spacing.md },
  headerStat: {
    flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: colors.bgCard,
    paddingHorizontal: spacing.sm, paddingVertical: 6, borderRadius: radius.full,
    borderWidth: 1, borderColor: colors.border,
  },
  headerStatValue: { fontSize: 13, fontWeight: '700', color: colors.textPrimary },
  refreshBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: colors.bgCard,
    paddingHorizontal: spacing.md, paddingVertical: 8, borderRadius: radius.full,
    borderWidth: 1, borderColor: colors.border, minWidth: 124, justifyContent: 'center',
    flexShrink: 0,   // nunca cede ancho: el que cede es el nombre de la ciudad
  },
  refreshBtnText: { fontSize: 13, fontWeight: '700', color: colors.orange },
  mapContainer: { flex: 1, position: 'relative' },
  map: { flex: 1 },
  centerBtn: {
    position: 'absolute', bottom: spacing.md, right: spacing.md,
    width: 44, height: 44, borderRadius: 22, backgroundColor: colors.bgCard,
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: colors.border,
    shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.3, shadowRadius: 4,
    elevation: 4,
  },
  // El de buscar va justo encima del de centrar, mismo tamaño y misma columna.
  buscarBtn: { bottom: spacing.md + 44 + spacing.sm },
  mirandoBanner: {
    position: 'absolute', top: spacing.md, alignSelf: 'center',
    flexDirection: 'row', alignItems: 'center', gap: spacing.sm,
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
    backgroundColor: colors.bgCard, borderRadius: radius.full,
    borderWidth: 1, borderColor: colors.orange,
    maxWidth: '92%',
  },
  mirandoTexto: { color: colors.textPrimary, fontSize: 13, fontWeight: '800', flexShrink: 1 },
  mirandoVolver: { color: colors.orange, fontSize: 10, fontWeight: '900', letterSpacing: 0.5 },
  loopBanner: {
    position: 'absolute', top: spacing.md, left: spacing.md, right: spacing.md,
    backgroundColor: 'rgba(34,197,94,0.15)', borderRadius: radius.full,
    borderWidth: 1, borderColor: colors.success,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    paddingVertical: spacing.sm, gap: spacing.xs,
  },
  loopBannerText: { fontSize: 14, fontWeight: '700', color: colors.success },
  zoomBanner: {
    position: 'absolute', top: spacing.md, left: spacing.md, right: spacing.md,
    backgroundColor: 'rgba(255,149,0,0.12)', borderRadius: radius.full,
    borderWidth: 1, borderColor: `${colors.orange}50`,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    paddingVertical: spacing.sm, gap: spacing.xs,
  },
  zoomBannerText: { fontSize: 14, fontWeight: '700', color: colors.orange },
  gpsBanner: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: 'rgba(255,179,0,0.15)', borderColor: '#FFB300', borderWidth: 1,
    paddingHorizontal: spacing.md, paddingVertical: 8, borderRadius: radius.full,
    alignSelf: 'center', marginTop: spacing.sm,
  },
  gpsBannerText: { fontSize: 13, fontWeight: '700', color: '#FFB300', flexShrink: 1 },
  gpsBannerSobreCifras: { marginBottom: 72 },
  speedBanner: {
    position: 'absolute', top: spacing.md, left: spacing.md, right: spacing.md,
    backgroundColor: 'rgba(255,59,48,0.15)', borderRadius: radius.full,
    borderWidth: 1, borderColor: '#FF3B30',
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    paddingVertical: spacing.sm, gap: spacing.xs,
  },
  speedBannerText: { fontSize: 13, fontWeight: '700', color: '#FF3B30' },
  runningOverlay: {
    position: 'absolute', bottom: 0, left: 0, right: 0,
    flexDirection: 'row', backgroundColor: 'rgba(0,0,0,0.85)',
    paddingVertical: spacing.sm, alignItems: 'center',
  },
  runStatItem: { flex: 1, alignItems: 'center' },
  runStatValue: { fontSize: 22, fontWeight: '800', color: colors.textPrimary },
  runStatLabel: { fontSize: 11, color: colors.textSecondary, textTransform: 'uppercase' },
  runStatDivider: { width: 1, height: 32, backgroundColor: colors.border },
  runningScreen: {
    // Modal fullscreen (tapa tab bar y nav bar). Layout vertical:
    //   - top: logo + badge.
    //   - statsStack: ocupa todo el espacio sobrante con flex:1.
    //   - controles: pegados abajo con padding inferior amplio para no
    //     solaparse con la nav del teléfono (Android Xiaomi, gestos, etc.).
    // paddingBottom subido 40 → 72 porque MIUI suele tener nav bar más alta
    // (gestos / barra de captura) y antes el botón PAUSAR quedaba pegado.
    flex: 1,
    backgroundColor: colors.bg,
    alignItems: 'center',
    paddingTop: 48,
    paddingBottom: 72,
    paddingHorizontal: spacing.lg,
  },
  runningTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    // Alto fijo: el badge de pausa aparece y desaparece solo, y sin esto
    // arrastraba consigo el tiempo, la distancia y la frase.
    height: 44,
    marginBottom: spacing.md,
  },
  runningTopCentro: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  // Stack vertical de stats. flex:1 → ocupa todo el alto restante entre
  // top y controles. justifyContent:'space-around' distribuye los 3
  // bloques con aire entre ellos.
  statsStack: {
    flex: 1,
    width: '100%',
    justifyContent: 'space-around',
    alignItems: 'center',
    paddingVertical: spacing.md,
  },
  statBlockBig: { alignItems: 'center', gap: 4 },
  // La frase vive en una caja de alto acotado: nunca puede crecer por debajo
  // de los controles, pase lo que pase con el texto.
  phraseBox: {
    alignSelf: 'stretch',
    maxHeight: 190,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  // Label arriba pequeño tipo Strava ("DISTANCIA (KM)").
  statBigLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textSecondary,
    letterSpacing: 2.5,
    textTransform: 'uppercase',
  },
  // Cifras MUY grandes — el dato es lo único que importa durante la carrera.
  statBigValue: {
    fontSize: 88,
    fontWeight: '900',
    color: colors.textPrimary,
    letterSpacing: -3,
    lineHeight: 92,
  },
  // Frase motivacional (sustituye al km/h). Estilo "tipo BEBAS": condensada
  // nativa de Android + negra + mayúsculas. adjustsFontSizeToFit encoge las
  // frases largas y deja grandes las cortas, ocupando el mismo hueco.
  motivationalPhrase: {
    // Fuente condensada por plataforma (estilo BEBAS). Android tiene la
    // condensada nativa; iOS NO ('sans-serif-condensed' no existe) → usamos
    // Avenir Next Condensed Heavy, condensada del sistema iOS. (Futuro: cargar
    // Bebas Neue real con expo-font para que sea idéntica en ambas.)
    fontFamily: Platform.select({ ios: 'AvenirNextCondensed-Heavy', android: 'sans-serif-condensed' }),
    fontSize: 46,
    fontWeight: '900',
    color: colors.orange,
    letterSpacing: 1,
    textTransform: 'uppercase',
    textAlign: 'center',
    // SIN lineHeight fijo: no escala con adjustsFontSizeToFit y provocaba que
    // las frases largas se cortaran. Con el alto automático, la frase entera
    // siempre cabe encogiendo (hasta 5 líneas / scale 0.25). Frases cortas
    // siguen saliendo grandes.
    alignSelf: 'stretch',
    paddingHorizontal: 16,
  },
  // Contenedor de controles abajo. paddingHorizontal: 0 para que los pills
  // lleguen de borde a borde dentro del paddingHorizontal del runningScreen.
  runControlsInModal: {
    width: '100%',
    alignItems: 'stretch',
  },
  // Botón "MAPA" de la pantalla de carrera: discreto, arriba a la derecha.
  verMapaBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingVertical: 8, paddingHorizontal: 14,
    borderRadius: radius.full, borderWidth: 1, borderColor: colors.orange,
  },
  verMapaText: { color: colors.orange, fontSize: 12, fontWeight: '800', letterSpacing: 1 },
  // Mismo aviso de "sin señal" que en el mapa, dentro de la pantalla de
  // carrera, que es la que se ve mientras corres.
  // Hueco propio para el aviso, SIEMPRE presente aunque esté vacío: si
  // apareciera y desapareciera empujando, movería el tiempo, la distancia y
  // la frase cada vez que el GPS va y viene.
  avisoSlot: { height: 38, alignItems: 'center', justifyContent: 'center' },
  gpsBannerRun: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingVertical: 8, paddingHorizontal: 14,
    borderRadius: radius.full, backgroundColor: 'rgba(255,179,0,0.18)',
    borderWidth: 1, borderColor: '#FFB300',
  },
  // Mandos de la carrera cuando estás mirando el mapa: parar en grande, y a
  // los lados pausar y volver a los datos.
  runMapControls: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  runMapSideBtn: {
    width: 56, height: 56, borderRadius: 28,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.bgCardAlt, borderWidth: 1, borderColor: colors.border,
  },
  runMapStopBtn: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    height: 56, borderRadius: radius.full, backgroundColor: colors.danger,
  },
  // Botón pill PAUSAR ancho — estilo Strava.
  pausePillBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.orange,
    paddingVertical: 18, paddingHorizontal: spacing.xl,
    borderRadius: radius.full,
  },
  pausePillText: {
    fontSize: 17, fontWeight: '900', color: '#fff',
    letterSpacing: 2,
  },
  // Cuando está pausado, dos pills en fila: PARAR (rojo) + REANUDAR (verde).
  pausedControlsRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  stopPillBtn: {
    flex: 1,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.danger,
    paddingVertical: 18,
    borderRadius: radius.full,
  },
  stopPillText: {
    fontSize: 15, fontWeight: '900', color: '#fff', letterSpacing: 1.5,
  },
  resumePillBtn: {
    flex: 1.5,  // botón verde un poco más ancho que el rojo
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.success,
    paddingVertical: 18,
    borderRadius: radius.full,
  },
  resumePillText: {
    fontSize: 15, fontWeight: '900', color: '#fff', letterSpacing: 1.5,
  },
  pausedBadge: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    backgroundColor: `${colors.orange}20`, borderColor: colors.orange, borderWidth: 1,
    paddingHorizontal: spacing.md, paddingVertical: 6, borderRadius: radius.full,
  },
  pausedBadgeText: {
    fontSize: 12, fontWeight: '800', color: colors.orange,
    letterSpacing: 1.5,
  },
  runningLogo: { width: 40, height: 40, borderRadius: 10 },
  splitsContainer: {
    width: '100%', paddingHorizontal: spacing.lg, alignItems: 'center', gap: spacing.sm,
  },
  splitsHeader: {
    fontSize: 11, fontWeight: '700', color: colors.textSecondary,
    letterSpacing: 2, textTransform: 'uppercase',
  },
  splitsPlaceholder: {
    fontSize: 13, fontWeight: '600', color: colors.textSecondary,
    fontStyle: 'italic', marginTop: spacing.xs,
  },
  // Inbox display for received taunts/responses (sister to ZonePopup).
  tauntReceivedContainer: {
    // Negro puro (no colors.bg): el arte de los taunts tiene fondo negro y
    // cualquier diferencia de tono delataba el recuadro de la imagen.
    flex: 1, backgroundColor: '#000',
    alignItems: 'center', justifyContent: 'center',
  },
  tauntReceivedClose: {
    position: 'absolute', top: 50, right: spacing.md, zIndex: 10,
    width: 44, height: 44, borderRadius: 22,
    backgroundColor: 'rgba(255,255,255,0.15)',
    alignItems: 'center', justifyContent: 'center',
  },
  tauntReceivedFrom: {
    // Flota SOBRE la imagen a pantalla completa (antes empujaba la imagen
    // hacia abajo dentro del flujo). Sombra para que se lea sobre el arte.
    position: 'absolute', top: 58, left: 70, right: 70, zIndex: 10,
    color: colors.textPrimary, fontSize: 16, fontWeight: '700',
    textAlign: 'center',
    textShadowColor: '#000', textShadowRadius: 6,
  },
  tauntReceivedImage: {
    // Pantalla completa con medidas EXPLÍCITAS (sin position:absolute: sin
    // marco el <Image> cae a su tamaño intrínseco y sale ampliadísimo) y con
    // 'contain', porque los taunts tienen proporciones distintas entre sí y el
    // texto llega al borde. Sobre negro puro las bandas no se ven.
    position: 'absolute',
    width: Dimensions.get('window').width,
    height: Dimensions.get('window').height,
  },
  tauntReceivedRespond: {
    position: 'absolute', bottom: 50, left: spacing.md, right: spacing.md,
    backgroundColor: colors.orange, paddingVertical: 16, borderRadius: radius.full,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm,
  },
  tauntReceivedRespondText: {
    fontSize: 16, fontWeight: '800', color: '#000', letterSpacing: 1,
  },
  // Variante neutra para cerrar el hilo en la respuesta final (sin opción a
  // seguir respondiendo). Mismo botón, otro look — distingue "cerrar" de
  // "devolver" para que el usuario sepa que el hilo ya acabó.
  tauntReceivedDismiss: {
    backgroundColor: colors.bgCard,
    borderWidth: 1, borderColor: colors.border,
  },
  tauntReceivedDismissText: {
    fontSize: 16, fontWeight: '800', color: colors.textPrimary, letterSpacing: 1,
  },
  splitsRow: {
    flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'center',
    gap: spacing.md, minHeight: 120,
  },
  splitItem: { alignItems: 'center', gap: 4 },
  splitPace: { fontSize: 12, fontWeight: '700', color: colors.textPrimary },
  splitBar: { width: 28, borderRadius: 4 },
  splitKm: { fontSize: 10, color: colors.textSecondary, fontWeight: '600' },
  bottom: {
    paddingHorizontal: spacing.lg, paddingBottom: spacing.lg, paddingTop: spacing.md,
    gap: spacing.md, backgroundColor: colors.bg,
  },
  territoryRow: { flexDirection: 'row', justifyContent: 'space-around' },
  territoryStat: { alignItems: 'center' },
  territoryValue: { fontSize: 18, fontWeight: '800', color: colors.textPrimary },
  territoryLabel: { fontSize: 11, color: colors.textSecondary, textTransform: 'uppercase' },
  startBtn: {
    backgroundColor: colors.orange, paddingVertical: 18, borderRadius: radius.full,
    alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: spacing.sm,
    shadowColor: colors.orange, shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.5, shadowRadius: 16,
  },
  // Mientras arranca la carrera: mismo botón, apagado, para que se vea que el
  // toque ha entrado y no invite a pulsar otra vez.
  startBtnArrancando: { opacity: 0.7 },
  startBtnText: { color: '#fff', fontSize: 16, fontWeight: '800', letterSpacing: 1 },
  runControls: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.xl },
  runControlBtn: {
    width: 64, height: 64, borderRadius: 32, backgroundColor: colors.bgCard,
    alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: colors.border,
  },
  pauseBtn: {
    width: 96, height: 96, borderRadius: 48, backgroundColor: colors.orange,
    alignItems: 'center', justifyContent: 'center',
    shadowColor: colors.orange, shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.7, shadowRadius: 20,
    elevation: 8,
  },
  resumeBtn: {
    width: 88, height: 88, borderRadius: 44, backgroundColor: colors.success,
    alignItems: 'center', justifyContent: 'center',
    shadowColor: colors.success, shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.7, shadowRadius: 18,
    elevation: 8,
  },
  stopBtn: {
    width: 72, height: 72, borderRadius: 36, backgroundColor: '#FF3B30',
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#FF3B30', shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.5, shadowRadius: 14,
    elevation: 6,
  },
  // Resumen post-carrera
  summaryOverlay: {
    flex: 1, backgroundColor: 'rgba(0,0,0,0.85)',
    justifyContent: 'center', alignItems: 'center', padding: spacing.lg,
  },
  summaryCard: {
    backgroundColor: colors.bgCard, borderRadius: radius.lg,
    borderWidth: 1, borderColor: colors.border,
    padding: spacing.lg, width: '100%', alignItems: 'center',
  },
  summaryTitle: {
    fontSize: 18, fontWeight: '900', color: colors.orange,
    letterSpacing: 2, marginBottom: spacing.lg,
  },
  summaryStats: {
    flexDirection: 'row', alignItems: 'center', width: '100%',
    marginBottom: spacing.lg,
  },
  summaryStat: { flex: 1, alignItems: 'center' },
  summaryStatValue: { fontSize: 28, fontWeight: '900', color: colors.textPrimary },
  summaryStatLabel: { fontSize: 11, color: colors.textSecondary, textTransform: 'uppercase', marginTop: 2 },
  summaryDivider: { width: 1, height: 40, backgroundColor: colors.border },
  summaryPoints: {
    backgroundColor: colors.bg, borderRadius: radius.md,
    padding: spacing.md, width: '100%', alignItems: 'center',
    marginBottom: spacing.lg, gap: spacing.sm,
  },
  summaryPointsRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  summaryPointsValue: { fontSize: 32, fontWeight: '900', color: colors.orange },
  summaryPointsLabel: { fontSize: 14, color: colors.textSecondary, fontWeight: '600' },
  summaryXpRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  summaryXpValue: { fontSize: 18, fontWeight: '800', color: '#FFD700' },
  // Desglose de puntos (v1.10.10)
  summaryBreakdown: {
    width: '100%', marginBottom: spacing.lg, gap: 2,
  },
  // La calabaza del mapa. Es un emoji y no una imagen: no pesa, se ve igual en
  // Android y en iPhone, y no hay que mantener otro archivo.
  objeto: { width: 38, height: 38 },
  // El número del montón va DENTRO del dibujo, pisándole la esquina.
  //
  // En Android salía cortado (Iban, 8-oct, en su Xiaomi). No es que la vista
  // madre recorte: es que **react-native-maps le hace la foto al marcador con
  // el tamaño del DIBUJO**, así que todo lo que sobresalga se pierde. Probado
  // en el emulador: ni dejando hueco con relleno ni dando medidas explícitas a
  // la caja se arregla — las dos veces salía la calabaza cortada por la derecha
  // y por abajo, que es justo la parte que se sale de esos 38 píxeles.
  //
  // Metido dentro no puede pasar, mida lo que mida la foto. Y por eso también
  // es más pequeño (18 en vez de 20) y se apoya en la esquina de abajo a la
  // derecha, donde la calabaza casi no tiene dibujo.
  chincheta: { width: 38, height: 38 },
  montonChapa: {
    position: 'absolute', right: 0, bottom: 0,
    minWidth: 18, height: 18, paddingHorizontal: 4, borderRadius: 9,
    backgroundColor: colors.orange, borderWidth: 1.5, borderColor: colors.bg,
    alignItems: 'center', justifyContent: 'center',
  },
  montonTexto: { color: colors.bg, fontSize: 10, fontWeight: '900' },
  // El cartel de "has pisado algo" es naranja de celebración. Si lo pisado
  // resta, en rojo: el color tiene que decir lo mismo que el número.
  pisadoMalo: { backgroundColor: colors.danger },
  breakdownValueMalo: { color: colors.danger },
  cogido: {
    position: 'absolute', left: spacing.md, right: spacing.md, top: 96,
    backgroundColor: colors.orange, borderRadius: radius.lg,
    paddingVertical: spacing.sm, paddingHorizontal: spacing.md,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm,
  },
  cogidoTexto: { color: '#fff', fontSize: 16, fontWeight: '900', letterSpacing: 0.5 },
  cogidoRun: {
    backgroundColor: colors.orange, borderRadius: radius.lg,
    paddingVertical: spacing.sm, paddingHorizontal: spacing.md,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm,
  },

  breakdownRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: 8, paddingHorizontal: spacing.sm,
    borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  breakdownLabel: { fontSize: 14, fontWeight: '700', color: colors.textPrimary },
  breakdownHint: { fontSize: 11, color: colors.textMuted, marginTop: 1 },
  breakdownValue: { fontSize: 15, fontWeight: '800', color: colors.textSecondary },
  breakdownValueHi: { color: colors.orange },
  summaryBtn: {
    backgroundColor: colors.orange, paddingVertical: 14, paddingHorizontal: 48,
    borderRadius: radius.full,
  },
  summaryBtnText: { fontSize: 16, fontWeight: '800', color: '#000', letterSpacing: 1 },
  // Compartir: secundario (contorno) para que CERRAR siga siendo la acción
  // principal y no compitan dos botones naranjas macizos.
  summaryShareBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm,
    borderWidth: 1.5, borderColor: colors.orange, borderRadius: radius.full,
    paddingVertical: 13, paddingHorizontal: 36, marginBottom: spacing.sm,
  },
  summaryShareBtnText: { fontSize: 15, fontWeight: '800', color: colors.orange, letterSpacing: 1 },
  // Zona popup — centinela
  zoneCard: {
    backgroundColor: colors.bgCard, borderRadius: radius.lg,
    borderWidth: 1, borderColor: colors.border,
    padding: spacing.lg, width: '100%', alignItems: 'center',
  },
  zoneCardClose: {
    position: 'absolute', top: spacing.sm, right: spacing.sm,
    width: 32, height: 32, borderRadius: 16,
    alignItems: 'center', justifyContent: 'center',
  },
  zoneCardTitle: {
    fontSize: 16, fontWeight: '900', color: colors.textPrimary,
    letterSpacing: 2, marginTop: spacing.sm,
  },
  zoneCardWarCry: {
    fontSize: 13, fontStyle: 'italic', color: colors.textSecondary,
    marginTop: 4, textAlign: 'center', paddingHorizontal: spacing.lg,
  },
  zoneCardPoints: {
    fontSize: 28, fontWeight: '900', color: colors.orange, marginTop: 4,
  },
  zoneCardDate: {
    fontSize: 12, color: colors.textSecondary, marginTop: 2,
  },
  rivalAvatarBig: {
    width: 60, height: 60, borderRadius: 30,
    backgroundColor: colors.bgCardAlt, alignItems: 'center', justifyContent: 'center',
    borderWidth: 3, marginBottom: spacing.sm, overflow: 'hidden',
  },
  // La foto rellena el círculo entero. overflow hidden en el contenedor no
  // basta en Android, así que el propio Image lleva el borderRadius.
  rivalAvatarPhoto: { width: '100%', height: '100%', borderRadius: 30 },
  rivalAvatarText: { fontSize: 26, fontWeight: '900', color: colors.textPrimary },
  addFriendBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm,
    backgroundColor: colors.orange, paddingVertical: 14, borderRadius: radius.full,
    marginTop: spacing.lg, width: '100%',
  },
  addFriendBtnText: { fontSize: 15, fontWeight: '800', color: '#fff', letterSpacing: 1 },
  sentinelSection: {
    width: '100%', marginTop: spacing.lg,
    backgroundColor: colors.bg, borderRadius: radius.md, padding: spacing.md,
  },
  sentinelTitle: {
    fontSize: 14, fontWeight: '800', color: colors.textPrimary,
    textAlign: 'center', letterSpacing: 1,
  },
  sentinelDesc: {
    fontSize: 12, color: colors.textSecondary, textAlign: 'center',
    marginTop: 2, marginBottom: spacing.md,
  },
  sentinelOption: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    backgroundColor: colors.bgCard, borderRadius: radius.md,
    borderWidth: 1, borderColor: colors.border,
    paddingVertical: 12, paddingHorizontal: spacing.md, marginBottom: spacing.sm,
  },
  sentinelOptionLocked: { borderColor: `${colors.orange}40` },
  sentinelOptionLeft: {},
  sentinelOptionRight: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  sentinelHours: { fontSize: 18, fontWeight: '800', color: colors.textPrimary },
  sentinelCost: { fontSize: 15, fontWeight: '700', color: '#FFD700' },
  sentinelBuy: { fontSize: 13, fontWeight: '700', color: colors.orange },
  sentinelBalance: {
    fontSize: 12, color: colors.textSecondary, textAlign: 'center', marginTop: spacing.sm,
  },

  // ── Aviso destacado de ubicación en background (Google Play policy) ──
  bgDisclosureBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.75)',
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
  },
  bgDisclosureCard: {
    backgroundColor: colors.bg,
    borderRadius: radius.lg,
    padding: spacing.lg,
    borderWidth: 1,
    borderColor: colors.border,
  },
  bgDisclosureHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: spacing.md,
  },
  bgDisclosureLogo: {
    width: 36,
    height: 36,
    borderRadius: 8,
  },
  bgDisclosureTitle: {
    fontSize: 20,
    fontWeight: '800',
    color: colors.textPrimary,
  },
  bgDisclosureLead: {
    fontSize: 14,
    color: colors.textSecondary,
    lineHeight: 20,
    marginBottom: spacing.md,
  },
  bgDisclosureSection: {
    marginBottom: spacing.md,
  },
  bgDisclosureSectionTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.orange,
    marginBottom: 4,
  },
  bgDisclosureSectionBody: {
    fontSize: 13,
    color: colors.textSecondary,
    lineHeight: 18,
  },
  bgDisclosureFootnote: {
    fontSize: 12,
    color: colors.textMuted,
    fontStyle: 'italic',
    marginTop: spacing.xs,
    marginBottom: spacing.md,
    lineHeight: 16,
  },
  bgDisclosureAcceptBtn: {
    backgroundColor: colors.orange,
    paddingVertical: 14,
    borderRadius: radius.full,
    alignItems: 'center',
    marginBottom: 8,
  },
  bgDisclosureAcceptText: {
    fontSize: 15,
    fontWeight: '800',
    color: '#fff',
  },
  bgDisclosureDeclineBtn: {
    paddingVertical: 12,
    alignItems: 'center',
  },
  bgDisclosureDeclineText: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textSecondary,
  },
});
