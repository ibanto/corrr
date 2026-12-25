import Fastify from 'fastify';
import cors from '@fastify/cors';
import compress from '@fastify/compress';
import rateLimit from '@fastify/rate-limit';
import sharp from 'sharp';
import heicConvert from 'heic-convert';
import { Pool } from 'pg';
import * as dotenv from 'dotenv';
import { hash, verify } from 'argon2';
import { SignJWT, jwtVerify } from 'jose';
import { Resend } from 'resend';
import { randomBytes, createHmac, createHash, timingSafeEqual } from 'crypto';
import { SUPABASE_ROOT_CA } from '../db/supabase-ca.js';
import {
  Dueno, SQL_TIRAS, tirasDesdeDuenos,
  CASILLA_TIRAS, casillasDe, SQL_TIRAS_CASILLA, SQL_TIRAS_DESCUADRE, tirasDesdeCasillas, FilaCasilla,
} from '../services/tiras.js';
import { sembrar, sembrarFantasmas, recoger, Objeto, LOGO_ES_SUYO } from '../services/objetos.js';
import {
  prepararVaciles, guardarPestanaVaciles, cambiarModoPestanaVaciles, borrarPestanaVaciles, pestanasVacilesAdmin,
  pestanasVacilesPara, lineasDeVaciles, guardarParejaVacile, quitarParejaVacile,
  AJUSTE_PESTANA_HALLOWEEN, pestanasDibujadasPara, interruptorParaPanel,
  imagenVacile, direccionesDeCartel,
} from '../services/vaciles.js';
import {
  celdasEncerradas, cajaDe, cajaDeTrabajo, gruposDeCeldas, celdasParaGuardar,
  MAX_CELDAS_CERCO, MAX_CAJA_CERCO, Celda,
} from '../services/territorio.js';
import {
  CAMPANA_REACTIVACION, ASUNTO_REACTIVACION, CAMPANA_DOBLE, ASUNTO_DOBLE,
  CAMPANA_HALLOWEEN, ASUNTO_HALLOWEEN, CAMPANA_RETO, ASUNTO_RETO,
  CAMPANA_RETO_FINAL, ASUNTO_RETO_FINAL,
  htmlReactivacion, textoReactivacion, Variante,
} from '../services/emailReactivacion.js';

/**
 * Genera un token criptográficamente seguro para email verification / reset
 * de password. Sustituye al patrón `Math.random().toString(36)` que NO es
 * seguro frente a predicción (Math.random comparte estado entre llamadas y
 * un atacante con un token expuesto podría aproximar el siguiente).
 * 32 bytes = 256 bits → ~10^77 espacios, imposible de adivinar.
 */
function secureToken(): string {
  return randomBytes(32).toString('hex');
}

/** Miniatura del avatar, como data URI.
 *
 *  Las fotos de perfil se guardan enteras, tal cual salen de la cámara (solo
 *  se les baja la calidad al subirlas): medidas en producción, hasta 2,3 MB y
 *  587 KB de media. El mapa las mandaba así, una por corredor visible, en CADA
 *  refresco — megas por cada vez que alguien mueve el dedo, y creciendo con el
 *  número de usuarios. En pantalla se ven como un círculo de 40 px, así que
 *  128 px sobran y ocupan unos pocos KB.
 *
 *  Devuelve null si la imagen no se puede leer; quien llama decide qué hacer. */
const AVATAR_THUMB_PX = 128;

/** Cuántas ciudades puede llevar un reto de marca (campo «Ciudades» del panel). */
const MAX_CIUDADES_CAMPANA = 16;

async function makeAvatarThumb(dataUri: string | null | undefined): Promise<string | null> {
  if (!dataUri) return null;
  const comma = dataUri.indexOf(',');
  const base64 = comma >= 0 ? dataUri.slice(comma + 1) : dataUri;
  const original = Buffer.from(base64, 'base64');

  const shrink = (input: Buffer) =>
    sharp(input, { failOn: 'none' })
      .rotate() // respeta la orientación EXIF; si no, las fotos verticales salen tumbadas
      .resize(AVATAR_THUMB_PX, AVATAR_THUMB_PX, { fit: 'cover' })
      .jpeg({ quality: 70 })
      .toBuffer();

  try {
    const out = await shrink(original);
    return `data:image/jpeg;base64,${out.toString('base64')}`;
  } catch {
    // Las fotos del iPhone llegan en HEIC aunque la app las etiquete como JPEG
    // (medido: 2,3 MB la mayor). Eso no lo lee ni sharp ni Android, así que
    // aquí se convierte a JPEG de verdad. Tarda ~1 s, pero es una sola vez por
    // usuario: después queda guardada.
    try {
      const jpeg = await heicConvert({ buffer: original, format: 'JPEG', quality: 0.9 });
      const out = await shrink(Buffer.from(jpeg));
      return `data:image/jpeg;base64,${out.toString('base64')}`;
    } catch {
      return null;
    }
  }
}

/** "hoy a las 8:15", "ayer a las 19:40" o "el 12 de septiembre a las 8:15",
 *  en hora de España: la app solo está en español y sus usuarios están aquí. */
export function formatRunMoment(ms: number, nowMs: number = Date.now()): string {
  const tz = 'Europe/Madrid';
  const dayKey = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: tz });
  const hora = new Date(ms).toLocaleTimeString('es-ES', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  if (dayKey(ms) === dayKey(nowMs)) return `hoy a las ${hora}`;
  if (dayKey(ms) === dayKey(nowMs - 86_400_000)) return `ayer a las ${hora}`;
  const fecha = new Date(ms).toLocaleDateString('es-ES', { timeZone: tz, day: 'numeric', month: 'long' });
  return `el ${fecha} a las ${hora}`;
}

dotenv.config();

// bodyLimit por defecto en Fastify es 1MB → demasiado pequeño para subir
// avatares como data URI base64 (una foto de móvil pesa ~150-500KB y base64
// añade ~33% encima). Subimos a 10MB para que quepan fotos sin compresión
// agresiva.
//
// trustProxy es CLAVE detrás de Railway: sin esto, req.ip devuelve la IP del
// proxy de Railway (la misma para TODOS los clientes) → el rate-limit global
// de 200/min se quemaba entre varios usuarios y caían en cascada. Con
// trustProxy: true, Fastify lee X-Forwarded-For y obtiene la IP real del
// móvil del usuario. Cada usuario tiene su propia cuota.
const app = Fastify({ logger: true, bodyLimit: 10 * 1024 * 1024, trustProxy: true });

// Un POST sin cuerpo pero con cabecera JSON no puede ser un error 400.
//
// Fastify, de fábrica, responde FST_ERR_CTP_EMPTY_JSON_BODY antes de mirar
// siquiera quién llama. La app manda así `POST /app/aviso/:id/visto` (no tiene
// nada que contar: el aviso ya se ha visto y punto), y ese 400 se tragaba en
// silencio del lado del móvil. Resultado: NINGÚN aviso registraba una sola
// vista, el contador del panel se quedaba a 0 para siempre y el mismo cartel
// volvía a salir cada vez que alguien abría la app.
//
// Se arregla aquí, en el servidor, y no en la app, porque las apps ya
// instaladas no se pueden cambiar sin sacar versión en las tiendas.
app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, cuerpo: any, hecho) => {
  const texto = typeof cuerpo === 'string' ? cuerpo.trim() : '';
  if (texto === '') return hecho(null, {});
  try {
    hecho(null, JSON.parse(texto));
  } catch (e: any) {
    e.statusCode = 400;
    hecho(e, undefined);
  }
});

const STRAVA_CLIENT_ID     = process.env.STRAVA_CLIENT_ID;
const STRAVA_CLIENT_SECRET = process.env.STRAVA_CLIENT_SECRET;
const RAILWAY_URL = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
  : (process.env.RAILWAY_URL ?? 'http://localhost:3000');
// El pool se creaba sin opciones, y eso tenía un fallo capaz de tumbar el
// servidor entero. Estamos contra el *pooler* de Supabase, que cierra las
// conexiones que llevan un rato sin usarse. Cuando eso pasa, el pool de `pg`
// emite un evento 'error' sobre una conexión dormida; si nadie lo escucha,
// Node lo trata como excepción no capturada y MATA el proceso. No es un
// fallo de una petición: se cae el servicio para todos, en mitad de la noche
// y sin que nadie esté haciendo nada.
//
// El manejador de abajo es lo que lo evita: registra el problema y deja que
// el pool descarte esa conexión y abra otra, que es su comportamiento normal.
//
// Los tiempos límite acompañan: no dejamos que una petición se quede colgada
// indefinidamente esperando conexión (10s) — mejor un error claro que un
// usuario mirando una pantalla congelada.
//
// Pool CALIENTE (6-nov-2026). Con 30 s de inactividad se cerraban las
// conexiones, y como entre dos vistazos al mapa suele pasar más que eso, casi
// cada petición empezaba abriendo conexión y TLS con Supabase: medido, el
// territorio tardaba 300-1.400 ms tras 50 s en silencio frente a 55 ms con
// la conexión abierta. Ahora se guardan 10 minutos y con keepAlive, para que
// ningún cortafuegos por el camino las dé por muertas; si aun así el pooler
// cierra una, el manejador de arriba la descarta y se abre otra. Y abajo
// (latidoDB) una consulta trivial cada minuto mantiene una siempre viva.
const db = new Pool({
  ...databaseConfig(),
  max: 10,
  idleTimeoutMillis: 600_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

db.on('error', (err) => {
  console.error('[DB] Error en conexión inactiva (se descarta y se reabre):', err.message);
});

// Conexión con la base de datos CIFRADA y VERIFICADA.
//
// Hasta septiembre de 2026 iba sin cifrar: node-postgres no pide TLS si la
// cadena de conexión no lo dice, y la nuestra no lo decía. Emails, hashes de
// contraseña, ubicaciones y tokens viajaban en claro entre Railway y Supabase,
// por internet. El RGPD (art. 32) pide cifrado adecuado al riesgo, y la
// política de privacidad lo prometía.
//
// Se VERIFICA contra la CA raíz de Supabase, no solo se cifra: cifrar sin
// verificar deja pasar a quien se ponga en medio con su propio certificado.
//
// Los parámetros ssl* de la URL se quitan porque en node-postgres los de la
// cadena de conexión PISAN la opción `ssl` de aquí. Solo se reescribe la URL si
// los trae, para no tocar una contraseña con caracteres raros.
//
// Salida de emergencia: DATABASE_SSL=no-verify en Railway cifra SIN verificar
// el certificado. Solo para levantar el servicio si Supabase cambiara de CA
// (la actual caduca en 2031) mientras se actualiza db/supabase-ca.ts.
function databaseConfig(): { connectionString: string; ssl: { ca?: string; rejectUnauthorized: boolean } } {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    console.error('[FATAL] DATABASE_URL missing. Set it in Railway env vars.');
    process.exit(1);
  }
  let connectionString = raw;
  if (/[?&](sslmode|sslrootcert|sslcert|sslkey|ssl|uselibpqcompat)=/.test(raw)) {
    const url = new URL(raw);
    for (const p of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'ssl', 'uselibpqcompat']) {
      url.searchParams.delete(p);
    }
    connectionString = url.toString();
  }
  if (process.env.DATABASE_SSL === 'no-verify') {
    console.warn('[DB] DATABASE_SSL=no-verify: conexión cifrada pero SIN verificar el certificado.');
    return { connectionString, ssl: { rejectUnauthorized: false } };
  }
  return { connectionString, ssl: { ca: SUPABASE_ROOT_CA, rejectUnauthorized: true } };
}
// JWT_ACCESS_SECRET sí o sí debe existir: sin él, TextEncoder().encode(undefined)
// produciría un secret literal "undefined" → cualquiera podría forjar tokens.
// Si es corto pero existe, avisamos (warning, no fail) para no romper deploys
// con secrets ya en producción.
if (!process.env.JWT_ACCESS_SECRET) {
  console.error('[FATAL] JWT_ACCESS_SECRET missing. Set it in Railway env vars.');
  process.exit(1);
}
if (process.env.JWT_ACCESS_SECRET.length < 32) {
  console.warn('[WARN] JWT_ACCESS_SECRET is shorter than 32 chars. Consider rotating to a 32+ char random value.');
}
const SECRET = new TextEncoder().encode(process.env.JWT_ACCESS_SECRET);
// TTL del token de SESIÓN. Subido de 7d a 90d: no hay refresh tokens, así que el
// access token ES la sesión; con 7d el usuario tenía que re-loguear cada semana
// (mala UX, sobre todo en producción pública). 90d = re-login ~trimestral. La
// app (vc52+) maneja el 401 al caducar mandando a login, así que es indoloro.
// (Futuro: refresh tokens de verdad si hace falta acortar el access token.)
const SESSION_TOKEN_TTL = '90d';

/** Edad mínima para registrarse. 14 es la edad de consentimiento digital en
 *  España (LOPDGDD art. 7). El RGPD permite fijarla entre 13 y 16 y cada
 *  estado elige; si algún día se abre a otros países habrá que revisarlo,
 *  porque en varios son 16. */
const MIN_AGE_YEARS = 14;
const resend = new Resend(process.env.RESEND_API_KEY || '');

// Los plugins van con AWAIT, y esto NO es un adorno.
//
// `app.register()` sin await no carga el plugin: lo deja apuntado para cuando
// arranque el servidor. Las rutas de aquí abajo se declaran en la misma pasada,
// o sea ANTES, y el limitador de peticiones se engancha ruta por ruta cuando se
// carga — así que se quedaban todas fuera. Resultado: durante meses el servidor
// NO tuvo ningún límite. Ni los 500 por minuto generales, ni los 10 del login,
// ni los 3 de "he olvidado mi contraseña". Nada. Se podían probar contraseñas
// sin parar y mandar correos de recuperación en bucle.
//
// No daba ningún error ni se veía por ningún lado: el código declaraba los
// topes, Fastify los aceptaba, y simplemente no se aplicaban. Se descubrió
// midiéndolo contra el servidor de verdad (3-oct-2026): 540 peticiones seguidas
// a un endpoint con tope de 500 y las 540 contestadas.
//
// Con await, el plugin está cargado antes de que exista la primera ruta.
await app.register(cors, { origin: '*' });

// Las respuestas iban sin comprimir. La del mapa es la peor: miles de celdas
// con el mismo nombre de dueño repetido en cada una, que en gzip se queda en
// una fracción. No hace falta tocar la app: iOS y Android ya piden compresión
// en cada petición. Por debajo de 1 KB no compensa.
await app.register(compress, { global: true, threshold: 1024, encodings: ['gzip', 'deflate'] });

// Rate limiting global con override más estricto en endpoints sensibles
// (login / forgot-password / reset-password) para mitigar brute force y spam
// de emails. Sin esto, un atacante podía probar passwords sin límite o
// quemarnos la cuota de Resend mandando reset emails en bucle.
//
// Defaults globales: 200 req/min por IP (suficiente para uso normal —
// la app puede hacer ráfagas al arrancar). Endpoints sensibles fijan su
// propio config en el `preHandler`.
await app.register(rateLimit, {
  global: true,
  // 500/min por IP global — un cliente al arrancar la app hace ~10 requests
  // (zonas, celdas, perfil, stats, taunts, achievements, friends, etc) +
  // saveRun + recargas tras carrera. 500/min deja margen amplio sin perder
  // protección contra scripts abusivos.
  max: 500,
  timeWindow: '1 minute',
  // `statusCode` TIENE que ir aquí. Lo que devuelve esto se manda como un
  // error, y Fastify mira ese campo para saber qué código HTTP poner: sin él
  // contestaba 500 —"se ha roto el servidor"— en vez de 429 —"vas muy
  // deprisa"—. Quien pase del tope debe enterarse de que es el tope, y las
  // librerías que reintentan solo hacen caso al 429.
  errorResponseBuilder: (_req, ctx) => ({
    statusCode: 429,
    error: 'Demasiadas peticiones, prueba en unos segundos',
    retryAfter: ctx.after,
  }),
});

async function initDB() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS runs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      distance_km FLOAT NOT NULL DEFAULT 0,
      duration_secs INT NOT NULL DEFAULT 0,
      points INT NOT NULL DEFAULT 0,
      zones_count INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS distance_km FLOAT DEFAULT 0`);
  await db.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS duration_secs INT DEFAULT 0`);
  await db.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS points INT DEFAULT 0`);
  await db.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS zones_count INT DEFAULT 0`);
  await db.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()`);
  await db.query(`ALTER TABLE runs ALTER COLUMN started_at SET DEFAULT NOW()`).catch(() => {});
  // Idempotencia para imports de Strava: si el webhook reenvía el mismo evento
  // (Strava reintenta hasta 3 veces ante 5xx) o un retry manual de admin
  // dispara el import dos veces, evitamos crear runs duplicados consultando
  // este campo + UNIQUE.
  await db.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS strava_activity_id BIGINT`).catch(() => {});
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS runs_strava_activity_id_uniq ON runs(strava_activity_id) WHERE strava_activity_id IS NOT NULL`).catch(() => {});
  // Carreras importadas del Apple Watch (vía Salud). `source` dice de dónde
  // vino; `external_id` es el UUID del entreno en Salud y la clave de
  // idempotencia: la app puede reintentar la importación sin duplicar nada.
  await db.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'app'`).catch(() => {});
  await db.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS external_id TEXT`).catch(() => {});
  // Cifras técnicas de cada carrera, SIN coordenadas: lecturas, salto más
  // largo, trozos del recorrido, circuitos rellenados o descartados. Sirven
  // para entender por qué una carrera reclamó lo que reclamó (cuñas en
  // diagonal de sep-2026) sin guardar por dónde ha ido nadie, que sería otra
  // categoría de dato personal y obligaría a cambiar la política.
  await db.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS diag JSONB`).catch(() => {});
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS runs_user_external_id_uniq ON runs(user_id, external_id) WHERE external_id IS NOT NULL`).catch(() => {});

  await db.query(`ALTER TABLE user_stats ADD COLUMN IF NOT EXISTS total_points INT DEFAULT 0`);
  await db.query(`ALTER TABLE user_stats ADD COLUMN IF NOT EXISTS total_km FLOAT DEFAULT 0`);
  await db.query(`ALTER TABLE user_stats ADD COLUMN IF NOT EXISTS total_runs INT DEFAULT 0`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS zones (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_id UUID REFERENCES users(id) ON DELETE CASCADE,
      run_id UUID REFERENCES runs(id) ON DELETE SET NULL,
      polygon JSONB NOT NULL,
      area_km2 FLOAT DEFAULT 0,
      points INT DEFAULT 0,
      center_lat FLOAT,
      center_lng FLOAT,
      conquered_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS zones_owner_idx ON zones(owner_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS zones_center_idx ON zones(center_lat, center_lng)`);

  // Friendships
  await db.query(`
    CREATE TABLE IF NOT EXISTS friendships (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      sender_id UUID REFERENCES users(id) ON DELETE CASCADE,
      receiver_id UUID REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(sender_id, receiver_id)
    )
  `);

  // Challenges
  await db.query(`
    CREATE TABLE IF NOT EXISTS challenges (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'shape',
      icon TEXT DEFAULT '⭐',
      progress_default INT DEFAULT 0,
      total INT NOT NULL DEFAULT 1,
      reward INT NOT NULL DEFAULT 100,
      difficulty INT DEFAULT 1,
      category TEXT DEFAULT 'semanales',
      starts_at TIMESTAMPTZ DEFAULT NOW(),
      ends_at TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '30 days'),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`ALTER TABLE challenges ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'semanales'`);

  // Push tokens + avatar
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS push_token TEXT`);
  // Número de color de cada corredor. Se reparte por ORDEN DE ALTA, no al
  // azar: con el azar, de 21 corredores había once apiñados entre 87° y 124°
  // —todos verdes— y dos con el MISMO tono exacto (Ansgar y David).
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS color_idx INT`).catch(() => {});
  await db.query(`
    UPDATE users SET color_idx = s.n
      FROM (SELECT id, (ROW_NUMBER() OVER (ORDER BY created_at, id)) - 1 AS n FROM users) s
     WHERE users.id = s.id AND users.color_idx IS NULL`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`);
  // La foto entera (hasta 2,3 MB medidos) solo hace falta en el perfil. El
  // mapa manda la miniatura, que es lo que se ve: un círculo de 40 px.
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_thumb TEXT`);

  // Strava tokens
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS strava_athlete_id BIGINT`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS strava_access_token TEXT`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS strava_refresh_token TEXT`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS strava_token_expires_at BIGINT`);
  await db.query(`CREATE INDEX IF NOT EXISTS users_strava_idx ON users(strava_athlete_id)`).catch(() => {});
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS users_display_name_unique ON users(LOWER(display_name))`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token TEXT`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_expires TIMESTAMPTZ`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT FALSE`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS verify_token TEXT`).catch(() => {});
  // Fecha de alta para /admin/panel (la tabla users es anterior a este archivo
  // y nunca la tuvo). Postgres rellena las filas existentes con NOW() al hacer
  // el ALTER: aceptable — la BD se vació el 21-jul-2026, así que ninguna alta
  // real es anterior a la columna.
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()`).catch(() => {});

  // ── Profile fields (v1.9 — formulario "Editar perfil" del usuario) ─────────
  // Datos del corredor que rellena en su perfil. Al completarse todos los
  // campos requeridos se otorga un bonus único (controlado con profile_bonus_claimed).
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS surname TEXT`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS war_cry TEXT`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS shoe_brand TEXT`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS shoe_brand_other TEXT`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS birth_year INT`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS gender TEXT`).catch(() => {}); // 'M' | 'F' | 'O'
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS usual_distance TEXT`).catch(() => {}); // '1-3' | '3-5' | '5-10' | '10+'
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS weekly_frequency TEXT`).catch(() => {}); // '1-2' | '3-4' | '5+'
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_bonus_claimed BOOLEAN DEFAULT FALSE`).catch(() => {});
  // Cuándo declaró el usuario tener la edad mínima. Guardamos la marca de
  // tiempo, no la fecha de nacimiento: para acreditar el cumplimiento basta
  // con poder demostrar que se le preguntó y cuándo (RGPD art. 8 y principio
  // de minimización). Nulo en las cuentas anteriores a esta comprobación.
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS age_confirmed_at TIMESTAMPTZ`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS sessions_valid_from TIMESTAMPTZ`).catch(() => {});
  // Cuándo pidió el usuario no recibir más emails sobre CORRR (enlace de baja).
  // Nulo = los recibe. No afecta a los de verificación ni de contraseña.
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_baja_at TIMESTAMPTZ`).catch(() => {});
  // Qué email de campaña se ha mandado a quién. La clave primaria impide
  // mandar dos veces el mismo a la misma persona aunque se lance dos veces.
  await db.query(`
    CREATE TABLE IF NOT EXISTS email_envios (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      campana TEXT NOT NULL,
      enviado_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, campana)
    )
  `).catch(() => {});
  await db.query(`ALTER TABLE email_envios ENABLE ROW LEVEL SECURITY`).catch(() => {});
  // Avisos: el pop-up que sale al abrir la app y que se escribe desde el
  // panel, sin sacar versión nueva. La app (1.11.10+) pregunta por el suyo al
  // arrancar; las anteriores ni preguntan, así que no les afecta.
  await db.query(`
    CREATE TABLE IF NOT EXISTS avisos (
      id SERIAL PRIMARY KEY,
      titulo TEXT NOT NULL,
      texto TEXT NOT NULL,
      imagen_url TEXT,
      boton TEXT,
      enlace TEXT,
      publico TEXT NOT NULL DEFAULT 'todos',
      ciudad TEXT,
      desde TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      hasta TIMESTAMPTZ,
      activo BOOLEAN NOT NULL DEFAULT TRUE,
      creado_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  // Quién ha visto qué. La clave primaria es lo que hace que un aviso salga
  // UNA vez por persona, aunque cierre y vuelva a abrir la app.
  await db.query(`
    CREATE TABLE IF NOT EXISTS aviso_vistas (
      aviso_id INTEGER NOT NULL REFERENCES avisos(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      visto_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (aviso_id, user_id)
    )
  `).catch(() => {});
  // Cuántas notificaciones salieron al crear el aviso (0 = no se pidió). Sirve
  // para saber, cuando el contador de vistos no sube, si es que no ha llegado
  // o es que la gente no abre.
  await db.query(`ALTER TABLE avisos ADD COLUMN IF NOT EXISTS push_enviados INTEGER NOT NULL DEFAULT 0`).catch(() => {});
  // Un aviso puede ser dos cosas muy distintas, y mezclarlas era un error:
  //   · CARTEL (automatico = false): la noticia que escribe Iban en el panel.
  //     Sale a pantalla completa al abrir la app. Para Halloween, reglas
  //     nuevas, cosas que le importan a todo el mundo.
  //   · NOTA (automatico = true): "te han robado", "te han cercado". Las
  //     genera el juego solo y pasan a diario. Van a una bandeja en Perfil.
  //     Soltarlas a pantalla completa cada vez era machacón: interrumpía para
  //     contar algo que solo quiere mirarse cuando a uno le apetece.
  await db.query(`ALTER TABLE avisos ADD COLUMN IF NOT EXISTS automatico BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
  // Las que ya existen y son personales son todas automáticas: las de Iban
  // nunca han ido dirigidas a una sola persona salvo para probar.
  await db.query(`UPDATE avisos SET automatico = TRUE
                   WHERE publico = 'corredor' AND titulo IN
                   ('Te han robado','Te han cercado','Cerco cobrado','Cerco demasiado grande','Territorio devuelto')`).catch(() => {});
  // Adornos del cartel (la línea de arriba, el sello de la esquina y la nota
  // del botón). Opcionales: un aviso sin ellos se ve bien igual.
  await db.query(`ALTER TABLE avisos ADD COLUMN IF NOT EXISTS etiqueta TEXT`).catch(() => {});
  await db.query(`ALTER TABLE avisos ADD COLUMN IF NOT EXISTS sello TEXT`).catch(() => {});
  await db.query(`ALTER TABLE avisos ADD COLUMN IF NOT EXISTS nota TEXT`).catch(() => {});
  // QUIÉN te lo ha hecho, aparte y no solo metido dentro del texto. La bandeja
  // lo enseña en un círculo con su inicial; sacarlo del párrafo con una
  // expresión regular funcionaba hasta el día que alguien se llame "Ha".
  await db.query(`ALTER TABLE avisos ADD COLUMN IF NOT EXISTS quien TEXT`).catch(() => {});
  // Para probar un aviso en tu propio móvil antes de soltarlo a todo el mundo.
  await db.query(`ALTER TABLE avisos ADD COLUMN IF NOT EXISTS corredor TEXT`).catch(() => {});
  // Qué teléfono usa cada corredor. Se apunta cuando la app pide su aviso, y
  // sirve para mandar un aviso solo a iPhone o solo a Android.
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plataforma TEXT`).catch(() => {});
  // Última vez que la app habló con el servidor. Se pisa a sí misma: NO es un
  // historial de cuándo entra cada uno, solo la fecha más reciente, para poder
  // distinguir "se ha ido" de "lleva unos días sin correr". Anunciado en la
  // política de privacidad.
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ultimo_acceso_at TIMESTAMPTZ`).catch(() => {});
  // Quién ve el resumen de administración dentro de la app. Se marca desde el
  // panel, no en el código: el repositorio es público.
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS es_admin BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
  // Objetos del mapa (las calabazas de Halloween y lo que venga después).
  await db.query(`
    CREATE TABLE IF NOT EXISTS calles (
      cell_x INT NOT NULL,
      cell_y INT NOT NULL,
      PRIMARY KEY (cell_x, cell_y)
    )
  `).catch(() => {});
  await db.query(`
    CREATE TABLE IF NOT EXISTS campana_logos (
      tipo TEXT PRIMARY KEY,
      png BYTEA NOT NULL,
      subido_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  // El GIF de «cómo apuntarse a un reto»: uno solo para todos los retos (id 1).
  await db.query(`
    CREATE TABLE IF NOT EXISTS retos_gif (
      id INT PRIMARY KEY,
      gif BYTEA NOT NULL,
      subido_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  // La foto del premio de cada reto (se sube desde el panel).
  await db.query(`
    CREATE TABLE IF NOT EXISTS campana_fotos (
      tipo TEXT PRIMARY KEY,
      jpg BYTEA NOT NULL,
      subido_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  // GIF animados para el pop-up de avisos (el panel los sube como archivo).
  await db.query(`
    CREATE TABLE IF NOT EXISTS aviso_gifs (
      id SERIAL PRIMARY KEY,
      gif BYTEA NOT NULL,
      subido_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await db.query(`
    CREATE TABLE IF NOT EXISTS campanas (
      tipo TEXT PRIMARY KEY,
      datos JSONB NOT NULL,
      modo TEXT NOT NULL DEFAULT 'no',
      creada_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await db.query(`
    CREATE TABLE IF NOT EXISTS campana_apuntados (
      tipo TEXT NOT NULL REFERENCES campanas(tipo) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      apuntado_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (tipo, user_id)
    )
  `).catch(() => {});
  // Grupos de corredores (Iban, 19-nov-2026): se hacen en la pestaña Gente del
  // panel y un reto de prueba se abre a un grupo con solo escribir su nombre.
  // Un grupo existe mientras tenga a alguien dentro.
  await db.query(`
    CREATE TABLE IF NOT EXISTS grupos_corredores (
      grupo TEXT NOT NULL,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      metido_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (grupo, user_id)
    )
  `).catch(() => {});
  await db.query(`
    CREATE TABLE IF NOT EXISTS ajustes_juego (
      clave TEXT PRIMARY KEY,
      valor TEXT NOT NULL,
      cambiado_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  // La campaña única de antes (1-nov-2026) pasa a ser un reto más de la lista.
  // Se borra de ajustes_juego al pasarla: si no, reviviría en cada arranque
  // aunque se elimine desde el panel.
  await db.query(`
    INSERT INTO campanas (tipo, datos, modo)
    SELECT v.valor::jsonb->>'tipo', v.valor::jsonb,
           COALESCE((SELECT valor FROM ajustes_juego WHERE clave = 'campana_modo'), 'no')
      FROM ajustes_juego v WHERE v.clave = 'campana'
    ON CONFLICT (tipo) DO NOTHING
  `).then(() => db.query(`DELETE FROM ajustes_juego WHERE clave IN ('campana', 'campana_modo')`))
    .catch(() => {});
  await db.query(`
    CREATE TABLE IF NOT EXISTS objetos (
      id SERIAL PRIMARY KEY,
      tipo TEXT NOT NULL DEFAULT 'calabaza',
      cell_x INTEGER NOT NULL,
      cell_y INTEGER NOT NULL,
      puntos INTEGER NOT NULL DEFAULT 200,
      desde TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      hasta TIMESTAMPTZ,
      tomado_por UUID REFERENCES users(id) ON DELETE SET NULL,
      tomado_at TIMESTAMPTZ,
      creado_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  // Logos dobles (Iban, 27-nov-2026): algunos de cada siembra valen el doble.
  // Se marcan aparte para poder dibujarlos distinto desde el servidor.
  await db.query(`ALTER TABLE objetos ADD COLUMN IF NOT EXISTS doble BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
  // Los libres se buscan por posición en cada refresco del mapa y al guardar
  // cada carrera: sin este índice, eso es un repaso a la tabla entera.
  await db.query(`CREATE INDEX IF NOT EXISTS objetos_libres_idx
                    ON objetos (cell_x, cell_y) WHERE tomado_por IS NULL`).catch(() => {});
  await db.query(`CREATE INDEX IF NOT EXISTS objetos_tomados_idx
                    ON objetos (tomado_por, tomado_at)`).catch(() => {});
  await db.query(`ALTER TABLE objetos ENABLE ROW LEVEL SECURITY`).catch(() => {});
  await db.query(`ALTER TABLE avisos ENABLE ROW LEVEL SECURITY`).catch(() => {});
  await db.query(`ALTER TABLE aviso_vistas ENABLE ROW LEVEL SECURITY`).catch(() => {});
  // Motivo por el que una carrera quedó marcada como geométricamente inusual.
  // Nulo en las normales. Se guarda en vez de rechazar la carrera: ver el
  // bloque de anti-trampas en POST /runs.
  await db.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS flagged_reason TEXT`).catch(() => {});


  // Track stolen zones in user_stats
  await db.query(`ALTER TABLE user_stats ADD COLUMN IF NOT EXISTS total_steals INT DEFAULT 0`).catch(() => {});
  // bonus_xp se suma al XP calculado desde puntos (XP = floor(points/100) + bonus_xp).
  // Permite dar XP "directo" sin tener que sumar 100 pts por cada XP. Usado por
  // el bonus de completar perfil: +50 pts + 10 bonus_xp.
  await db.query(`ALTER TABLE user_stats ADD COLUMN IF NOT EXISTS bonus_xp INT DEFAULT 0`).catch(() => {});

  // ── Taunts (chat-with-emotes between rivals) ───────────────────────────────
  // Three "modes" of entry:
  //   - 'robo_notif': system-generated when someone steals from you. No taunt_id.
  //   - 'taunt':      first message from the victim back to the thief (1-10).
  //   - 'response':   any subsequent reply (also 1-10, from the response set).
  await db.query(`
    CREATE TABLE IF NOT EXISTS taunts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      from_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      to_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mode TEXT NOT NULL,
      taunt_id INT,
      run_id UUID REFERENCES runs(id) ON DELETE SET NULL,
      read_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS taunts_to_unread_idx ON taunts(to_user_id, read_at) WHERE read_at IS NULL`).catch(() => {});
  // Pestañas de vaciles que se escriben desde el panel, sin sacar versión
  // (§9-sexies). Sus mensajes llevan ids desde el 1001: por debajo están los
  // dibujados dentro de la app.
  await prepararVaciles(db).catch((e) => console.error('[vaciles] no se han podido preparar las tablas:', e?.message));

  // ── Points engine state (v1.7 economy) ─────────────────────────────────────
  // last_run_date + streak_days power the "carrera 3 días seguidos = ×1.5" bonus.
  // best_daily_km: pese al nombre, almacena la MEJOR DISTANCIA DE UNA SOLA
  // CARRERA (no la suma diaria). El multiplicador PB ×1.2 se aplica cuando la
  // carrera supera ese récord. NO renombramos la columna en producción (datos
  // vivos) para evitar una migración arriesgada; el nombre se mantiene por
  // compatibilidad pero la semántica real es "best_single_run_km".
  await db.query(`ALTER TABLE user_stats ADD COLUMN IF NOT EXISTS last_run_date DATE`).catch(() => {});
  await db.query(`ALTER TABLE user_stats ADD COLUMN IF NOT EXISTS streak_days INT DEFAULT 0`).catch(() => {});
  await db.query(`ALTER TABLE user_stats ADD COLUMN IF NOT EXISTS best_daily_km FLOAT DEFAULT 0`).catch(() => {});

  // ── Índices de rendimiento (rankings) ──────────────────────────────────────
  // /ranking/global, /city y /cities ordenan por total_points DESC. Sin índice,
  // Postgres ordena TODA la tabla en cada request. Con el índice DESC puede
  // leerlo ya ordenado y cortar en LIMIT 100. user_id ya tiene unique/PK (el
  // INSERT sin ON CONFLICT no genera duplicados), así que no hace falta tocarlo.
  await db.query(`CREATE INDEX IF NOT EXISTS user_stats_total_points_idx ON user_stats(total_points DESC)`).catch(() => {});
  // Las ciudades se comparan SIN ACENTOS y sin mayúsculas.
  //
  // El 4-oct-2026 había `València` (3 personas) y `Valencia` (1): la misma
  // ciudad partida en dos rankings que no se veían entre ellos. No es culpa de
  // nadie — el GPS devuelve "València" y quien lo escribió a mano puso
  // "Valencia". Lo mismo pasaría con Cornellà, Vallès o A Coruña.
  //
  // Se comparan normalizadas pero se GUARDA lo que escribió cada uno: quitarle
  // los acentos a los nombres catalanes o gallegos para enseñarlos sería
  // escribirlos mal.
  await db.query(`
    CREATE OR REPLACE FUNCTION corrr_ciudad(t TEXT) RETURNS TEXT
    LANGUAGE SQL IMMUTABLE AS $f$
      SELECT NULLIF(TRIM(TRANSLATE(LOWER(COALESCE(t, '')),
        'áàäâãéèëêíìïîóòöôõúùüûñç',
        'aaaaaeeeeiiiiooooouuuunc')), '')
    $f$`);  // SIN .catch a propósito: si esto falla, el ranking de ciudad, el
        // podio y los avisos por ciudad se caen a la vez. Más vale que el
        // servidor no arranque y se vea, que servir errores en silencio.
  await db.query(`CREATE INDEX IF NOT EXISTS users_ciudad_idx ON users(corrr_ciudad(city))`).catch(() => {});

  // El EJÉRCITO CORRR (§13 del CLAUDE.md). Son filas en `users` como las demás,
  // así que hay que sacarlos a mano de todo lo que cuenta PERSONAS: si no, el
  // resumen dice que tienes cinco corredores más de los que tienes, el ranking
  // nacional se llena de relleno y —lo peor— la campaña de correos escribe a
  // cinco direcciones inventadas y los rebotes ensucian la reputación de envío.
  // Marcarlos es más seguro que confiar en que no estén verificados.
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS es_bot BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
  // Cuándo se le sembró por última vez a esta persona por mirar el mapa, para
  // no repetirlo cada vez que mueve el dedo (ver `sembrarDondeMira`).
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS objetos_sembrados_at TIMESTAMPTZ`).catch(() => {});
  // Y si aquella vez se llegó a poner algo o no. Nace en FALSE a propósito:
  // las marcas que ya había se tratan como intento fallido y se reintentan
  // enseguida, que es lo correcto para quien se quedó sin nada.
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS objetos_sembrados_ok BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});

  // ── Cells (grid-based territory, v2 model) ─────────────────────────────────
  // 10m × 10m cells (v1.8.0 — was 5m before). Identified by integer (cell_x,
  // cell_y) computed from lat/lng. Coexists with the polygon `zones` table
  // during the v1 → v2 transition.
  //
  // One-time migration: drop the 5m-cell data when the cell size changed. The
  // marker table prevents the drop from re-running on every restart. Safe to
  // remove this whole block in a follow-up deploy once everyone is on 10m.
  const { rows: alreadyMigrated } = await db.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'cells_v1_8_migrated'`
  ).catch(() => ({ rows: [] }));
  if (alreadyMigrated.length === 0) {
    await db.query(`DROP TABLE IF EXISTS cells CASCADE`).catch(() => {});
    await db.query(`CREATE TABLE IF NOT EXISTS cells_v1_8_migrated (created_at TIMESTAMPTZ DEFAULT NOW())`).catch(() => {});
    await db.query(`UPDATE user_stats SET total_cells = 0`).catch(() => {});
  }
  await db.query(`
    CREATE TABLE IF NOT EXISTS cells (
      cell_x INT NOT NULL,
      cell_y INT NOT NULL,
      owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      run_id UUID REFERENCES runs(id) ON DELETE SET NULL,
      claimed_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (cell_x, cell_y)
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS cells_owner_idx ON cells(owner_id)`);
  // Range queries on (cell_x, cell_y) for viewport loads use the PK B-tree.
  await db.query(`ALTER TABLE user_stats ADD COLUMN IF NOT EXISTS total_cells INT DEFAULT 0`).catch(() => {});

  // Achievements unlocked per user
  // Tiras del mapa YA HECHAS, por casilla y dueño (services/tiras.ts). Las
  // coordenadas van relativas a la esquina de la casilla (0-127).
  await db.query(`
    CREATE TABLE IF NOT EXISTS tiras_casilla (
      casilla_x INTEGER NOT NULL,
      casilla_y INTEGER NOT NULL,
      owner_id UUID NOT NULL,
      ys INTEGER[] NOT NULL,
      x0s INTEGER[] NOT NULL,
      x1s INTEGER[] NOT NULL,
      celdas INTEGER NOT NULL,
      actualizado_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (casilla_x, casilla_y, owner_id)
    )
  `);
  await db.query(`ALTER TABLE tiras_casilla ENABLE ROW LEVEL SECURITY`).catch(() => {});

  await db.query(`
    CREATE TABLE IF NOT EXISTS user_achievements (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      achievement_key TEXT NOT NULL,
      unlocked_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(user_id, achievement_key)
    )
  `);

  // Activar Row Level Security en todas las tablas (bloquea acceso directo vía Supabase API)
  for (const table of ['users', 'user_stats', 'runs', 'zones']) {
    await db.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`).catch(() => {});
  }

  // Lista de sesiones revocadas: se carga ya y se refresca cada minuto.
  await refreshRevokedSessions();
  setInterval(refreshRevokedSessions, 60_000).unref();

  // Las tiras precalculadas del mapa: se comprueban (y se rellenan la primera
  // vez) sin bloquear el arranque, y se vuelven a comprobar cada pocos minutos.
  prepararTirasCasilla();
  setInterval(() => { comprobarTirasCasilla().catch(() => {}); }, TIRAS_COMPROBAR_CADA_MS).unref();
  setInterval(latidoDB, 60_000).unref();
}

/** Una consulta trivial cada minuto para que el pool conserve al menos una
 *  conexión abierta y comprobada (ver el comentario del Pool). */
function latidoDB() {
  db.query('SELECT 1').catch((e) => console.warn('[DB] latido fallido:', e.message));
}

/** Envía una push notification via Expo Push Service. */
async function sendPushNotification(pushToken: string, title: string, body: string) {
  try {
    await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: pushToken,
        sound: 'default',
        title,
        body,
        channelId: 'zones',
      }),
    });
  } catch (e) {
    console.error('[Push] Error:', e);
  }
}

/** La misma notificación a muchos móviles de una vez. Expo acepta hasta 100
 *  mensajes por llamada; de uno en uno sería un viaje por persona.
 *
 *  Devuelve a cuántos salió. Un fallo aquí no puede tumbar la creación del
 *  aviso: el cartel ya está guardado y saldrá igual al abrir la app. */
async function enviarPushEnLote(tokens: string[], titulo: string, cuerpo: string): Promise<number> {
  let enviadas = 0;
  for (let i = 0; i < tokens.length; i += 100) {
    const lote = tokens.slice(i, i + 100).map(to => ({
      to, sound: 'default', title: titulo, body: cuerpo, channelId: 'zones',
    }));
    try {
      const r = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(lote),
      });
      if (!r.ok) {
        console.error('[Push] lote rechazado:', r.status, await r.text().catch(() => ''));
        continue;
      }
      // Expo contesta 200 aunque los mensajes fallen uno a uno: trae un
      // recibo por móvil y el fallo está AHÍ ("DeviceNotRegistered", credencial
      // mal...). Contar el 200 como envío daba un número que no quería decir
      // nada — "se lo he pedido a Expo", no "ha llegado".
      const cuerpo: any = await r.json().catch(() => null);
      const recibos: any[] = Array.isArray(cuerpo?.data) ? cuerpo.data : [];
      for (const recibo of recibos) {
        if (recibo?.status === 'ok') enviadas++;
        else console.error('[Push] rechazado por Expo:', recibo?.details?.error ?? recibo?.message ?? recibo);
      }
      // Si Expo no manda recibos, no inventamos: no se sabe.
      if (recibos.length === 0) console.error('[Push] Expo no devolvió recibos para', lote.length, 'móviles');
    } catch (e) {
      console.error('[Push] error mandando el lote:', e);
    }
  }
  return enviadas;
}

/** Envía un email SIN bloquear la respuesta (fire-and-forget). Antes cada
 *  `await resend.emails.send(...)` añadía ~300-800ms a lo que esperaba el
 *  usuario en registro / reset / Strava. Resend ya es "best-effort" (si el
 *  email falla, el flujo no debe romperse), así que disparamos en background
 *  y logueamos el error. El usuario recibe su respuesta al instante.
 *  Nota: cuando crezca el volumen, migrar a una cola real (BullMQ) con
 *  reintentos — ver backlog de escalabilidad. */
function sendEmail(payload: { from: string; to: string; subject: string; html: string }) {
  resend.emails.send(payload).catch((emailErr) => {
    console.error('[Email] Error enviando a', payload.to, ':', emailErr);
  });
}

// ── Revocación de sesiones ───────────────────────────────────────────────────
// Un JWT vale hasta que caduca, así que cambiar la contraseña no echaba a nadie:
// si alguien te robaba el móvil o el token, cambiar la clave no servía de nada.
// Ahora, al restablecer la contraseña, se marca la hora en la que dejan de valer
// los tokens anteriores y los que se emitieron antes se rechazan.
//
// Lo guardamos en memoria en vez de consultarlo en cada petición: sería una
// consulta extra en TODAS las peticiones autenticadas para un caso rarísimo.
// Solo se listan los usuarios que alguna vez han restablecido la contraseña
// (un puñado), la lista se carga al arrancar y se refresca cada minuto — así
// otra réplica se entera igual, con un minuto de margen como mucho.
const revokedBefore = new Map<string, number>();

async function refreshRevokedSessions() {
  try {
    const { rows } = await db.query(
      `SELECT id, sessions_valid_from FROM users WHERE sessions_valid_from IS NOT NULL`
    );
    revokedBefore.clear();
    for (const r of rows) revokedBefore.set(r.id, new Date(r.sessions_valid_from).getTime());
  } catch {
    // Si la consulta falla mantenemos la lista anterior: preferimos seguir
    // aplicando revocaciones conocidas a quedarnos sin ninguna.
  }
}

const requireAuth = async (req: any, reply: any) => {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return reply.status(401).send({ error: 'No autorizado' });
  try {
    const { payload } = await jwtVerify(auth.slice(7), SECRET);
    const userId = payload.sub as string;
    const cutoff = revokedBefore.get(userId);
    // "iat" va en segundos; damos 5s de margen por el redondeo al firmar.
    if (cutoff !== undefined && payload.iat !== undefined && payload.iat * 1000 + 5000 < cutoff) {
      return reply.status(401).send({ error: 'Sesión caducada, vuelve a entrar' });
    }
    req.userId = userId;
    // Fecha del último acceso, como mucho una vez por hora y sin esperar a que
    // termine: es un apunte de mantenimiento, no puede retrasar ni romper la
    // petición de nadie.
    db.query(
      `UPDATE users SET ultimo_acceso_at = NOW()
        WHERE id = $1 AND (ultimo_acceso_at IS NULL OR ultimo_acceso_at < NOW() - INTERVAL '1 hour')`,
      [userId],
    ).catch(() => {});
  } catch {
    return reply.status(401).send({ error: 'Token inválido' });
  }
};

// ── Auth ──────────────────────────────────────────────────────────────────────

app.get('/health', async (req, reply) => {
  // dbTls dice si la conexión con la base de datos va cifrada y con el
  // certificado verificado. Es la única forma de comprobarlo desde fuera, y
  // si algún día alguien quita la configuración de TLS, se ve aquí.
  let client;
  try {
    client = await db.connect();
    await client.query('SELECT 1');
    const stream: any = (client as any).connection?.stream;
    const dbTls = { encrypted: stream?.encrypted === true, verified: stream?.authorized === true };
    // La versión desplegada, para saber SIEMPRE si lo que hay arriba es lo
    // último que subimos. Sin esto hay que adivinar cuándo termina Railway, y
    // hoy (29-sep) se ha tardado más de diez minutos en varios despliegues.
    return reply.send({
      ok: true, ts: Date.now(), dbTls,
      version: (process.env.RAILWAY_GIT_COMMIT_SHA ?? 'local').slice(0, 7),
    });
  } catch (err) {
    return reply.status(503).send({ ok: false, error: String(err) });
  } finally {
    client?.release();
  }
});

app.post('/auth/register', {
  // 5 registros/hora por IP — evita spam de signups (que mandan email).
  config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
}, async (req: any, reply) => {
  const { email, password, displayName, city, ageConfirmed } = req.body ?? {};
  // Validación de inputs (defense in depth — el frontend también valida).
  // Antes no había checks → email vacío, password '' o displayName null
  // podían crear cuentas inválidas.
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return reply.status(400).send({ error: 'Email no válido' });
  }
  if (typeof password !== 'string' || password.length < 8) {
    return reply.status(400).send({ error: 'La contraseña debe tener al menos 8 caracteres' });
  }
  if (typeof displayName !== 'string' || displayName.trim().length < 2 || displayName.length > 32) {
    return reply.status(400).send({ error: 'El nombre de usuario debe tener entre 2 y 32 caracteres' });
  }
  // Edad mínima. En España la edad de consentimiento digital son 14 años
  // (LOPDGDD art. 7, que concreta el art. 8 del RGPD): por debajo hace falta
  // consentimiento de los padres, que no tenemos forma de recabar.
  //
  // Hasta ahora la política de privacidad prometía que no se admiten menores
  // y que "si detectamos que un menor se ha registrado, eliminaremos su
  // cuenta", pero NADA lo comprobaba — prometer algo que no se cumple es peor
  // que no prometerlo, porque ante una reclamación el propio documento te
  // señala. Esto es lo que hace cierta esa promesa.
  //
  // Es una DECLARACIÓN del usuario, no una verificación: comprobarlo de verdad
  // exigiría documentación, desproporcionado para este servicio. Y se pide
  // como booleano en vez de la fecha de nacimiento a propósito — el principio
  // de minimización del RGPD dice recoger solo lo necesario, y para saber si
  // alguien supera una edad basta un sí, no su fecha exacta.
  //
  // TRANSICIÓN: la app que hay ahora mismo en las tiendas se compiló antes de
  // que existiera esta casilla, así que no manda el campo. Exigirlo a secas
  // dejó el registro roto para todo el mundo (nadie podía crear cuenta). Por
  // eso el criterio es la PRESENCIA del campo, que es lo que distingue a un
  // cliente nuevo de uno viejo:
  //
  //   · lo manda en false → app nueva y el usuario no marcó la casilla: se rechaza.
  //   · lo manda en true  → app nueva y sí la marcó: adelante, y se anota cuándo.
  //   · no lo manda       → app antigua: se le deja pasar, sin anotar nada.
  //
  // El tercer caso se cierra en cuanto la versión con la casilla esté en las
  // dos tiendas y la comprobación de versión obligue a actualizar: entonces
  // esto vuelve a ser un `ageConfirmed !== true` a secas. Mientras tanto no se
  // pierde gran cosa: es una declaración, no una verificación, y quien quiera
  // mentir sobre su edad puede hacerlo igual marcando la casilla.
  if (ageConfirmed !== undefined && ageConfirmed !== true) {
    return reply.status(403).send({
      error: `Tienes que declarar que tienes al menos ${MIN_AGE_YEARS} años para usar CORRR`,
      underage: true,
    });
  }
  try {
    const ex = await db.query('SELECT id FROM users WHERE email = $1', [email]);
    if (ex.rows.length) return reply.status(400).send({ error: 'Email ya registrado' });
    // Comprobar nombre de usuario único (case-insensitive)
    const nameCheck = await db.query('SELECT id FROM users WHERE LOWER(display_name) = LOWER($1)', [displayName]);
    if (nameCheck.rows.length) return reply.status(400).send({ error: 'Ese nombre de usuario ya está en uso' });
    const ph = await hash(password);
    const { rows } = await db.query(
      // La marca de tiempo solo se pone si el usuario declaró de verdad su
      // edad. Sellarla siempre dejaría constancia de un consentimiento que
      // nadie dio (los clientes antiguos ni siquiera preguntan), que es
      // justo lo contrario de lo que sirve para acreditar cumplimiento.
      `INSERT INTO users (email, password_hash, display_name, city, age_confirmed_at)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [email, ph, displayName, city, ageConfirmed === true ? new Date() : null]
    );
    const uid = rows[0].id;
    await db.query('INSERT INTO user_stats (user_id) VALUES ($1)', [uid]);

    // Enviar email de verificación
    const verifyToken = secureToken();
    await db.query('UPDATE users SET verify_token = $1 WHERE id = $2', [verifyToken, uid]);
    const verifyUrl = `${RAILWAY_URL}/auth/verify-email?token=${verifyToken}`;
    try {
      sendEmail({
        from: 'CORRR <hola@corrr.es>',
        to: email,
        subject: 'Verifica tu email — CORRR',
        html: `
          <div style="font-family:sans-serif;max-width:480px;margin:0 auto;background:#0A0A0A;padding:32px;border-radius:12px;">
            <div style="text-align:center;margin-bottom:16px;"><img src="https://ibanto.github.io/corrr/logo.png" alt="CORRR" style="width:140px;"></div>
            <p style="color:#fff;font-size:16px;">Hola ${displayName},</p>
            <p style="color:#ccc;font-size:14px;">Bienvenido a CORRR. Verifica tu email para activar todas las funciones:</p>
            <div style="text-align:center;margin:24px 0;">
              <a href="${verifyUrl}" style="background:#FF6600;color:#fff;padding:14px 32px;border-radius:50px;text-decoration:none;font-weight:bold;font-size:16px;">Verificar email</a>
            </div>
            <p style="color:#888;font-size:12px;">Si no has creado esta cuenta, ignora este email.</p>
          </div>
        `,
      });
    } catch (emailErr) {
      console.error('[Email] Error enviando verificación:', emailErr);
    }

    // No devolver token — el usuario debe verificar su email primero
    return reply.status(201).send({ pendingVerification: true, message: 'Revisa tu email para verificar tu cuenta' });
  } catch (err) { return reply.status(500).send({ error: String(err) }); }
});

app.post('/auth/login', {
  // 10 intentos/minuto por IP. Frena brute force sin molestar a usuario
  // honesto que se equivoque escribiendo la contraseña.
  config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
}, async (req: any, reply) => {
  const { email, password } = req.body;
  try {
    const { rows } = await db.query('SELECT id, password_hash, display_name, email, city, email_verified FROM users WHERE email = $1', [email]);
    if (!rows.length) return reply.status(401).send({ error: 'Credenciales incorrectas' });
    const valid = await verify(rows[0].password_hash, password);
    if (!valid) return reply.status(401).send({ error: 'Credenciales incorrectas' });
    const u = rows[0];
    if (!u.email_verified) {
      return reply.status(403).send({ error: 'Email no verificado', pendingVerification: true });
    }
    const token = await new SignJWT({ sub: u.id })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime(SESSION_TOKEN_TTL)
      .sign(SECRET);
    return reply.send({ accessToken: token, user: { id: u.id, username: u.display_name, email: u.email, city: u.city } });
  } catch (err) { return reply.status(500).send({ error: String(err) }); }
});

app.post('/auth/google', async (req: any, reply) => {
  const { idToken } = req.body;
  if (!idToken) return reply.status(400).send({ error: 'idToken requerido' });
  try {
    // Verificar el token de Google
    const googleRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${idToken}`);
    if (!googleRes.ok) return reply.status(401).send({ error: 'Token de Google inválido' });
    const gUser: any = await googleRes.json();

    const googleId = gUser.sub;
    const email = gUser.email;
    const name = gUser.name || email.split('@')[0];

    // Buscar usuario existente por google_id o email
    let { rows } = await db.query(
      'SELECT id FROM users WHERE google_id = $1 OR email = $2 LIMIT 1',
      [googleId, email]
    );

    let userId: string;
    if (rows.length) {
      userId = rows[0].id;
      // Actualizar google_id si no lo tenía
      await db.query('UPDATE users SET google_id = $1 WHERE id = $2 AND google_id IS NULL', [googleId, userId]);
    } else {
      // Crear usuario nuevo (sin password)
      const res = await db.query(
        'INSERT INTO users (email, display_name, google_id) VALUES ($1,$2,$3) RETURNING id',
        [email, name, googleId]
      );
      userId = res.rows[0].id;
      await db.query('INSERT INTO user_stats (user_id) VALUES ($1)', [userId]);
    }

    // Obtener datos completos del usuario
    const userRow = await db.query('SELECT id, email, display_name, city FROM users WHERE id = $1', [userId]);
    const u = userRow.rows[0];

    const token = await new SignJWT({ sub: userId })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime(SESSION_TOKEN_TTL)
      .sign(SECRET);

    return reply.send({
      accessToken: token,
      user: { id: u.id, username: u.display_name, email: u.email, city: u.city },
    });
  } catch (err) { return reply.status(500).send({ error: String(err) }); }
});

// ── Recuperar contraseña ─────────────────────────────────────────────────────

app.post('/auth/forgot-password', {
  // 3/hora por IP — evita spam de emails de reset (quema cuota de Resend).
  config: { rateLimit: { max: 3, timeWindow: '1 hour' } },
}, async (req: any, reply) => {
  const { email } = req.body;
  if (!email) return reply.status(400).send({ error: 'Email requerido' });
  try {
    const { rows } = await db.query('SELECT id, display_name FROM users WHERE email = $1', [email]);
    if (!rows.length) {
      // No revelar si el email existe o no
      return reply.send({ ok: true });
    }
    const userId = rows[0].id;
    const name = rows[0].display_name || 'Corredor';
    // Generar token aleatorio
    const resetToken = secureToken();
    const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hora
    await db.query('UPDATE users SET reset_token = $1, reset_token_expires = $2 WHERE id = $3', [resetToken, expires, userId]);

    // Enviar email
    const resetUrl = `${RAILWAY_URL}/auth/reset-password?token=${resetToken}`;
    try {
      sendEmail({
        from: 'CORRR <hola@corrr.es>',
        to: email,
        subject: 'Restablecer tu contraseña — CORRR',
        html: `
          <div style="font-family:sans-serif;max-width:480px;margin:0 auto;background:#0A0A0A;padding:32px;border-radius:12px;">
            <h1 style="color:#FF6600;text-align:center;font-size:28px;letter-spacing:3px;">CORRR</h1>
            <p style="color:#fff;font-size:16px;">Hola ${name},</p>
            <p style="color:#ccc;font-size:14px;">Has solicitado restablecer tu contraseña. Haz clic en el botón para crear una nueva:</p>
            <div style="text-align:center;margin:24px 0;">
              <a href="${resetUrl}" style="background:#FF6600;color:#fff;padding:14px 32px;border-radius:50px;text-decoration:none;font-weight:bold;font-size:16px;">Restablecer contraseña</a>
            </div>
            <p style="color:#888;font-size:12px;">Este enlace expira en 1 hora. Si no has sido tú, ignora este email.</p>
          </div>
        `,
      });
    } catch (emailErr) {
      console.error('[Email] Error enviando reset:', emailErr);
    }

    return reply.send({ ok: true });
  } catch (err) { return reply.status(500).send({ error: String(err) }); }
});

// Página web para resetear contraseña (el usuario abre el enlace del email)
app.get('/auth/reset-password', async (req: any, reply) => {
  const { token } = req.query;
  reply.type('text/html').send(`
    <!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>CORRR — Nueva contraseña</title>
    <style>body{font-family:sans-serif;background:#0A0A0A;color:#fff;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;}
    .box{max-width:400px;width:90%;padding:32px;text-align:center;}
    h1{color:#FF6600;letter-spacing:3px;}input{width:100%;padding:14px;border-radius:8px;border:1px solid #333;background:#1a1a1a;color:#fff;font-size:16px;margin:8px 0;box-sizing:border-box;}
    button{width:100%;padding:16px;border-radius:50px;border:none;background:#FF6600;color:#fff;font-size:16px;font-weight:bold;cursor:pointer;margin-top:16px;}
    .msg{margin-top:16px;font-size:14px;}</style></head><body>
    <div class="box"><h1>CORRR</h1><p>Introduce tu nueva contraseña</p>
    <input type="password" id="pw" placeholder="Nueva contraseña" />
    <input type="password" id="pw2" placeholder="Repetir contraseña" />
    <button onclick="doReset()">Cambiar contraseña</button>
    <p class="msg" id="msg"></p></div>
    <script>async function doReset(){const pw=document.getElementById('pw').value;const pw2=document.getElementById('pw2').value;
    if(!pw||pw.length<6){document.getElementById('msg').textContent='Mínimo 6 caracteres';return;}
    if(pw!==pw2){document.getElementById('msg').textContent='Las contraseñas no coinciden';return;}
    const r=await fetch('/auth/reset-password',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:'${token}',password:pw})});
    const d=await r.json();document.getElementById('msg').textContent=d.ok?'✅ Contraseña cambiada. Ya puedes abrir CORRR.':d.error||'Error';}</script></body></html>
  `);
});

app.post('/auth/reset-password', {
  // 10/hora por IP — el reset token ya hace heavy lifting de seguridad,
  // pero limitamos para evitar fuerza bruta sobre el token (32 bytes hex,
  // imposible de adivinar pero defensa en profundidad nunca está de más).
  config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
}, async (req: any, reply) => {
  const { token, password } = req.body;
  if (!token || !password) return reply.status(400).send({ error: 'Datos incompletos' });
  if (password.length < 6) return reply.status(400).send({ error: 'Mínimo 6 caracteres' });
  try {
    const { rows } = await db.query('SELECT id FROM users WHERE reset_token = $1 AND reset_token_expires > NOW()', [token]);
    if (!rows.length) return reply.status(400).send({ error: 'Enlace inválido o expirado' });
    const ph = await hash(password);
    await db.query(
      `UPDATE users SET password_hash = $1, reset_token = NULL, reset_token_expires = NULL,
              sessions_valid_from = NOW()
       WHERE id = $2`,
      [ph, rows[0].id]
    );
    // Efecto inmediato en esta réplica; las demás lo cogen en el refresco.
    revokedBefore.set(rows[0].id, Date.now());
    return reply.send({ ok: true });
  } catch (err) { return reply.status(500).send({ error: String(err) }); }
});

// ── Check username disponible ───────────────────────────────────────────────

app.get('/auth/check-username', async (req: any, reply) => {
  const { username } = req.query;
  if (!username || username.length < 3) return reply.send({ available: false, reason: 'Mínimo 3 caracteres' });
  if (username.length > 20) return reply.send({ available: false, reason: 'Máximo 20 caracteres' });
  if (!/^[a-zA-Z0-9_áéíóúÁÉÍÓÚñÑ]+$/.test(username)) return reply.send({ available: false, reason: 'Solo letras, números y _' });
  try {
    const { rows } = await db.query('SELECT id FROM users WHERE LOWER(display_name) = LOWER($1)', [username]);
    return reply.send({ available: rows.length === 0 });
  } catch (err) { return reply.status(500).send({ error: String(err) }); }
});

// ── Reenviar verificación ──────────────────────────────────────────────────

app.post('/auth/resend-verification', {
  // 3/hora — el usuario que se acaba de registrar probablemente no necesita
  // reenviar más de un par de veces.
  config: { rateLimit: { max: 3, timeWindow: '1 hour' } },
}, async (req: any, reply) => {
  const { email } = req.body;
  if (!email) return reply.status(400).send({ error: 'Email requerido' });
  try {
    const { rows } = await db.query('SELECT id, display_name, email_verified FROM users WHERE email = $1', [email]);
    if (!rows.length) return reply.send({ ok: true }); // No revelar si existe
    if (rows[0].email_verified) return reply.send({ ok: true, alreadyVerified: true });
    const verifyToken = secureToken();
    await db.query('UPDATE users SET verify_token = $1 WHERE id = $2', [verifyToken, rows[0].id]);
    const verifyUrl = `${RAILWAY_URL}/auth/verify-email?token=${verifyToken}`;
    try {
      sendEmail({
        from: 'CORRR <hola@corrr.es>',
        to: email,
        subject: 'Verifica tu email — CORRR',
        html: `
          <div style="font-family:sans-serif;max-width:480px;margin:0 auto;background:#0A0A0A;padding:32px;border-radius:12px;">
            <div style="text-align:center;margin-bottom:16px;"><img src="https://ibanto.github.io/corrr/logo.png" alt="CORRR" style="width:140px;"></div>
            <p style="color:#fff;font-size:16px;">Hola ${rows[0].display_name},</p>
            <p style="color:#ccc;font-size:14px;">Verifica tu email para acceder a CORRR:</p>
            <div style="text-align:center;margin:24px 0;">
              <a href="${verifyUrl}" style="background:#FF6600;color:#fff;padding:14px 32px;border-radius:50px;text-decoration:none;font-weight:bold;font-size:16px;">Verificar email</a>
            </div>
          </div>
        `,
      });
    } catch (emailErr) {
      console.error('[Email] Error reenviando verificación:', emailErr);
    }
    return reply.send({ ok: true });
  } catch (err) { return reply.status(500).send({ error: String(err) }); }
});

// ── Verificación de email ───────────────────────────────────────────────────

app.get('/auth/verify-email', async (req: any, reply) => {
  const { token } = req.query;
  try {
    const { rows } = await db.query('SELECT id FROM users WHERE verify_token = $1', [token]);
    if (!rows.length) {
      reply.type('text/html').send('<html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;background:#0A0A0A;color:#fff;display:flex;justify-content:center;align-items:center;min-height:100vh;"><div style="text-align:center;"><img src="https://ibanto.github.io/corrr/logo.png" alt="CORRR" style="width:180px;margin-bottom:24px;"><p>Enlace inválido o ya verificado.</p></div></body></html>');
      return;
    }
    await db.query('UPDATE users SET email_verified = TRUE, verify_token = NULL WHERE id = $1', [rows[0].id]);
    reply.type('text/html').send('<html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;background:#0A0A0A;color:#fff;display:flex;justify-content:center;align-items:center;min-height:100vh;"><div style="text-align:center;"><img src="https://ibanto.github.io/corrr/logo.png" alt="CORRR" style="width:180px;margin-bottom:24px;"><p style="font-size:24px;">✅ Email verificado</p><p>Ya puedes usar CORRR con todas las funciones.</p></div></body></html>');
  } catch (err) { return reply.status(500).send({ error: String(err) }); }
});

// ── Cuenta ───────────────────────────────────────────────────────────────────

/** GET /users/me/export — todos los datos del usuario en JSON.
 *
 *  Derechos de acceso y portabilidad (RGPD art. 15 y 20). La política de
 *  privacidad ya los ofrece por email con respuesta en 30 días, que cumple;
 *  esto lo hace instantáneo y deja de requerir que alguien entre a la base de
 *  datos a mano por cada solicitud. Con pocos usuarios da igual; en cuanto
 *  crezca, no.
 *
 *  Devuelve JSON plano —"formato estructurado, de uso común y lectura
 *  mecánica", que es lo que exige el art. 20— y NO incluye password_hash ni
 *  los tokens de Strava: son credenciales, no datos personales del usuario, y
 *  exponerlos sería un problema de seguridad, no una mejora de transparencia. */
app.get('/users/me/export', {
  preHandler: requireAuth,
  config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
}, async (req: any, reply) => {
  const uid = req.userId;
  const [perfil, stats, carreras, celdas, mensajes, amigos, logros, emails] = await Promise.all([
    db.query(`SELECT id, email, display_name, city, first_name, surname, war_cry,
                     shoe_brand, shoe_brand_other, birth_year, gender, usual_distance,
                     weekly_frequency, email_verified, strava_athlete_id, created_at,
                     email_baja_at
              FROM users WHERE id = $1`, [uid]),
    db.query('SELECT * FROM user_stats WHERE user_id = $1', [uid]),
    db.query(`SELECT id, distance_km, duration_secs, points, zones_count, created_at
              FROM runs WHERE user_id = $1 ORDER BY created_at`, [uid]),
    db.query(`SELECT cell_x, cell_y, run_id, claimed_at
              FROM cells WHERE owner_id = $1 ORDER BY claimed_at`, [uid]),
    db.query(`SELECT id, mode, taunt_id, from_user_id, to_user_id, run_id, created_at, read_at
              FROM taunts WHERE from_user_id = $1 OR to_user_id = $1 ORDER BY created_at`, [uid]),
    db.query(`SELECT id, sender_id, receiver_id, status, created_at
              FROM friendships WHERE sender_id = $1 OR receiver_id = $1`, [uid]),
    db.query('SELECT * FROM user_achievements WHERE user_id = $1', [uid]).catch(() => ({ rows: [] })),
    db.query('SELECT campana, enviado_at FROM email_envios WHERE user_id = $1 ORDER BY enviado_at', [uid])
      .catch(() => ({ rows: [] })),
  ]);

  reply.header('Content-Disposition', `attachment; filename="corrr-mis-datos.json"`);
  return reply.send({
    exportadoEl: new Date().toISOString(),
    aviso: 'Copia de todos los datos que CORRR guarda sobre tu cuenta. No incluye tu contraseña (guardada cifrada y no recuperable) ni los tokens de Strava (credenciales de acceso).',
    perfil: perfil.rows[0] ?? null,
    estadisticas: stats.rows[0] ?? null,
    carreras: carreras.rows,
    celdasConquistadas: celdas.rows,
    mensajes: mensajes.rows,
    amistades: amigos.rows,
    logros: logros.rows,
    emailsSobreCorrr: emails.rows,
  });
});

app.delete('/users/me', { preHandler: requireAuth }, async (req: any, reply) => {
  const userId = req.userId;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM zones WHERE owner_id = $1', [userId]);
    await client.query('DELETE FROM runs WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM user_stats WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM users WHERE id = $1', [userId]);
    await client.query('COMMIT');
    olvidarAvatar(userId);
    return reply.send({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    return reply.status(500).send({ error: String(err) });
  } finally { client.release(); }
});

// ── Perfil ───────────────────────────────────────────────────────────────────

app.get('/users/me', { preHandler: requireAuth }, async (req: any, reply) => {
  const { rows } = await db.query(
    `SELECT id, email, display_name, city, avatar_url,
            first_name, surname, war_cry, shoe_brand, shoe_brand_other,
            birth_year, gender, usual_distance, weekly_frequency,
            profile_bonus_claimed, es_admin
       FROM users WHERE id = $1`, [req.userId]
  );
  if (!rows.length) return reply.status(404).send({ error: 'Usuario no encontrado' });
  return reply.send(rows[0]);
});

app.put('/users/me', { preHandler: requireAuth }, async (req: any, reply) => {
  const {
    displayName, city, avatarUrl,
    firstName, surname, warCry,
    shoeBrand, shoeBrandOther,
    birthYear, gender, usualDistance, weeklyFrequency,
  } = req.body;
  // El nombre se mira con la misma vara que al registrarse. Aquí no se miraba
  // NADA: entraba cualquier cosa —un nombre de 10 MB, un null, el nombre de
  // otra persona— y el nombre no es un adorno. Los avisos personales ("te han
  // robado", lo del cerco) se reparten por nombre, así que ponerse el de otro
  // era ponerse delante de su correo. Lo impedía solo el índice único de la
  // base de datos, que se crea con un `.catch` y podría no estar; y aunque
  // esté, saltaba como un 500 sin explicación en vez de un "ya está cogido".
  if (displayName !== undefined) {
    if (typeof displayName !== 'string' || displayName.trim().length < 2 || displayName.length > 32) {
      return reply.status(400).send({ error: 'El nombre debe tener entre 2 y 32 caracteres' });
    }
    const cogido = await db.query(
      'SELECT id FROM users WHERE LOWER(display_name) = LOWER($1) AND id <> $2',
      [displayName.trim(), req.userId]);
    if (cogido.rows.length) return reply.status(409).send({ error: 'Ese nombre ya está en uso' });
  }
  if (city !== undefined && city !== null && (typeof city !== 'string' || city.length > 64)) {
    return reply.status(400).send({ error: 'Ciudad no válida' });
  }

  const updates: string[] = [];
  const values: any[] = [];
  let idx = 1;

  if (displayName !== undefined) { updates.push(`display_name = $${idx++}`); values.push(displayName.trim()); }
  if (city !== undefined) { updates.push(`city = $${idx++}`); values.push(city); }
  if (avatarUrl !== undefined) {
    updates.push(`avatar_url = $${idx++}`); values.push(avatarUrl);
    // La miniatura se rehace con la foto nueva; si falla, se borra para que el
    // mapa la vuelva a intentar en vez de enseñar la del avatar anterior.
    updates.push(`avatar_thumb = $${idx++}`); values.push(await makeAvatarThumb(avatarUrl));
  }
  if (firstName !== undefined) { updates.push(`first_name = $${idx++}`); values.push(firstName); }
  if (surname !== undefined) { updates.push(`surname = $${idx++}`); values.push(surname); }
  if (warCry !== undefined) { updates.push(`war_cry = $${idx++}`); values.push(warCry); }
  if (shoeBrand !== undefined) { updates.push(`shoe_brand = $${idx++}`); values.push(shoeBrand); }
  if (shoeBrandOther !== undefined) { updates.push(`shoe_brand_other = $${idx++}`); values.push(shoeBrandOther); }
  if (birthYear !== undefined) { updates.push(`birth_year = $${idx++}`); values.push(birthYear); }
  if (gender !== undefined) { updates.push(`gender = $${idx++}`); values.push(gender); }
  if (usualDistance !== undefined) { updates.push(`usual_distance = $${idx++}`); values.push(usualDistance); }
  if (weeklyFrequency !== undefined) { updates.push(`weekly_frequency = $${idx++}`); values.push(weeklyFrequency); }

  if (updates.length === 0) return reply.status(400).send({ error: 'Nada que actualizar' });

  values.push(req.userId);
  await db.query(`UPDATE users SET ${updates.join(', ')} WHERE id = $${idx}`, values);
  // La foto del mapa va en caché (ownerAvatars): se olvida DESPUÉS de
  // guardar, para que la siguiente carga lea ya la nueva.
  if (avatarUrl !== undefined) olvidarAvatar(req.userId);

  // Bonus único de 50 pts cuando se completa todo el perfil por primera vez.
  // Requerimos los 8 campos del MVP (los 4 que pidió el usuario + 4 míos).
  let bonusAwarded = false;
  const { rows: full } = await db.query(
    `SELECT first_name, surname, war_cry, shoe_brand, birth_year, gender,
            usual_distance, weekly_frequency, profile_bonus_claimed
       FROM users WHERE id = $1`, [req.userId]
  );
  const u = full[0];
  const allFilled = u && u.first_name && u.surname && u.war_cry && u.shoe_brand
    && u.birth_year && u.gender && u.usual_distance && u.weekly_frequency;
  if (allFilled && !u.profile_bonus_claimed) {
    await db.query(`UPDATE users SET profile_bonus_claimed = TRUE WHERE id = $1`, [req.userId]);
    // Bonus al completar perfil: +50 pts + 10 XP directos (vía bonus_xp).
    // El XP final que ve el usuario = floor(total_points/100) + bonus_xp.
    await db.query(
      `UPDATE user_stats SET total_points = total_points + 50, bonus_xp = COALESCE(bonus_xp, 0) + 10 WHERE user_id = $1`,
      [req.userId]
    );
    bonusAwarded = true;
  }
  return reply.send({ ok: true, bonusAwarded });
});

// ── Push Token ───────────────────────────────────────────────────────────────

app.post('/users/push-token', { preHandler: requireAuth }, async (req: any, reply) => {
  const { pushToken } = req.body;
  if (!pushToken) return reply.status(400).send({ error: 'pushToken requerido' });
  await db.query('UPDATE users SET push_token = $1 WHERE id = $2', [pushToken, req.userId]);
  return reply.send({ ok: true });
});

// ── Ranking ───────────────────────────────────────────────────────────────────

// Cache en memoria de rankings. Son read-heavy y toleran ~30s de desfase, así
// que servimos el resultado cacheado y solo golpeamos la BD cuando expira. Vive
// en la instancia (1 sola en Railway → sin Redis). Al escalar a multi-instancia,
// migrar a Redis (ver backlog). No invalidamos al guardar carreras a propósito:
// 30s de leaderboard "viejo" es aceptable y evita acoplar /runs con el ranking.
const RANKING_TTL_MS = 30_000;
const rankingCache = new Map<string, { data: any; expires: number }>();
const RANKING_CACHE_MAX = 500;
function getRankingCache(key: string): any | null {
  const hit = rankingCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.data;
  if (hit) rankingCache.delete(key);
  return null;
}
function setRankingCache(key: string, data: any) {
  // Tope de entradas: el caché guarda una por ciudad consultada y solo se
  // limpiaba al volver a pedir esa misma ciudad, así que con muchas ciudades
  // la memoria subía y no bajaba nunca. Al llegar al tope tiramos las
  // caducadas y, si aun así no cabe, la más antigua (los Map de JS conservan
  // el orden de inserción, así que la primera clave es la más vieja).
  if (rankingCache.size >= RANKING_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of rankingCache) if (v.expires <= now) rankingCache.delete(k);
    if (rankingCache.size >= RANKING_CACHE_MAX) {
      const oldest = rankingCache.keys().next().value;
      if (oldest !== undefined) rankingCache.delete(oldest);
    }
  }
  rankingCache.set(key, { data, expires: Date.now() + RANKING_TTL_MS });
}

// Requiere auth como el resto: devuelve nombre y ciudad de usuarios reales, y
// sin autenticación cualquiera podía recopilarlos en bucle sin tener cuenta.
app.get('/ranking/global', { preHandler: requireAuth }, async (req, reply) => {
  const cached = getRankingCache('global');
  if (cached) return reply.send(cached);
  const { rows } = await db.query(`
    SELECT u.id AS user_id, u.display_name, u.city,
           COALESCE(s.total_points, 0) AS total_points,
           s.total_zones
    FROM user_stats s
    JOIN users u ON u.id = s.user_id
    -- El ejército fuera: el nacional es "quién manda en España" y cinco filas
    -- de relleno al fondo no aportan nada. En el de ciudad sí salen, porque su
    -- ciudad es EJÉRCITO CORRR y ahí no le quitan el sitio a nadie.
    WHERE NOT u.es_bot
    ORDER BY COALESCE(s.total_points, 0) DESC
    LIMIT 100
  `);
  setRankingCache('global', rows);
  return reply.send(rows);
});

app.get('/ranking/city', async (req: any, reply) => {
  const { city } = req.query;
  if (!city) return reply.status(400).send({ error: 'city requerido' });
  const cacheKey = `city:${String(city).toLowerCase()}`;
  const cached = getRankingCache(cacheKey);
  if (cached) return reply.send(cached);
  const { rows } = await db.query(`
    SELECT u.id AS user_id, u.display_name, u.city,
           COALESCE(s.total_points, 0) AS total_points,
           s.total_zones
    FROM user_stats s
    JOIN users u ON u.id = s.user_id
    WHERE corrr_ciudad(u.city) = corrr_ciudad($1)
    ORDER BY COALESCE(s.total_points, 0) DESC
    LIMIT 100
  `, [city]);
  setRankingCache(cacheKey, rows);
  return reply.send(rows);
});

// Top 1 por cada ciudad, ordenado alfabéticamente
app.get('/ranking/cities', async (req, reply) => {
  const cached = getRankingCache('cities');
  if (cached) return reply.send(cached);
  const { rows } = await db.query(`
    SELECT DISTINCT ON (corrr_ciudad(u.city))
           u.id AS user_id, u.display_name, u.city,
           COALESCE(s.total_points, 0) AS total_points,
           s.total_zones
    FROM user_stats s
    JOIN users u ON u.id = s.user_id
    WHERE u.city IS NOT NULL AND u.city != ''
    ORDER BY corrr_ciudad(u.city), COALESCE(s.total_points, 0) DESC
  `);
  setRankingCache('cities', rows);
  return reply.send(rows);
});

/** Inicio de la semana del podio: el sábado a las 00:00 de España.
 *  El pop-up sale los sábados, así que la semana va de sábado a sábado: lo que
 *  se enseña es lo conseguido desde el sábado anterior. En la semana del
 *  cambio de hora el corte se mueve una hora; da igual para un podio. */
export function podiumWeekStart(nowMs: number = Date.now()): Date {
  const tz = 'Europe/Madrid';
  const offsetMs = (at: number) => {
    const m = new Date(at)
      .toLocaleString('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
      .match(/GMT([+-])(\d{2}):(\d{2})/);
    if (!m) return 0;
    return (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10)) * 60_000;
  };
  const shift = offsetMs(nowMs);
  // Con el desfase sumado, los getUTC* dan el día y la hora de España.
  const local = new Date(nowMs + shift);
  const daysSinceSaturday = (local.getUTCDay() + 1) % 7; // sábado = 0
  const localMidnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate())
    - daysSinceSaturday * 86_400_000;
  return new Date(localMidnight - offsetMs(localMidnight - shift));
}

/** Podio para el pop-up de los sábados: los tres mejores de la semana y los
 *  tres de siempre, en España y en tu ciudad.
 *
 *  Va en una sola llamada —y no reutilizando /ranking/global— porque el
 *  pop-up sale nada más abrir la app: cuatro peticiones ahí dentro competirían
 *  con la carga del mapa justo cuando más se nota. */
app.get('/ranking/podium', { preHandler: requireAuth }, async (req: any, reply) => {
  const since = podiumWeekStart();

  const { rows: me } = await db.query(`SELECT city FROM users WHERE id = $1`, [req.userId]);
  const city: string | null = me[0]?.city?.trim() || null;

  const cacheKey = `podium:${city ? city.toLowerCase() : '-'}`;
  const cached = getRankingCache(cacheKey);
  if (cached) return reply.send(cached);

  // Semana: se suman los puntos de las carreras de los últimos días. Para una
  // carrera importada del reloj cuenta CUÁNDO SE CORRIÓ (started_at), no
  // cuándo se importó, igual que en el historial.
  const weekQuery = (filterCity: boolean) => db.query(
    `SELECT u.id AS user_id, u.display_name, u.city, u.avatar_thumb,
            SUM(r.points)::int AS points
       FROM runs r
       JOIN users u ON u.id = r.user_id
      WHERE COALESCE(r.started_at, r.created_at) >= $1
        AND NOT u.es_bot
        ${filterCity ? 'AND corrr_ciudad(u.city) = corrr_ciudad($2)' : ''}
      GROUP BY u.id, u.display_name, u.city, u.avatar_thumb
     HAVING SUM(r.points) > 0
      ORDER BY points DESC
      LIMIT 3`,
    filterCity ? [since, city] : [since],
  );

  const allTimeQuery = (filterCity: boolean) => db.query(
    `SELECT u.id AS user_id, u.display_name, u.city, u.avatar_thumb,
            COALESCE(s.total_points, 0)::int AS points
       FROM user_stats s
       JOIN users u ON u.id = s.user_id
      WHERE COALESCE(s.total_points, 0) > 0
        AND NOT u.es_bot
        ${filterCity ? 'AND corrr_ciudad(u.city) = corrr_ciudad($1)' : ''}
      ORDER BY points DESC
      LIMIT 3`,
    filterCity ? [city] : [],
  );

  const [weekSpain, allTimeSpain, weekCity, allTimeCity] = await Promise.all([
    weekQuery(false),
    allTimeQuery(false),
    city ? weekQuery(true) : Promise.resolve({ rows: [] as any[] }),
    city ? allTimeQuery(true) : Promise.resolve({ rows: [] as any[] }),
  ]);

  // Si alguien del podio aún no tiene miniatura, se hace aquí y se guarda:
  // son como mucho doce filas y así el podio sale con fotos desde el primer
  // sábado, sin esperar a que ese corredor aparezca en el mapa de alguien.
  const thumbCache = new Map<string, string | null>();
  const thumbOf = async (userId: string, thumb: string | null) => {
    if (thumb) return thumb;
    if (thumbCache.has(userId)) return thumbCache.get(userId)!;
    const { rows } = await db.query(`SELECT avatar_url FROM users WHERE id = $1`, [userId]);
    const hecha = await makeAvatarThumb(rows[0]?.avatar_url);
    if (hecha) await db.query(`UPDATE users SET avatar_thumb = $1 WHERE id = $2`, [hecha, userId]);
    thumbCache.set(userId, hecha);
    return hecha;
  };

  const clean = async (rows: any[]) => Promise.all(rows.map(async r => ({
    userId: r.user_id,
    name: r.display_name,
    city: r.city,
    points: r.points,
    avatar: await thumbOf(r.user_id, r.avatar_thumb ?? null),
  })));

  const payload = {
    weekStart: since.toISOString(),
    city,
    week: { spain: await clean(weekSpain.rows), city: await clean(weekCity.rows) },
    allTime: { spain: await clean(allTimeSpain.rows), city: await clean(allTimeCity.rows) },
  };
  setRankingCache(cacheKey, payload);
  return reply.send(payload);
});

app.get('/challenges', async (req, reply) => {
  const { rows } = await db.query('SELECT * FROM challenges WHERE ends_at > NOW() ORDER BY difficulty ASC');
  // Map to frontend Challenge interface
  const challenges = rows.map((r: any) => ({
    id: r.id,
    title: r.title,
    description: r.description,
    type: r.type,
    progress: r.progress_default ?? 0,
    total: r.total,
    reward: r.reward,
    icon: r.icon,
    category: r.category,
  }));
  return reply.send(challenges);
});

// ── Achievements (logros) ──────────────────────────────────────────────────

app.get('/achievements', { preHandler: requireAuth }, async (req: any, reply) => {
  const userId = req.userId;

  // Get user stats
  const { rows: statsRows } = await db.query(
    'SELECT total_zones, total_points, total_km, total_runs, COALESCE(total_steals,0) AS total_steals FROM user_stats WHERE user_id = $1',
    [userId]
  );
  const stats = statsRows[0] || { total_zones: 0, total_points: 0, total_km: 0, total_runs: 0, total_steals: 0 };

  // Get streak
  const { rows: runDays } = await db.query(
    `SELECT DISTINCT DATE(created_at AT TIME ZONE 'Europe/Madrid') AS d
     FROM runs WHERE user_id = $1 ORDER BY d DESC LIMIT 60`,
    [userId]
  );
  let streak = 0;
  if (runDays.length) {
    streak = 1;
    for (let i = 1; i < runDays.length; i++) {
      const prev = new Date(runDays[i - 1].d);
      const curr = new Date(runDays[i].d);
      const diff = (prev.getTime() - curr.getTime()) / (1000 * 60 * 60 * 24);
      if (Math.round(diff) === 1) streak++;
      else break;
    }
  }

  // Get unlocked achievements
  const { rows: unlocked } = await db.query(
    'SELECT achievement_key, unlocked_at FROM user_achievements WHERE user_id = $1',
    [userId]
  );
  const unlockedMap = new Map(unlocked.map((r: any) => [r.achievement_key, r.unlocked_at]));

  // Build all achievements with progress
  const allAchievements = [
    ...ACHIEVEMENTS.map(a => ({
      key: a.key,
      title: a.title,
      description: a.description,
      icon: a.icon,
      category: a.category,
      target: a.target,
      progress: Math.min(parseFloat(stats[a.stat] ?? 0), a.target),
      reward: a.reward,
      unlocked: unlockedMap.has(a.key),
      unlockedAt: unlockedMap.get(a.key) || null,
    })),
    // Streak achievements
    { key: 'streak_3',  title: 'Racha de 3',      description: 'Corre 3 días seguidos',  icon: '🔥', category: 'racha', target: 3,  progress: Math.min(streak, 3),  reward: 200,  unlocked: unlockedMap.has('streak_3'),  unlockedAt: unlockedMap.get('streak_3') || null },
    { key: 'streak_7',  title: 'Semana perfecta',  description: 'Corre 7 días seguidos',  icon: '📅', category: 'racha', target: 7,  progress: Math.min(streak, 7),  reward: 500,  unlocked: unlockedMap.has('streak_7'),  unlockedAt: unlockedMap.get('streak_7') || null },
    { key: 'streak_14', title: 'Imparable',         description: 'Corre 14 días seguidos', icon: '🌟', category: 'racha', target: 14, progress: Math.min(streak, 14), reward: 1000, unlocked: unlockedMap.has('streak_14'), unlockedAt: unlockedMap.get('streak_14') || null },
  ];

  return reply.send(allAchievements);
});

// ── Admin: Challenges CRUD ──────────────────────────────────────────────────

// ADMIN_KEY: antes había fallback `'corrr-admin-2024'` hardcodeado — cualquiera
// con acceso al repo podía llamar /admin/* si la env var no estaba puesta.
// Ahora:
//   - Si la env var está → se usa esa.
//   - Si no está → generamos un random de 64 chars EN MEMORIA al arrancar.
//     Los admin endpoints quedan inaccesibles hasta que el operador ponga
//     ADMIN_KEY en Railway, pero el server arranca normalmente (evitamos
//     romper la API de los usuarios por una env var de admin mal puesta).
let ADMIN_KEY: string;
if (process.env.ADMIN_KEY) {
  ADMIN_KEY = process.env.ADMIN_KEY;
  if (ADMIN_KEY.length < 16) {
    console.warn('[WARN] ADMIN_KEY shorter than 16 chars. Considera rotar a 16+ chars.');
  }
} else {
  ADMIN_KEY = randomBytes(32).toString('hex');
  console.warn('[WARN] ADMIN_KEY missing — generado uno aleatorio en memoria.');
  console.warn('[WARN] /admin/* endpoints inaccesibles hasta que se defina la env var.');
}

/** La clave SOLO viaja por cabecera.
 *
 *  Antes también se aceptaba por query string (`?key=…`), que era cómodo para
 *  abrir el panel desde el navegador pero dejaba la clave escrita en todas
 *  partes: los registros de Railway (el logger de Fastify guarda la ruta
 *  completa), el historial del navegador y cualquier proxy intermedio. Detrás
 *  de esa clave están los datos de todos los usuarios.
 *
 *  El panel HTML sigue siendo accesible: pide la clave una vez y la guarda en
 *  el navegador (sessionStorage), mandándola por cabecera en cada petición. */
const requireAdmin = async (req: any, reply: any) => {
  const key = req.headers['x-admin-key'];
  if (key !== ADMIN_KEY) return reply.status(403).send({ error: 'Acceso denegado' });
};

app.post('/admin/challenges', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { title, description, type, icon, total, reward, difficulty, category, starts_at, ends_at } = req.body;
  if (!title || !description || !total || !reward) {
    return reply.status(400).send({ error: 'Faltan campos obligatorios: title, description, total, reward' });
  }
  const { rows } = await db.query(
    `INSERT INTO challenges (title, description, type, icon, total, reward, difficulty, category, starts_at, ends_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      title, description,
      type || 'shape',
      icon || '⭐',
      total, reward,
      difficulty || 1,
      category || 'semanales',
      starts_at || new Date().toISOString(),
      ends_at || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    ]
  );
  return reply.status(201).send(rows[0]);
});

app.put('/admin/challenges/:id', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { id } = req.params;
  const { title, description, type, icon, total, reward, difficulty, category, starts_at, ends_at } = req.body;
  const { rows } = await db.query(
    `UPDATE challenges SET
      title = COALESCE($1, title),
      description = COALESCE($2, description),
      type = COALESCE($3, type),
      icon = COALESCE($4, icon),
      total = COALESCE($5, total),
      reward = COALESCE($6, reward),
      difficulty = COALESCE($7, difficulty),
      category = COALESCE($8, category),
      starts_at = COALESCE($9, starts_at),
      ends_at = COALESCE($10, ends_at)
     WHERE id = $11
     RETURNING *`,
    [title, description, type, icon, total, reward, difficulty, category, starts_at, ends_at, id]
  );
  if (rows.length === 0) return reply.status(404).send({ error: 'Reto no encontrado' });
  return reply.send(rows[0]);
});

app.delete('/admin/challenges/:id', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { id } = req.params;
  const { rowCount } = await db.query('DELETE FROM challenges WHERE id = $1', [id]);
  if (rowCount === 0) return reply.status(404).send({ error: 'Reto no encontrado' });
  return reply.send({ ok: true });
});

app.get('/admin/challenges', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { rows } = await db.query('SELECT * FROM challenges ORDER BY created_at DESC');
  return reply.send(rows);
});

/** GET /admin/panel — panel de administración en HTML. Se abre desde /admin,
 *  que pide la clave y la manda por cabecera (`x-admin-key`): NUNCA por la
 *  URL, que acabaría escrita en los registros de Railway y en el historial del
 *  navegador. Server-rendered a propósito: mismo origen (sin CORS), nada que desplegar
 *  aparte del backend, y desde el móvil va igual de bien. Todo texto que
 *  origina el usuario (nombre, email, ciudad) se escapa SIEMPRE — un
 *  display_name malicioso no puede inyectar HTML en el panel del admin. */
/** GET /admin — puerta de entrada al panel, sin auth.
 *
 *  Existe porque la clave ya no viaja por la URL: este cascarón la pide una
 *  vez, la guarda en sessionStorage (se borra al cerrar la pestaña) y pide el
 *  panel real mandándola por cabecera. Así nunca queda escrita en registros,
 *  historial ni proxies. No expone nada por sí mismo: sin clave válida, el
 *  /admin/panel de debajo responde 403. */
app.get('/admin', async (_req, reply) => {
  return reply.type('text/html; charset=utf-8').send(`<!doctype html><html lang="es"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CORRR — Panel</title>
<style>
  body{margin:0;background:#0A0A0A;color:#eee;font-family:-apple-system,Roboto,sans-serif}
  .gate{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
  .card{background:#161616;border:1px solid #262626;border-radius:14px;padding:28px;max-width:340px;width:100%}
  h1{color:#FF6600;font-size:20px;margin:0 0 6px}
  p{color:#888;font-size:13px;margin:0 0 18px}
  input{width:100%;background:#0A0A0A;border:1px solid #333;border-radius:8px;padding:12px;
    color:#fff;font-size:15px;box-sizing:border-box}
  button{width:100%;margin-top:12px;background:#FF6600;color:#fff;border:0;border-radius:8px;
    padding:12px;font-weight:700;font-size:15px;cursor:pointer}
  .err{color:#f44336;font-size:13px;margin-top:10px;min-height:18px}
</style></head><body>
<div id="app"><div class="gate"><form class="card" id="f">
  <h1>Panel de CORRR</h1>
  <p>Introduce la clave de administración.</p>
  <input type="password" id="k" autocomplete="current-password" autofocus>
  <button type="submit">Entrar</button>
  <div class="err" id="e"></div>
</form></div></div>
<script>
  async function load(key){
    // no-store: sin esto el navegador (Safari sobre todo) reutiliza el panel
    // guardado y te enseña el de ayer, botones incluidos.
    const r = await fetch('/admin/panel?t=' + Date.now(), {
      headers: { 'x-admin-key': key }, cache: 'no-store',
    });
    if (!r.ok) throw new Error('Clave incorrecta');
    sessionStorage.setItem('corrr_admin_key', key);
    const texto = await r.text();
    try {
      document.open(); document.write(texto); document.close();
    } catch (err) {
      // Si el panel trae código con un error, el navegador lo tira SIN decir
      // nada y todos los botones dejan de funcionar. Que se vea.
      document.body.innerHTML =
        '<div style="padding:24px;color:#f44336;font-family:monospace;white-space:pre-wrap">'
        + 'El panel no se ha podido cargar del todo:\\n\\n' + String(err && err.message || err)
        + '\\n\\nAvisa de esto: es un fallo del código del panel, no tuyo.</div>';
    }
  }
  const saved = sessionStorage.getItem('corrr_admin_key');
  if (saved) load(saved).catch(() => sessionStorage.removeItem('corrr_admin_key'));
  document.getElementById('f').addEventListener('submit', async ev => {
    ev.preventDefault();
    const e = document.getElementById('e'); e.textContent = '';
    try { await load(document.getElementById('k').value); }
    catch (err) { e.textContent = err.message; }
  });
</script></body></html>`);
});

app.get('/admin/panel', {
  // La clave se prueba AQUÍ, así que aquí es donde se adivinaría a fuerza de
  // intentos. El tope global son 500 por minuto, que para probar claves es
  // mucho; 20 sobran para quien la escribe mal un par de veces.
  config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  preHandler: requireAdmin,
}, async (req: any, reply) => {
  const esc = (s: any) =>
    String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  const fmtDate = (d: any) =>
    d ? new Date(d).toLocaleString('es-ES', { timeZone: 'Europe/Madrid', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
  const fmtDur = (secs: number) => `${Math.floor(secs / 60)}'${String(Math.round(secs % 60)).padStart(2, '0')}"`;

  const [totals, signups, lastUsers, lastRuns] = await Promise.all([
    db.query(`SELECT
      (SELECT COUNT(*)::int FROM users)                                                    AS users,
      (SELECT COUNT(*)::int FROM users WHERE email_verified)                               AS verified,
      (SELECT COUNT(*)::int FROM users WHERE created_at >= NOW() - INTERVAL '24 hours')    AS users_24h,
      (SELECT COUNT(*)::int FROM users WHERE created_at >= NOW() - INTERVAL '7 days')      AS users_7d,
      (SELECT COUNT(*)::int FROM runs)                                                     AS runs,
      (SELECT COUNT(*)::int FROM runs WHERE created_at >= NOW() - INTERVAL '24 hours')     AS runs_24h,
      (SELECT COALESCE(ROUND(SUM(distance_km)::numeric, 1), 0) FROM runs)                  AS km,
      (SELECT COUNT(*)::int FROM cells)                                                    AS cells`),
    db.query(`SELECT DATE(created_at AT TIME ZONE 'Europe/Madrid') AS d, COUNT(*)::int AS n
              FROM users WHERE created_at >= NOW() - INTERVAL '14 days'
              GROUP BY d ORDER BY d DESC`),
    db.query(`SELECT u.id, u.display_name, u.email, u.city, u.email_verified, u.created_at,
                     COALESCE(s.total_runs, 0) AS total_runs,
                     COALESCE(s.total_km, 0)   AS total_km,
                     COALESCE(s.total_cells, 0) AS total_cells
              FROM users u LEFT JOIN user_stats s ON s.user_id = u.id
              ORDER BY u.created_at DESC NULLS LAST LIMIT 3000`),
    db.query(`SELECT u.display_name, r.distance_km, r.duration_secs, r.points, r.created_at
              FROM runs r JOIN users u ON u.id = r.user_id
              ORDER BY r.created_at DESC LIMIT 20`),
  ]);
  const t = totals.rows[0];
  // Buscador de la pestaña Gente: se busca sin mayúsculas ni tildes («Vallès» = «valles»).
  const plano = (s: any) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const ciudades = [...new Set(lastUsers.rows.map((u: any) => String(u.city ?? '').trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'es'));
  const maxSignups = Math.max(1, ...signups.rows.map((r: any) => r.n));

  const kpi = (label: string, value: any, sub = '') =>
    `<div class="kpi"><div class="v">${value}</div><div class="l">${label}</div>${sub ? `<div class="s">${sub}</div>` : ''}</div>`;

  const html = `<!doctype html><html lang="es"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="300">
<meta http-equiv="cache-control" content="no-store">
<title>CORRR — Panel</title>
<style>
  :root{
    --naranja:#FF5500; --naranja-flojo:rgba(255,85,0,.12);
    --fondo:#0A0A0A; --tarjeta:#141414; --tarjeta-alt:#1B1B1B;
    --borde:#282828; --texto:#ECECEC; --apagado:#8C8C8C; --rojo:#F44336; --verde:#4CAF50;
    --radio:14px;
  }
  *{box-sizing:border-box;}
  body{margin:0;background:var(--fondo);color:var(--texto);
    font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;
    font-size:15px;line-height:1.45;}

  /* Cabecera fija: siempre sabes dónde estás y puedes refrescar. */
  .barra{position:sticky;top:0;z-index:20;background:rgba(10,10,10,.92);
    backdrop-filter:blur(8px);border-bottom:1px solid var(--borde);}
  .barra-dentro{max-width:1120px;margin:0 auto;padding:14px 20px 0;
    display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;}
  .barra h1{margin:0;font-size:19px;font-weight:800;letter-spacing:.3px;color:var(--texto);}
  .barra h1 span{color:var(--naranja);}
  .meta{color:var(--apagado);font-size:12px;}
  .meta b{color:var(--apagado);font-weight:600;}

  /* Pestañas: seis sitios, uno visible cada vez. */
  .pestanas{max-width:1120px;margin:0 auto;padding:10px 20px 0;display:flex;gap:4px;
    overflow-x:auto;scrollbar-width:none;}
  .pestanas::-webkit-scrollbar{display:none;}
  .pestana{appearance:none;background:none;border:0;border-bottom:2px solid transparent;
    color:var(--apagado);font:inherit;font-size:14px;font-weight:600;
    padding:10px 14px;cursor:pointer;white-space:nowrap;border-radius:8px 8px 0 0;}
  .pestana:hover{color:var(--texto);background:var(--tarjeta);}
  .pestana[aria-selected="true"]{color:var(--naranja);border-bottom-color:var(--naranja);}

  main{max-width:1120px;margin:0 auto;padding:22px 20px 64px;}
  section[hidden]{display:none;}

  /* Tarjetas: cada cosa en la suya, con su explicación de una línea. */
  .caja{background:var(--tarjeta);border:1px solid var(--borde);border-radius:var(--radio);
    padding:20px;margin-bottom:18px;}
  h2{font-size:13px;color:var(--naranja);margin:0 0 4px;text-transform:uppercase;letter-spacing:1.2px;}
  .nota{color:var(--apagado);font-size:13px;margin:0 0 16px;max-width:70ch;}

  /* Cifras grandes del resumen. */
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:18px;}
  .kpi{background:var(--tarjeta);border:1px solid var(--borde);border-radius:var(--radio);padding:16px;}
  .kpi .v{font-size:30px;font-weight:800;color:#fff;font-variant-numeric:tabular-nums;line-height:1.1;}
  .kpi .l{font-size:12px;color:var(--apagado);margin-top:4px;text-transform:uppercase;letter-spacing:.6px;}
  .kpi .s{font-size:12px;color:var(--naranja);margin-top:2px;}

  /* Tablas: cabecera pegada arriba y números alineados. */
  .wrap{overflow-x:auto;border:1px solid var(--borde);border-radius:10px;}
  table{width:100%;border-collapse:collapse;font-size:13px;}
  thead th{position:sticky;top:0;background:var(--tarjeta-alt);color:var(--apagado);
    text-align:left;font-weight:600;padding:10px;font-size:11px;text-transform:uppercase;
    letter-spacing:.6px;border-bottom:1px solid var(--borde);}
  td{padding:9px 10px;border-bottom:1px solid #1E1E1E;white-space:nowrap;}
  tbody tr:nth-child(even){background:#111;}
  tbody tr:hover{background:#181818;}
  tbody tr:last-child td{border-bottom:0;}
  td:not(:first-child):not(:nth-child(2)){font-variant-numeric:tabular-nums;}
  .ok{color:var(--verde);} .no{color:var(--rojo);}

  /* Barras de altas por día. */
  .day{color:var(--apagado);font-size:13px;padding:3px 0;font-variant-numeric:tabular-nums;}
  .bar{background:var(--naranja);height:10px;border-radius:5px;display:inline-block;
    vertical-align:middle;margin:0 8px;}

  /* Botones: uno principal por tarjeta, el resto discretos. */
  .btn{background:var(--naranja);color:#111;border:none;border-radius:10px;
    padding:11px 20px;font:inherit;font-weight:700;font-size:14px;cursor:pointer;}
  .btn:hover{filter:brightness(1.08);}
  .btn:disabled{opacity:.45;cursor:not-allowed;filter:none;}
  .mini{background:transparent;color:var(--texto);border:1px solid var(--borde);
    border-radius:10px;padding:8px 14px;font:inherit;font-size:13px;font-weight:600;
    cursor:pointer;margin-right:8px;}
  .mini:hover{border-color:var(--apagado);}
  /* Lo que borra, en rojo: que se vea antes de pulsarlo. */
  .aviso .mini[data-borrar]{color:var(--rojo);border-color:rgba(244,67,54,.4);}
  #c_lista summary{cursor:pointer;display:flex;align-items:center;gap:12px;}
  /* Vaciles: cada pestaña es un desplegable. Fuera se ve su nombre, su estado y el
     botón de encender o apagar; dentro, todo lo demás. */
  .vpest{background:var(--tarjeta-alt);border:1px solid var(--borde);border-radius:12px;margin-bottom:10px;}
  .vcab{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 14px;}
  summary.vcab{cursor:pointer;list-style:none;}
  summary.vcab::-webkit-details-marker{display:none;}
  summary.vcab::before{content:'▸';color:var(--apagado);width:12px;}
  details[open] > summary.vcab::before{content:'▾';}
  .vcab .vnom{flex:1 1 180px;min-width:0;}
  .vcab .c_cifras{color:var(--apagado);font-size:13px;font-weight:400;}
  .vcab .vestado{font-size:12px;font-weight:700;white-space:nowrap;}
  .vdentro,.vpest > form{padding:0 14px 14px;}
  .inter{background:transparent;color:var(--texto);border:1px solid var(--borde);border-radius:10px;
    padding:8px 14px;font:inherit;font-size:13px;font-weight:700;cursor:pointer;min-width:92px;}
  .inter.enciende{background:var(--naranja);border-color:var(--naranja);color:#111;}
  .inter.apaga{color:var(--rojo);border-color:rgba(244,67,54,.4);}
  .inter:disabled{opacity:.45;cursor:not-allowed;}
  #c_lista summary img{width:44px;height:44px;object-fit:contain;background:#333;border-radius:8px;}
  #c_lista .c_cifras{color:var(--apagado);font-size:13px;font-weight:400;}
  #c_lista .c_estado{margin-left:auto;font-size:12px;font-weight:700;color:var(--apagado);white-space:nowrap;}
  #c_lista .c_estado.todos{color:var(--naranja);}
  #c_lista form{margin-top:16px;}
  .c_borrar{margin-top:20px;padding-top:16px;border-top:1px solid var(--borde);}
  #c_eliminar{color:var(--rojo);border-color:rgba(244,67,54,.4);}

  /* Formularios. */
  .form{display:grid;gap:10px;max-width:560px;}
  .form input,.form textarea,.form select{background:#0C0C0C;border:1px solid var(--borde);
    border-radius:10px;padding:11px 12px;color:var(--texto);font:inherit;font-size:14px;width:100%;}
  .form input::placeholder,.form textarea::placeholder{color:#6A6A6A;}
  .form input:focus,.form textarea:focus,.form select:focus{outline:none;border-color:var(--naranja);
    box-shadow:0 0 0 3px var(--naranja-flojo);}
  .form textarea{min-height:84px;resize:vertical;}
  .form .btn{justify-self:start;}

  /* Gente: buscador, casillas y grupos (19-nov-2026). */
  .g_barra{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 12px;}
  .g_barra input{background:#0C0C0C;border:1px solid var(--borde);border-radius:10px;padding:9px 12px;
    color:var(--texto);font:inherit;font-size:14px;flex:1 1 200px;max-width:320px;min-width:0;}
  .g_barra input::placeholder{color:#6A6A6A;}
  .g_barra input:focus{outline:none;border-color:var(--naranja);box-shadow:0 0 0 3px var(--naranja-flojo);}
  .g_sel,#g_todos{width:18px;height:18px;accent-color:var(--naranja);cursor:pointer;vertical-align:middle;}
  #g_marcados,#g_cuantos{color:var(--apagado);font-size:13px;}
  .g_de{color:var(--naranja);}
  .g_grupo{background:var(--tarjeta-alt);border:1px solid var(--borde);border-radius:12px;
    padding:12px 14px;margin-top:10px;max-width:760px;}
  .g_grupo h3{margin:0 0 8px;font-size:15px;color:#fff;}
  .g_chip{display:inline-flex;gap:4px;align-items:center;border:1px solid var(--borde);border-radius:999px;
    padding:3px 4px 3px 10px;margin:0 6px 6px 0;font-size:13px;}
  .g_chip button{background:none;border:none;color:var(--apagado);cursor:pointer;font-size:15px;
    line-height:1;padding:2px 6px;}
  .g_chip button:hover{color:var(--rojo);}

  /* Respuesta de un botón que no navega: si no se ve, parece que no hace nada. */
  .resultado{margin-top:4px;max-width:560px;background:var(--tarjeta-alt);
    border:1px solid var(--borde);border-left-width:4px;border-radius:10px;
    padding:12px 14px;font-size:14px;line-height:1.4;}

  /* Fichas de aviso / calabazas / campañas. */
  .aviso{background:var(--tarjeta-alt);border:1px solid var(--borde);border-radius:12px;
    padding:14px;margin-top:12px;max-width:560px;}
  .aviso h3{margin:0 0 4px;font-size:15px;color:#fff;}
  .aviso p{margin:0 0 8px;color:#BEBEBE;font-size:13px;white-space:pre-wrap;}
  .aviso .meta{color:var(--apagado);font-size:12px;margin-bottom:10px;}
  .apagado{opacity:.5;}
  .casilla{display:flex;align-items:center;gap:9px;color:var(--texto);font-size:14px;
    padding:4px 2px;cursor:pointer;}
  .casilla input{width:auto;margin:0;accent-color:var(--naranja);}
  .casilla span{color:var(--apagado);font-size:13px;}
  .entregados{margin-top:18px;border-top:1px solid var(--borde);padding-top:12px;max-width:560px;}
  .entregados summary{cursor:pointer;color:var(--apagado);font-size:13px;padding:4px 0;}
  .entregados summary:hover{color:var(--texto);}

  /* Vista previa del cartel, tal cual se ve en el móvil. */
  .previo{background:#FF5500;padding:2px;max-width:364px;margin-top:14px;
    clip-path:polygon(28px 0,100% 0,100% calc(100% - 28px),calc(100% - 28px) 100%,0 100%,0 28px);}
  .previo .dentro{background:#080808;padding:20px;position:relative;overflow:hidden;
    clip-path:polygon(27px 0,100% 0,100% calc(100% - 27px),calc(100% - 27px) 100%,0 100%,0 27px);
    font-family:'Avenir Next Condensed','Roboto Condensed',Impact,sans-serif;}
  .previo .rayas{position:absolute;top:0;right:0;height:30px;width:130px;overflow:hidden;}
  .previo .rayas i{position:absolute;top:-10px;width:7px;height:56px;background:#FF5500;transform:skewX(-20deg);}
  .previo .etq{color:#fff;font-size:11px;font-weight:800;letter-spacing:1.6px;}
  .previo .t1{color:#fff;font-size:42px;line-height:40px;font-weight:900;letter-spacing:.5px;}
  .previo .sub{height:5px;background:#FF5500;margin:-4px 0 2px;}
  .previo .t2{display:inline-block;background:#FF5500;color:#080808;font-size:42px;line-height:46px;
    font-weight:900;padding:0 10px;}
  .previo .x{color:#fff;font-size:18px;line-height:22px;margin-top:14px;font-weight:700;}
  .previo .x b{color:#FF5500;font-weight:700;}
  .previo .pie{display:flex;gap:8px;margin-top:18px;align-items:stretch;}
  .previo .b{flex:1;background:#FF5500;color:#080808;padding:10px;text-align:center;
    font-weight:900;font-size:22px;letter-spacing:1px;transform:skewX(-12deg);}
  .previo .b span{display:inline-block;transform:skewX(12deg);}
  .previo .nt{border:1px solid #FF5500;color:#FF5500;font-size:12px;font-weight:700;
    padding:6px 10px;display:flex;flex-direction:column;justify-content:center;max-width:120px;}

  /* El cartel, al lado de lo que se está escribiendo. */
  .dos-columnas{display:grid;grid-template-columns:minmax(0,1fr) 380px;gap:26px;align-items:start;}
  .dos-columnas .previo{margin-top:0;position:sticky;top:104px;}
  @media (max-width:900px){ .dos-columnas{grid-template-columns:1fr;} .dos-columnas .previo{position:static;} }

  @media (max-width:640px){
    main{padding:16px 14px 48px;}
    .caja{padding:16px;}
    .barra-dentro,.pestanas{padding-left:14px;padding-right:14px;}
  }
</style></head>
<body>
<header class="barra">
  <div class="barra-dentro">
    <h1>CORRR <span>· Panel</span></h1>
    <div class="meta">
      ${new Date().toLocaleString('es-ES', { timeZone: 'Europe/Madrid' })} ·
      versión <b>${esc((process.env.RAILWAY_GIT_COMMIT_SHA ?? 'local').slice(0, 7))}</b> ·
      se refresca solo cada 5 min
    </div>
    <div style="flex:1"></div>
    <button class="mini" onclick="location.reload()">Actualizar</button>
  </div>
  <nav class="pestanas" role="tablist">
    <button class="pestana" role="tab" aria-selected="false" data-pestana="resumen">Resumen</button>
    <button class="pestana" role="tab" aria-selected="false" data-pestana="gente">Gente</button>
    <button class="pestana" role="tab" aria-selected="false" data-pestana="avisos">Avisos</button>
    <button class="pestana" role="tab" aria-selected="false" data-pestana="juego">Juego</button>
    <button class="pestana" role="tab" aria-selected="false" data-pestana="campanas">Campa&ntilde;as</button>
    <button class="pestana" role="tab" aria-selected="false" data-pestana="dobles">Dobles</button>
    <button class="pestana" role="tab" aria-selected="false" data-pestana="correos">Correos</button>
    <button class="pestana" role="tab" aria-selected="false" data-pestana="herramientas">Herramientas</button>
  </nav>
</header>

<main>
<section id="p-resumen" role="tabpanel" hidden>
<div class="kpis">
  ${kpi('Usuarios', t.users, `${t.verified} verificados`)}
  ${kpi('Altas 24h', t.users_24h, `${t.users_7d} esta semana`)}
  ${kpi('Carreras', t.runs, `${t.runs_24h} en 24h`)}
  ${kpi('Km totales', t.km)}
  ${kpi('Celdas conquistadas', t.cells)}
</div>
<div class="caja">
<h2>Altas por día (14 días)</h2>
${signups.rows.length === 0 ? '<div class="day">Sin altas todavía</div>' : signups.rows.map((r: any) =>
  `<div class="day">${esc(new Date(r.d).toLocaleDateString('es-ES', { day: '2-digit', month: 'short' }))} <span class="bar" style="width:${Math.round((r.n / maxSignups) * 200)}px"></span>${r.n}</div>`).join('')}
</div>
<div class="caja">
<h2>Últimas carreras (20)</h2>
<div class="wrap"><table>
<tr><th>Corredor</th><th>Km</th><th>Tiempo</th><th>Puntos</th><th>Cuándo</th></tr>
${lastRuns.rows.length === 0 ? '<tr><td colspan="5" style="color:#666">Sin carreras todavía</td></tr>' : lastRuns.rows.map((r: any) =>
  `<tr><td><b>${esc(r.display_name)}</b></td><td>${Number(r.distance_km).toFixed(2)}</td>
   <td>${fmtDur(r.duration_secs)}</td><td>${r.points}</td><td>${fmtDate(r.created_at)}</td></tr>`).join('')}
</table></div>
</div>
</section>

<section id="p-gente" role="tabpanel" hidden>
<div class="caja">
<h2>Corredores (${lastUsers.rows.length})</h2>
<div class="g_barra">
  <input id="g_buscar_nombre" placeholder="Buscar por nombre o correo" autocomplete="off">
  <input id="g_buscar_ciudad" placeholder="Ciudad" list="g_ciudades" autocomplete="off">
  <datalist id="g_ciudades">${ciudades.map(c => `<option value="${esc(c)}">`).join('')}</datalist>
  <span id="g_cuantos"></span>
</div>
<div class="g_barra">
  <span id="g_marcados"></span>
  <select id="g_sel_grupo"></select>
  <input id="g_nombre" placeholder="Nombre del grupo nuevo" autocomplete="off" style="display:none">
  <button class="btn" id="g_meter">Meter en el grupo</button>
</div>
<div id="g_msg" class="resultado" style="display:none;margin-bottom:12px"></div>
<div class="wrap"><table>
<tr><th><input type="checkbox" id="g_todos" title="Marcar todos los que se ven"></th><th>Nombre</th><th>Email</th><th>Ciudad</th><th>Grupos</th><th>Verif.</th><th>Alta</th><th>Carreras</th><th>Km</th><th>Celdas</th></tr>
${lastUsers.rows.map((u: any) =>
  `<tr class="g_fila" data-id="${esc(u.id)}" data-busca="${esc(plano(`${u.display_name ?? ''} ${u.email ?? ''}`))}" data-ciudad="${esc(plano(u.city))}">
   <td><input type="checkbox" class="g_sel" aria-label="Marcar a ${esc(u.display_name)}"></td>
   <td><b>${esc(u.display_name)}</b></td><td>${esc(u.email)}</td><td>${esc(u.city)}</td><td class="g_de"></td>
   <td class="${u.email_verified ? 'ok' : 'no'}">${u.email_verified ? '✓' : '✗'}</td>
   <td>${fmtDate(u.created_at)}</td><td>${u.total_runs}</td><td>${Number(u.total_km).toFixed(1)}</td><td>${u.total_cells}</td></tr>`).join('')}
</table></div>
</div>
<div class="caja">
<h2>Grupos</h2>
<p class="nota">Para que un grupo pruebe un reto, escribe el nombre del grupo en «Quién la prueba» (pestaña Campañas).
Quien metas después en el grupo ve el reto sin tocar nada más, aunque ya esté empezado.</p>
<div id="g_grupos"></div>
</div>
</section>

<section id="p-avisos" role="tabpanel" hidden>
<div class="caja">
<h2>Aviso en la app</h2>
<p class="nota">El pop-up que sale al abrir la app. Se publica desde aquí, sin sacar versión nueva.
Sale UNA vez por persona; para repetirlo, se crea otro. Solo lo ven las apps 1.11.10 o más nuevas.</p>
<div class="dos-columnas">
<form class="form" id="fa">
  <input id="a_titulo" placeholder="Título — p. ej. NUEVO RETO" maxlength="60" required>
  <textarea id="a_texto" placeholder="Texto del aviso" maxlength="400" required></textarea>
  <input id="a_boton" placeholder="Texto del botón (si lo dejas vacío: VALE)" maxlength="24">
  <input id="a_enlace" placeholder="Enlace que abre el botón (opcional)">
  <input id="a_imagen" placeholder="Imagen, dirección https (opcional)">
  <label class="casilla" style="display:block">…o sube un GIF animado (máx. 5 MB; el pop-up enseña una franja de 340×120):
    <input id="a_gif" type="file" accept="image/gif"></label>
  <div id="a_gif_msg" style="font-size:13px;"></div>
  <input id="a_etiqueta" placeholder="Línea pequeña de arriba, p. ej. MAPA ACTUALIZADO (opcional)" maxlength="30">
  <input id="a_sello" placeholder="Sello de la esquina, p. ej. TERRITORIO LIBRE (opcional)" maxlength="24">
  <input id="a_nota" placeholder="Nota junto al botón, p. ej. AHORA / SIN CORTES (opcional)" maxlength="40">
  <select id="a_publico">
    <option value="todos">A todo el mundo</option>
    <option value="ciudad">Solo a una ciudad</option>
    <option value="sin-carreras">Solo a quien no ha corrido nunca</option>
    <option value="dormidos">Solo a quien no corre desde hace 2 semanas</option>
    <option value="pocos-puntos">Solo a quien tiene 100 puntos o menos (les cuenta doble)</option>
    <option value="ios">Solo a los de iPhone</option>
    <option value="android">Solo a los de Android</option>
    <option value="corredor">Solo a un corredor (para probarlo tú antes)</option>
  </select>
  <label class="casilla"><input type="checkbox" id="a_push">
    Avisar también por notificación al móvil <span>(solo a quien la tenga permitida)</span></label>
  <input id="a_ciudad" placeholder="Ciudad (p. ej. Barcelona)" style="display:none">
  <input id="a_corredor" placeholder="Nombre del corredor (p. ej. Ibanto)" style="display:none">
  <button class="btn" type="submit">Publicar aviso</button>
  <div class="err" id="a_err" style="color:#f44336;font-size:13px;"></div>
</form>
<div class="previo" id="previo"><div class="dentro">
  <div class="rayas" id="p_rayas"></div>
  <div class="etq" id="p_etiqueta"></div>
  <div class="t1" id="p_t1"></div><div class="sub" id="p_sub"></div>
  <div><span class="t2" id="p_t2">TÍTULO</span></div>
  <div class="x" id="p_texto">Así se verá en el móvil.</div>
  <div class="pie">
    <div class="b"><span id="p_boton">VALE</span></div>
    <div class="nt" id="p_nota" style="display:none"></div>
  </div>
</div></div>
</div>
<div id="lista_avisos"></div>
</div>
</section>

<section id="p-juego" role="tabpanel" hidden>
<div class="caja">
<h2>Vaciles</h2>
<p class="nota">Los vaciles son los mensajes que un corredor manda a quien le ha robado, y la respuesta del ladr&oacute;n.
La app lleva dentro los <b>Cl&aacute;sicos</b> (siempre) y los de <b>Halloween</b>, dibujados; cada pesta&ntilde;a de aqu&iacute; abajo es un desplegable: el bot&oacute;n de su cabecera la <b>enciende o apaga</b> para todo el mundo y, dentro, est&aacute; el resto (probarla solo t&uacute;, textos o carteles, orden). <b>Las pesta&ntilde;as de aqu&iacute; salen
en el selector sin sacar versi&oacute;n</b> (en las apps 1.11.15 o m&aacute;s nuevas). Una pesta&ntilde;a es <b>de textos</b> (frases, una por
l&iacute;nea, que la app pinta en una tarjeta; <b>{nombre}</b> se cambia por el nombre de quien lo recibe) o <b>de carteles</b> (parejas de PNG
de 592&times;1280 como los cl&aacute;sicos: la provocaci&oacute;n y la respuesta del ladr&oacute;n). Gu&aacute;rdala en prueba para verla t&uacute; en la app
antes de encenderla. Los cambios se ven al abrir el selector; lo &uacute;ltimo recibido se queda guardado en el m&oacute;vil por si no hay red.</p>
<div id="v_msg_lista" class="resultado" style="display:none;margin-bottom:10px"></div>
<div id="v_dibujadas">
  <div class="vpest"><div class="vcab" style="padding-left:38px">
    <span class="vnom"><b>Cl&aacute;sicos</b><br><span class="c_cifras">dibujada en la app; se gana robando</span></span>
    <span class="vestado" style="color:#4caf50">SIEMPRE ENCENDIDA</span></div></div>
  <details class="vpest" id="vh_det">
    <summary class="vcab">
      <span class="vnom"><b>Halloween</b><br><span class="c_cifras">dibujada en la app; sus mensajes se abren con calabazas</span></span>
      <span class="vestado" id="vh_estado" style="color:#888">cargando&hellip;</span>
      <button class="inter" id="vh_inter" type="button" disabled>&hellip;</button>
    </summary>
    <div class="vdentro">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <select id="vh_modo" style="width:auto">
          <option value="apagado">Apagada &mdash; la pesta&ntilde;a no sale</option>
          <option value="prueba">En prueba &mdash; solo la ven estos</option>
          <option value="todos">Encendida para todo el mundo</option>
        </select>
        <input id="vh_probadores" placeholder="Ibanto" style="display:none;width:180px">
        <button class="mini" id="vh_guardar" type="button">Guardar</button></div>
      <div id="vh_msg" class="resultado" style="display:none"></div>
    </div>
  </details>
</div>
<div id="v_lista"><p class="nota">Cargando&hellip;</p></div>
<button class="btn" id="v_nueva" type="button">Nueva pesta&ntilde;a</button>
<div id="v_guardado" style="display:none">
<form class="form" id="fv" style="display:none">
  <input id="v_id" type="hidden">
  <label class="campo">Nombre de la pesta&ntilde;a (corto; en la app sale en may&uacute;sculas)
    <input id="v_nombre" placeholder="Navidad" maxlength="18"></label>
  <select id="v_tipo">
    <option value="texto">De textos &mdash; frases, una por l&iacute;nea</option>
    <option value="imagen">De carteles &mdash; parejas de PNG (provocaci&oacute;n + respuesta)</option>
  </select>
  <div id="v_zona_texto" class="form">
  <label class="campo">Mensajes, uno por l&iacute;nea (los que manda quien ha sufrido el robo; 140 letras como mucho cada uno)
    <textarea id="v_mensajes" rows="8" placeholder="Eh {nombre}, esa calle era m&iacute;a. Voy a por ti."></textarea></label>
  <label class="campo">Respuestas, una por l&iacute;nea (las del ladr&oacute;n; en blanco = valen las mismas de arriba)
    <textarea id="v_respuestas" rows="4"></textarea></label>
  </div>
  <div id="v_zona_imagen" class="form" style="display:none">
  <p class="nota">Elige los PNG de la carpeta <b>todos a la vez</b>. Se emparejan por el n&uacute;mero del nombre:
  <b>01_PROVOCACION_lobo.png</b> con <b>01_RESPUESTA_lobo.png</b> (tambi&eacute;n vale 01_01_PROVOCACION_&hellip; y 01_02_RESPUESTA_&hellip;).
  Al guardar se suben una pareja detr&aacute;s de otra; una pareja con el mismo nombre que otra ya subida la sustituye.</p>
  <div id="v_parejas"></div>
  <label class="campo">Carteles nuevos (varios archivos a la vez)
    <input id="v_archivos" type="file" multiple accept="image/png,image/jpeg"></label>
  </div>
  <label class="campo">Orden (las pesta&ntilde;as salen de menor a mayor)
    <input id="v_orden" type="number" value="0" style="width:90px"></label>
  <select id="v_modo">
    <option value="apagado">Apagada &mdash; nadie la ve</option>
    <option value="prueba">En prueba &mdash; solo la ven los de abajo</option>
    <option value="todos">Encendida para todo el mundo</option>
  </select>
  <label class="campo" id="v_probadores_campo">Qui&eacute;n la prueba: su nombre en la app o su correo, separados por comas (vac&iacute;o = Ibanto)
    <input id="v_probadores" placeholder="Ibanto"></label>
  <div style="display:flex;gap:10px;flex-wrap:wrap">
    <button class="btn" id="v_guardar" type="button">Guardar la pesta&ntilde;a</button>
    <button class="mini" id="v_eliminar" type="button">Eliminar la pesta&ntilde;a</button>
  </div>
  <div id="v_msg" class="resultado" style="display:none"></div>
</form>
</div>
</div>
<details class="caja" id="hist_halloween">
<summary><b>Hist&oacute;rico: Halloween 2026</b> &mdash; acab&oacute; el 1 de noviembre. Aqu&iacute; dentro siguen el interruptor (no se apaga hasta que la 1.11.13 est&eacute; en las dos tiendas), el marcador y la siembra de calabazas.</summary>
<div class="caja">
<h2>Marcador del evento</h2>
<p class="nota">Todo lo de aquí es del evento que est&aacute; en marcha. Lo de las pruebas de octubre
no cuenta. Se actualiza solo cada minuto.</p>
<div id="marcador">Cargando&hellip;</div>
<button class="mini" id="m_refrescar" type="button">Actualizar ahora</button>
</div>
<div class="caja">
<h2>Halloween</h2>
<p class="nota">La app ya lleva dentro las calabazas y los diez mensajes nuevos, pero <b>apagados</b>.
Este interruptor los enciende para todo el mundo, sin sacar versión. Mientras esté apagado, en Retos
sale el cartel de "prepárate" y la pestaña de mensajes de Halloween dice "próximamente".
<b>Que la pestaña HALLOWEEN salga o no en el selector</b> se decide arriba, en Vaciles (apps 1.11.15 o m&aacute;s nuevas).</p>
<form class="form" id="fhw">
  <select id="hw_modo">
    <option value="apagado">Apagado — nadie lo ve</option>
    <option value="prueba">Solo para un corredor, para probarlo</option>
    <option value="todos">Encendido para todo el mundo</option>
  </select>
  <input id="hw_corredor" placeholder="Nombre del corredor que lo prueba" style="display:none">
  <button class="btn" id="hw_guardar" type="button">Guardar</button>
  <div id="hw_msg" class="resultado" style="display:none"></div>
</form>
</div>
<div class="caja">
<h2>Juego del mapa</h2>
<p class="nota">Las calabazas se siembran sobre calles de verdad, así que ninguna cae dentro de un
edificio ni en medio del monte. Abajo eliges si valen todas las calles (el mapa de OpenStreetMap) o
solo aquellas por las que ya ha corrido alguien. Se cogen pasando por encima al correr, y las que
queden dentro de un cerco también son tuyas. <b>Solo las ven las apps 1.11.11 o más nuevas, y con
Halloween encendido.</b></p>
<p class="nota"><b>Con cada calabaza salen 2 o 3 FANTASMAS</b>, en las calles de al lado. Truco o
trato: al pisar uno te toca <b>nada</b>, <b>−1.000</b> o <b>+500</b>, un tercio cada cosa, y los tres
se ven iguales en el mapa. Eso convierte cada calabaza en una apuesta. No se siembran aparte: van
siempre con su calabaza, porque uno suelto por la ciudad no significa nada. <b>El cerco te da las
calabazas; los fantasmas hay que pisarlos.</b> Y una carrera nunca baja de cero puntos.</p>
<p class="nota"><b>Ojo con "en TODAS las ciudades".</b> El número de arriba es el TOTAL, no por
ciudad. Sin poner un nombre, la siembra se reparte por los 1.599 km² del mapa de calles y salen a una
cada 16 km²: no las encontraría nadie. El botón morado siembra ese número alrededor de CADA corredor
que tenga territorio, que es como hay que sembrar un evento.</p>
<p class="nota" id="calles_estado">—</p>
<div id="objetos_estado"></div>
<form class="form" id="fo">
  <select id="o_fuente">
    <option value="calles">Por cualquier calle (OpenStreetMap)</option>
    <option value="pisadas">Solo por calles que ya ha pisado alguien</option>
  </select>
  <label class="campo">Sembrar cerca de (nombre del corredor; vacío = todas las zonas)
    <input id="o_cerca" placeholder="ibanto"></label>
  <label class="campo">CALABAZAS — cuántas se siembran
    <input id="o_cuantas" type="number" min="1" max="500" value="100"></label>
  <label class="campo">PUNTOS — lo que vale cada una (siempre 200, salvo que quieras otra cosa)
    <input id="o_puntos" type="number" min="1" max="1000" value="200"></label>
  <label class="campo">Desde
    <input id="o_desde" type="datetime-local"></label>
  <label class="campo">Hasta
    <input id="o_hasta" type="datetime-local"></label>
  <button class="btn" id="o_sembrar" type="button">Sembrar donde dice arriba</button>
  <button class="btn" id="o_todos" type="button" style="background:#7B2FBE">Sembrar en TODAS las ciudades</button>
  <button class="mini" id="o_quitar" type="button">Quitar las que queden sin coger</button>
  <div id="o_msg" class="resultado" style="display:none"></div>
</form>
</div>
</details>
</section>

<section id="p-campanas" role="tabpanel" hidden>
<div class="caja">
<h2>Campa&ntilde;as</h2>
<p class="nota">Cada campa&ntilde;a sale como un reto en la pantalla de Retos de la app. Encendida, la ve <b>todo el mundo</b>, sea de la ciudad que sea,
y se apunta quien quiera; los logos se plantan en <b>sus ciudades</b>.
Los logos solo los ve y los coge quien pulsa <b>Me apunto</b>, y se cogen pasando <b>a 20 metros</b>. Orden: subir el logo,
guardar en prueba (para ti y, si quiere, el cliente), sembrar y, cuando est&eacute; bien, encender. El logo, mejor un PNG con el fondo transparente.</p>
<p class="nota">Un reto <b>termina cuando caducan sus logos</b> (el &laquo;Hasta&raquo; de la siembra). Desde ese momento sale en la app como
<b>FINALIZADO</b>, con la lista de ganadores, y ya no se apunta ni se borra nadie. Se queda en &laquo;Finalizados&raquo; <b>7 d&iacute;as</b> y luego deja de salir en la app (aqu&iacute; sigue).</p>
<label class="campo">GIF de &laquo;c&oacute;mo apuntarse a un reto&raquo; (uno para todos los retos; 9:16, hasta 5 MB). Sale en la ficha de cada reto de las apps nuevas.
  <input id="rg_archivo" type="file" accept="image/gif"></label>
<div id="rg_msg" style="font-size:13px;margin-bottom:8px"></div>
<button class="btn" id="c_nueva" type="button">Nueva campa&ntilde;a</button>
</div>
<div id="c_lista"></div>
<div id="c_guardado" hidden>
<form class="form" id="fc">
  <div id="c_final" class="resultado" style="display:none"></div>
  <label class="campo">Identificador (corto, sin espacios: tienda-pepe)
    <input id="c_tipo" placeholder="tienda-pepe"></label>
  <label class="campo">Nombre (c&oacute;mo se cuenta: el logo de Tienda Pepe)
    <input id="c_nombre" placeholder="el logo de Tienda Pepe"></label>
  <label class="campo">El logo que se planta (PNG o JPG)
    <input id="c_archivo" type="file" accept="image/png,image/jpeg"></label>
  <input id="c_imagen" type="hidden">
  <div id="c_logo_previo" style="display:none;background:#333;padding:8px;border-radius:8px;width:max-content">
    <img id="c_logo_img" style="width:88px;height:88px;object-fit:contain"></div>
  <label class="campo">Ciudades, una o varias separadas por comas, hasta 16 (ah&iacute; se plantan los logos; el reto lo ve todo el mundo, y a los de ah&iacute; les sale el primero)
    <input id="c_ciudad" placeholder="Barcelona, Badalona"></label>
  <p class="nota" id="c_lugar"></p>
  <label class="campo">Logos fijos (si quieres): siempre en el mismo sitio, como delante de la tienda. Una direcci&oacute;n por l&iacute;nea (calle, n&uacute;mero y ciudad) o el punto de Google Maps (clic derecho en la acera &rarr; copiar las coordenadas), hasta 20. Cuando alguien lo coge, desaparece para todos y a los 5 minutos vuelve a salir en el mismo sitio (los dem&aacute;s logos salen cerca, en otro)
    <textarea id="c_fijos" rows="2" placeholder="Calle Mayor 1, Madrid"></textarea></label>
  <p class="nota" id="c_fijos_donde"></p>
  <label class="campo">Cartel al pisarlo ({puntos} se cambia por los puntos)
    <input id="c_cartel" placeholder="¡TIENDA PEPE! +{puntos}"></label>
  <label class="campo">Retos &middot; fechas
    <input id="c_fechas" placeholder="DEL 10 AL 16 DE NOVIEMBRE"></label>
  <label class="campo">Retos &middot; t&iacute;tulo
    <input id="c_titulo" placeholder="CAZA EL LOGO DE TIENDA PEPE"></label>
  <label class="campo">Retos &middot; c&oacute;mo va
    <textarea id="c_texto" rows="3"></textarea></label>
  <label class="campo">Retos &middot; el premio y d&oacute;nde se recoge
    <textarea id="c_premio" rows="2"></textarea></label>
  <label class="campo">Retos &middot; foto del premio (PNG o JPG)
    <input id="c_foto_archivo" type="file" accept="image/png,image/jpeg"></label>
  <input id="c_foto" type="hidden">
  <div id="c_foto_previo" style="display:none"><img id="c_foto_img" style="max-width:240px;border-radius:8px">
    <br><button class="btn" id="c_foto_quitar" type="button">Quitar la foto</button></div>
  <label class="campo">Retos &middot; normas (una por l&iacute;nea)
    <textarea id="c_normas" rows="4" placeholder="Un logo por persona y d&iacute;a&#10;Hay que correr de verdad"></textarea></label>
  <label class="campo">Cu&aacute;ntos ganan cuando termine (los primeros de la clasificaci&oacute;n: 1, 3, 5&hellip;)
    <input id="c_ganan" type="number" min="1" max="20" value="3"></label>
  <select id="c_modo">
    <option value="apagado">Apagada &mdash; nadie la ve</option>
    <option value="prueba">En prueba &mdash; solo la ven los de abajo</option>
    <option value="todos">Encendida &mdash; la ve todo el mundo</option>
  </select>
  <label class="campo" id="c_probadores_campo">Qui&eacute;n la prueba: su nombre en la app, su correo o un grupo de la pesta&ntilde;a Gente, separados por comas (la ven aunque sean de otra ciudad)
    <input id="c_probadores" placeholder="Ibanto, nombre_del_cliente"></label>
  <select id="c_grupo_sel" title="Añade un grupo de la pestaña Gente sin escribirlo"></select>
  <button class="btn" id="c_guardar" type="button">Guardar la campa&ntilde;a</button>
  <div id="c_msg" class="resultado" style="display:none"></div>
  <label class="campo">Cu&aacute;ntos logos (en cada ciudad)
    <input id="c_cuantos" type="number" min="1" max="500" value="30"></label>
  <label class="campo">Puntos de cada logo
    <input id="c_puntos" type="number" min="1" max="1000" value="1"></label>
  <label class="campo">Desde
    <input id="c_desde" type="datetime-local"></label>
  <label class="campo">Hasta
    <input id="c_hasta" type="datetime-local"></label>
  <p class="nota" id="c_hasta_nota"></p>
  <button class="btn" id="c_sembrar" type="button">Sembrar logos por sus ciudades</button>
  <div class="c_borrar">
    <button class="mini" id="c_quitar" type="button">Quitar logos</button>
    <button class="mini" id="c_eliminar" type="button">Eliminar campa&ntilde;a</button>
  </div>
</form>
</div>
</section>

<section id="p-dobles" role="tabpanel" hidden>
<div class="caja">
<h2>Logos dobles</h2>
<p class="nota">Al <b>sembrar</b> una campa&ntilde;a, un porcentaje de los logos, elegidos al azar, <b>vale el doble de puntos</b>. Aqu&iacute; eliges el porcentaje y, si quieres,
un <b>dibujo distinto</b> y un <b>cartel distinto</b> al pisarlos. Esto <b>no necesita versi&oacute;n nueva</b> de la app. El porcentaje solo cuenta para lo que siembres <b>despu&eacute;s</b>;
el dibujo y el cartel se aplican ya a los dobles que haya en el mapa. Sin dibujo, los dobles se ven igual que los dem&aacute;s y solo lo nota quien los pisa (el cartel). Sin tocar nada, el 10&nbsp;%.
Los logos fijos de las tiendas no son nunca dobles.</p>
<label class="campo">Campa&ntilde;a
  <select id="d_tipo"></select></label>
<label class="campo">Porcentaje de dobles en cada siembra (0 = ninguno)
  <input id="d_pct" type="number" min="0" max="100" value="10"></label>
<label class="campo">El dibujo del logo doble (PNG o JPG; mejor con el fondo transparente)
  <input id="d_archivo" type="file" accept="image/png,image/jpeg"></label>
<input id="d_imagen" type="hidden">
<div id="d_previo" style="display:none;background:#333;padding:8px;border-radius:8px;width:max-content">
  <img id="d_img" style="width:88px;height:88px;object-fit:contain">
  <br><button class="btn" id="d_quitar" type="button">Quitar el dibujo (se ven como los dem&aacute;s)</button></div>
<label class="campo">Cartel al pisarlo ({puntos} se cambia por los puntos)
  <input id="d_cartel" placeholder="&iexcl;DOBLE! +{puntos}"></label>
<button class="btn" id="d_guardar" type="button">Guardar los dobles</button>
<div id="d_msg" class="resultado" style="display:none"></div>
<p class="nota" id="d_cuenta"></p>
</div>
</section>

<section id="p-correos" role="tabpanel" hidden>
<div class="caja">
<h2>Correos</h2>
<p class="nota">Cada campaña se manda UNA vez por persona. Quien pidió la baja y quien ya salió a
correr quedan fuera solos. Manda siempre una prueba a tu correo antes de la tanda.</p>
<div id="campanas"></div>
<form class="form" id="fcorreos">
  <select id="c_campana"></select>
  <input id="c_prueba" placeholder="Tu email, para la prueba" type="email">
  <button class="btn" id="c_test" type="button" disabled>Mandarme una prueba</button>
  <button class="btn" id="c_enviar" type="button" disabled>Enviar la tanda de verdad</button>
  <div id="correos_msg" class="resultado" style="display:none"></div>
</form>
</div>
<div class="caja">
<h2>Bajas del correo</h2>
<p class="nota">Si alguien pide la baja <b>respondiendo al email</b> (Mail de Apple manda un correo a
hola@corrr.es en vez de avisarnos), apúntala aquí: si no, seguiría recibiendo campañas.
Quien usa el enlace del correo se da de baja solo.</p>
<form class="form" id="fb">
  <input id="b_quien" placeholder="Nombre del corredor o su email" required>
  <button class="btn" type="submit">Dar de baja del correo</button>
  <div id="b_msg" class="resultado" style="display:none"></div>
</form>
</div>
</section>

<section id="p-herramientas" role="tabpanel" hidden>
<div class="caja">
<h2>Arreglar una carrera</h2>
<p class="nota">Si una carrera cerró el círculo y no se llevó lo de dentro (pasaba con las vueltas
de más de 2×2 km, arreglado el 29-sep), aquí se le devuelve. <b>Solo ocupa celdas libres</b>: no le
quita territorio a nadie. Se le avisa dentro de la app.</p>
<form class="form" id="frc">
  <select id="rc_carrera"></select>
  <button class="btn" id="rc_rellenar" type="button" disabled>Devolverle el interior</button>
  <div id="rc_msg" class="resultado" style="display:none"></div>
</form>
</div>
<div class="caja">
<h2>Cobrar un cerco</h2>
<p class="nota">Lo que tu territorio rodea es tuyo, aunque lo hayas cerrado en varios días. La regla
se aplica sola al guardar una carrera; esto se lo da YA a quien ya lo tenía cerrado, sin esperar a
que vuelva a salir. <b>Las celdas de otros que queden dentro también se las lleva</b>: cuentan como
robo (+2 para él, −1 para el dueño, que recibe un aviso). Las libres valen +1.</p>
<form class="form" id="fcz">
  <input id="cz_quien" placeholder="Nombre del corredor o su email">
  <button class="btn" id="cz_dar" type="button">Cobrarle el cerco</button>
  <div id="cz_msg" class="resultado" style="display:none"></div>
</form>
</div>
<div class="caja">
<h2>Administradores</h2>
<p class="nota">Quien esté marcado ve dentro de la app, en su perfil, el resumen de cómo va la cosa
(altas, quién ha corrido hoy, quién se descuelga). Nadie más lo ve.</p>
<form class="form" id="fad">
  <input id="ad_quien" placeholder="Nombre del corredor o su email">
  <button class="btn" id="ad_dar" type="button">Hacer administrador</button>
  <button class="mini" id="ad_quitar" type="button">Quitarle la marca</button>
  <div id="ad_msg" class="resultado" style="display:none"></div>
</form>
</div>
<div class="caja">
<h2>Cuenta para la revisión de Apple</h2>
<p class="nota">Apple exige una cuenta que funcione <b>con cada envío</b>, y si no pueden entrar
rechazan la versión entera. <b>Comprueba que está viva antes de darle a enviar</b>: el 15 de octubre
de 2026 tumbaron la 1.11.11 porque esta cuenta no existía.</p>
<p class="nota">Nace verificada (detrás de ese correo no hay buzón) y <b>sin</b> marca de
administrador, para que vean la app igual que cualquiera. No cuenta en el resumen ni recibe correos.
Si ya existe, este botón le pone la contraseña nueva y la deja lista.</p>
<form class="form" id="fcr">
  <label class="campo">Correo
    <input id="cr_email" value="applereview@corrr.es"></label>
  <label class="campo">Contraseña (la misma que pongas en App Store Connect)
    <input id="cr_pass" placeholder="ocho letras o más"></label>
  <label class="campo">Nombre que se ve
    <input id="cr_nombre" value="AppleReview"></label>
  <label class="campo">Ciudad
    <input id="cr_ciudad" value="Bilbao"></label>
  <button class="btn" id="cr_crear" type="button">Crear o reparar la cuenta</button>
  <button class="mini" id="cr_ver" type="button">¿Está viva?</button>
  <div id="cr_msg" class="resultado" style="display:none"></div>
</form>
</div>
<div class="caja">
<h2>Strava</h2>
<p class="nota">Comprueba si nuestra app de Strava sigue funcionando con las claves de siempre.
La suscripción de pago la exigen para <b>crear</b> apps nuevas; la nuestra es anterior.</p>
<button class="btn" id="bstrava">Comprobar Strava</button>
<div id="strava_msg" class="resultado" style="display:none"></div>
</div>
</section>
</main>

<script>
  var K = sessionStorage.getItem('corrr_admin_key');
  function api(ruta, opts) {
    opts = opts || {};
    opts.headers = { 'Content-Type': 'application/json', 'x-admin-key': K };
    return fetch(ruta, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) throw new Error(d.error || 'Error del servidor');
        return d;
      });
    });
  }
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  var val = function (id) { return document.getElementById(id).value.trim(); };
  // Intro dentro de un campo NO recarga la página. Los formularios del panel
  // van por botones; sin esto, escribir «200» en «Cuántos logos» y pulsar
  // Intro enviaba el formulario a la nada, el panel se recargaba y el campo
  // volvía a 30: Iban creyó sembrar 200 logos y se sembraron 30 (6-nov-2026).
  [].forEach.call(document.querySelectorAll('form'), function (f) {
    f.addEventListener('submit', function (ev) { ev.preventDefault(); });
  });
  // Un campo de fecha y hora da la hora SIN zona horaria (2026-11-05T21:39).
  // El servidor va en UTC y la leía como hora de Londres: los logos y las
  // calabazas salían una hora tarde en invierno y dos en verano (5-nov-2026).
  // El navegador sí sabe que es hora de España, así que la pasa él a UTC.
  var horaServidor = function (id) {
    var v = val(id);
    if (!v) return null;
    var d = new Date(v);
    return isNaN(d.getTime()) ? null : d.toISOString();
  };
  // Rayas de obra de la esquina, las mismas que pinta la app.
  for (var k = 0; k < 9; k++) {
    var r = document.createElement('i');
    r.style.right = (k * 13) + 'px';
    document.getElementById('p_rayas').appendChild(r);
  }
  function previo() {
    // El título se parte igual que en la app: lo de delante en blanco y la
    // última palabra sobre el bloque naranja.
    var t = (val('a_titulo') || 'TÍTULO').toUpperCase().replace(/\\s+/g, ' ').trim();
    var corte = t.lastIndexOf(' ');
    document.getElementById('p_t1').textContent = corte === -1 ? '' : t.slice(0, corte);
    document.getElementById('p_sub').style.display = corte === -1 ? 'none' : 'block';
    document.getElementById('p_t2').textContent = corte === -1 ? t : t.slice(corte + 1);
    // Lo que va entre asteriscos sale en naranja, como en el móvil.
    var x = val('a_texto') || 'Así se verá en el móvil.';
    document.getElementById('p_texto').innerHTML = esc(x).split('*').map(function (trozo, i) {
      return i % 2 === 1 ? '<b>' + trozo + '</b>' : trozo;
    }).join('');
    document.getElementById('p_boton').textContent = '▶ ' + (val('a_boton') || 'VALE').toUpperCase();
    var etq = document.getElementById('p_etiqueta');
    etq.textContent = val('a_etiqueta').toUpperCase();
    var nota = val('a_nota');
    var caja = document.getElementById('p_nota');
    caja.style.display = nota ? 'flex' : 'none';
    caja.innerHTML = nota.split('/').slice(0, 2).map(function (l) {
      return '<div>' + esc(l.trim().toUpperCase()) + '</div>';
    }).join('');
  }
  ['a_titulo', 'a_texto', 'a_boton', 'a_etiqueta', 'a_nota'].forEach(function (id) {
    document.getElementById(id).addEventListener('input', previo);
  });
  document.getElementById('a_publico').addEventListener('change', function (e) {
    document.getElementById('a_ciudad').style.display = e.target.value === 'ciudad' ? 'block' : 'none';
    document.getElementById('a_corredor').style.display = e.target.value === 'corredor' ? 'block' : 'none';
  });
  // Lo que va entre *asteriscos* sale en naranja, igual que en el móvil: en
  // el listado se veían los asteriscos en crudo y parecía un error.
  function resaltes(texto) {
    return esc(texto).split('*').map(function (trozo, i) {
      return i % 2 === 1 ? '<b style="color:#FF5500">' + trozo + '</b>' : trozo;
    }).join('');
  }
  function unAviso(a) {
    var quien = { todos: 'a todo el mundo', ciudad: 'solo en ' + esc(a.ciudad || ''),
      'sin-carreras': 'a quien no ha corrido nunca', dormidos: 'a quien no corre hace 2 semanas',
      'pocos-puntos': 'a quien tiene 100 puntos o menos',
      corredor: 'solo a ' + esc(a.corredor || ''),
      ios: 'solo a los de iPhone', android: 'solo a los de Android' }[a.publico];
    return '<div class="aviso' + (a.activo ? '' : ' apagado') + '">'
      + '<h3>' + esc(a.titulo) + (a.activo ? '' : ' · APAGADO') + '</h3>'
      + '<p>' + resaltes(a.texto) + '</p>'
      + '<div class="meta">' + quien + ' · lo han visto ' + a.vistas + ' de ' + a.publico_total
        + (a.push_enviados > 0 ? ' · notificación a ' + a.push_enviados : '') + '</div>'
      + '<button class="mini" data-encender="' + a.id + '">' + (a.activo ? 'Apagar' : 'Encender') + '</button>'
      + '<button class="mini" data-borrar="' + a.id + '">Borrar</button></div>';
  }
  // Arriba lo que todavía espera a alguien; abajo, plegado, lo ya entregado.
  // Los carteles automáticos se apagan solos al verlos, así que caen ahí sin
  // que haya que tocar nada: la lista de arriba es siempre lo que queda vivo.
  function pintar(avisos) {
    var vivos = avisos.filter(function (a) { return a.activo; });
    var hechos = avisos.filter(function (a) { return !a.activo; });
    var html = vivos.length === 0
      ? '<p class="nota">Ninguno esperando. Todo lo que había, entregado.</p>'
      : vivos.map(unAviso).join('');
    if (hechos.length > 0) {
      html += '<details class="entregados"><summary>Ya entregados ('
        + hechos.length + ')</summary>' + hechos.map(unAviso).join('') + '</details>';
    }
    document.getElementById('lista_avisos').innerHTML = html;
  }
  function cargar() { api('/admin/avisos').then(pintar).catch(function () {}); }
  document.getElementById('lista_avisos').addEventListener('click', function (ev) {
    var enc = ev.target.getAttribute('data-encender');
    var bor = ev.target.getAttribute('data-borrar');
    if (enc) {
      var apagar = ev.target.textContent === 'Apagar';
      api('/admin/avisos/' + enc, { method: 'PUT', body: JSON.stringify({ activo: !apagar }) }).then(cargar);
    } else if (bor && confirm('¿Borrar este aviso? Deja de salir y se pierde el recuento de quién lo vio.')) {
      api('/admin/avisos/' + bor, { method: 'DELETE' }).then(cargar);
    }
  });
  document.getElementById('a_gif').addEventListener('change', function (ev) {
    var f = ev.target.files && ev.target.files[0];
    var msg = document.getElementById('a_gif_msg');
    if (!f) return;
    msg.style.color = '#aaa'; msg.textContent = 'Subiendo el GIF...';
    var lector = new FileReader();
    lector.onload = function () {
      api('/admin/aviso/gif', { method: 'POST', body: JSON.stringify({ imagen: lector.result }) })
        .then(function (r) {
          document.getElementById('a_imagen').value = r.url;
          msg.style.color = '#4caf50';
          msg.textContent = '✓ GIF subido (' + r.kb + ' KB). Ya está puesto en «Imagen»; rellena el resto y publica.';
        }).catch(function (e) { msg.style.color = '#f44336'; msg.textContent = '✗ ' + e.message; });
    };
    lector.readAsDataURL(f);
  });
  document.getElementById('fa').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var err = document.getElementById('a_err'); err.textContent = '';
    api('/admin/avisos', { method: 'POST', body: JSON.stringify({
      titulo: val('a_titulo'), texto: val('a_texto'), boton: val('a_boton') || null,
      enlace: val('a_enlace') || null, imagen: val('a_imagen') || null,
      publico: document.getElementById('a_publico').value, ciudad: val('a_ciudad') || null,
      etiqueta: val('a_etiqueta') || null, sello: val('a_sello') || null,
      corredor: val('a_corredor') || null,
      push: document.getElementById('a_push').checked,
      nota: val('a_nota').split('/').slice(0, 2).map(function (l) { return l.trim(); }).join('\\n') || null,
    }) }).then(function (r) {
      document.getElementById('fa').reset(); previo(); cargar();
      if (r && r.push_enviados !== undefined) {
        err.style.color = r.push_enviados === 0 && r.push_posibles > 0 ? '#f44336' : '#4caf50';
        err.textContent = 'Aviso creado. Notificación aceptada por ' + r.push_enviados
          + ' de ' + r.push_posibles + ' móviles con notificaciones permitidas'
          + (r.push_enviados < r.push_posibles
              ? ' (los que faltan la tienen caducada: han desinstalado o no abren hace mucho).'
              : '.');
      }
    }).catch(function (e) { err.style.color = '#f44336'; err.textContent = e.message; });
  });
  document.getElementById('fb').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var msg = document.getElementById('b_msg');
    msg.style.display = 'block'; msg.style.color = '#bbb';
    msg.style.borderLeftColor = '#555'; msg.textContent = 'Un momento…';
    api('/admin/email/baja', { method: 'POST', body: JSON.stringify({ quien: val('b_quien') }) })
      .then(function (r) {
        msg.style.color = '#4caf50'; msg.style.borderLeftColor = '#4caf50';
        msg.textContent = '✓ Hecho: ' + r.dados_de_baja.join(', ') + ' ya no recibirá más correos de campaña.';
        document.getElementById('fb').reset();
      })
      .catch(function (e) {
        msg.style.color = '#f44336'; msg.style.borderLeftColor = '#f44336';
        msg.textContent = '✗ ' + e.message;
      });
  });
  document.getElementById('bstrava').addEventListener('click', function () {
    var b = document.getElementById('bstrava');
    var m = document.getElementById('strava_msg');
    b.disabled = true; b.textContent = 'Preguntando a Strava…';
    m.style.display = 'block'; m.style.color = '#bbb';
    m.style.borderLeftColor = '#555'; m.textContent = 'Preguntando a Strava…';
    api('/admin/strava/estado').then(function (r) {
      m.style.color = r.ok ? '#4caf50' : '#f44336';
      m.style.borderLeftColor = r.ok ? '#4caf50' : '#f44336';
      m.textContent = (r.ok ? '✓ ' : '✗ ') + r.mensaje;
    }).catch(function (e) {
      m.style.color = '#f44336'; m.style.borderLeftColor = '#f44336';
      m.textContent = '✗ ' + e.message;
    }).then(function () { b.disabled = false; b.textContent = 'Comprobar Strava'; });
  });
  function pintarCampanas(lista) {
    document.getElementById('campanas').innerHTML = lista.map(function (c) {
      return '<div class="aviso"><h3>' + esc(c.titulo) + '</h3>'
        + '<div class="meta">Asunto: "' + esc(c.asunto) + '"</div>'
        + '<p>Le toca a <b>' + c.pendientes + '</b> · ya enviados ' + c.enviados
        + ' · han salido a correr después <b>' + c.salieron_despues + '</b>'
        + ' · bajas ' + c.bajas + '</p></div>';
    }).join('');
    var sel = document.getElementById('c_campana');
    if (sel.options.length === 0) {
      sel.innerHTML = lista.map(function (c) {
        return '<option value="' + esc(c.campana) + '">' + esc(c.titulo) + '</option>';
      }).join('');
    }
  }
  function cargarCampanas() {
    api('/admin/email/campanas').then(function (lista) {
      pintarCampanas(lista);
      document.getElementById('c_test').disabled = false;
      document.getElementById('c_enviar').disabled = false;
    }).catch(function (e) {
      var m = document.getElementById('correos_msg');
      m.style.display = 'block'; m.style.color = '#f44336'; m.style.borderLeftColor = '#f44336';
      m.textContent = '✗ No se han podido cargar las campañas: ' + e.message;
    });
  }
  function mandarCorreo(modo) {
    var m = document.getElementById('correos_msg');
    var cuerpo = { modo: modo, campana: document.getElementById('c_campana').value };
    if (modo === 'prueba') {
      cuerpo.para = val('c_prueba');
      if (!cuerpo.para) { m.style.display = 'block'; m.style.color = '#f44336'; m.textContent = 'Escribe tu email para la prueba.'; return; }
    } else if (!confirm('¿Mandar la tanda de verdad? Esto escribe a gente real y no se puede deshacer.')) {
      return;
    }
    m.style.display = 'block'; m.style.color = '#bbb'; m.style.borderLeftColor = '#555';
    m.textContent = 'Mandando…';
    api('/admin/email/reactivacion', { method: 'POST', body: JSON.stringify(cuerpo) }).then(function (r) {
      m.style.color = '#4caf50'; m.style.borderLeftColor = '#4caf50';
      m.textContent = modo === 'prueba'
        ? '✓ Prueba aceptada por el correo (id ' + (r.id || '?') + '), enviada a ' + r.para
          + '. Si no llega en 2 minutos, mira en spam o en Promociones.'
        : '✓ Enviados ' + r.enviados + '. Quedan ' + r.quedan + ' para la próxima tanda.'
          + (r.fallos && r.fallos.length ? ' Fallaron ' + r.fallos.length + '.' : '');
      cargarCampanas();
    }).catch(function (e) {
      m.style.color = '#f44336'; m.style.borderLeftColor = '#f44336';
      m.textContent = '✗ ' + e.message;
    });
  }
  document.getElementById('c_test').addEventListener('click', function () { mandarCorreo('prueba'); });
  document.getElementById('c_enviar').addEventListener('click', function () { mandarCorreo('enviar'); });
  function cajita(titulo, grande, pie) {
    return '<div style="flex:1;min-width:150px;background:#161616;border-left:3px solid #FF5500;'
      + 'padding:10px 12px;border-radius:4px;">'
      + '<div style="font-size:11px;letter-spacing:1px;color:#888;text-transform:uppercase;">' + titulo + '</div>'
      + '<div style="font-size:26px;font-weight:800;color:#fff;line-height:1.2;">' + grande + '</div>'
      + '<div style="font-size:12px;color:#aaa;">' + pie + '</div></div>';
  }
  function pintarMarcador(e) {
    var c = e.calabazas || {}, f = e.fantasmas || {};
    var h = '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px;">'
      + cajita('Calabazas cogidas', c.cogidas || 0, (c.libres || 0) + ' siguen en el mapa')
      + cajita('Fantasmas pisados', f.cogidas || 0, (f.libres || 0) + ' siguen en el mapa')
      + cajita('Corredores jugando', c.corredores || 0, (c.cogidas_hoy || 0) + ' calabazas en 24 h')
      + cajita('Puntos repartidos', ((c.puntos || 0) + (f.puntos || 0)).toLocaleString('es-ES'),
               'calabazas ' + (c.puntos || 0).toLocaleString('es-ES') + ' / fantasmas ' + (f.puntos || 0).toLocaleString('es-ES'))
      + '</div>';

    if (c.empieza) {
      var d1 = new Date(c.empieza), d2 = new Date(c.acaba), ahora = new Date();
      var estado = ahora < d1 ? 'empieza el ' + d1.toLocaleString('es-ES')
        : ahora > d2 ? 'TERMINADO el ' + d2.toLocaleString('es-ES')
        : 'en marcha, termina el ' + d2.toLocaleString('es-ES');
      h += '<p class="meta">Evento ' + estado + '.</p>';
    }

    var pr = (e.premios || []).map(function (p) {
      var q = Number(p.puntos);
      var nombre = q > 0 ? 'Buenos (+' + q + ')' : q < 0 ? 'Malos (' + q + ')' : 'Vacíos (nada)';
      return '<tr><td>' + nombre + '</td><td style="text-align:right">' + p.pisados + ' de ' + p.total + '</td></tr>';
    }).join('');
    if (pr) h += '<h3 style="margin:14px 0 6px;font-size:14px;color:#FF5500;">Truco o trato</h3>'
      + '<table style="width:100%;font-size:13px;color:#ddd;border-collapse:collapse;">' + pr + '</table>';

    var r = (e.ranking || []).map(function (x, i) {
      return '<tr><td style="color:#FF5500;width:28px;">' + (i + 1) + '</td>'
        + '<td>' + esc(x.display_name) + ' <span style="color:#777;font-size:11px;">' + esc(x.city || '') + '</span></td>'
        + '<td style="text-align:right">' + x.calabazas + ' 🎃</td>'
        + '<td style="text-align:right;color:#888;">' + x.fantasmas + ' 👻</td>'
        + '<td style="text-align:right;font-weight:700;">' + Number(x.puntos).toLocaleString('es-ES') + '</td></tr>';
    }).join('');
    h += '<h3 style="margin:14px 0 6px;font-size:14px;color:#FF5500;">Quién va ganando</h3>'
      + (r ? '<table style="width:100%;font-size:13px;color:#ddd;border-collapse:collapse;">' + r + '</table>'
           : '<p class="meta">Todav&iacute;a no ha cogido nadie nada.</p>');

    var ci = (e.ciudades || []).map(function (x) {
      return '<span style="display:inline-block;background:#161616;border-radius:3px;padding:3px 8px;margin:0 6px 6px 0;font-size:12px;color:#ccc;">'
        + esc(x.city) + ' <b style="color:#fff;">' + x.cuantas + '</b></span>';
    }).join('');
    if (ci) h += '<h3 style="margin:14px 0 6px;font-size:14px;color:#FF5500;">Sin coger, por zona</h3><div>' + ci + '</div>';

    document.getElementById('marcador').innerHTML = h;
  }
  function cargarMarcador() {
    api('/admin/evento').then(pintarMarcador).catch(function (e) {
      document.getElementById('marcador').innerHTML = '<p class="meta">No se ha podido cargar: ' + esc(e.message) + '</p>';
    });
  }
  document.getElementById('m_refrescar').addEventListener('click', cargarMarcador);
  cargarMarcador();
  setInterval(cargarMarcador, 60000);
  function pintarObjetos(o) {
    var top = (o.top || []).map(function (t, i) {
      return (i + 1) + '. ' + esc(t.display_name) + ' — ' + t.cuantos;
    }).join('<br>') || 'Todavía no las ha cogido nadie.';
    // Los números son los de ESTE evento: lo de las pruebas sigue guardado,
    // pero no cuenta ni aquí ni en el ranking de la app. Se enseña el total
    // de siempre al lado para que se vea que no se ha borrado nada.
    var antes = (o.comidas_siempre || 0) - (o.comidas || 0);
    document.getElementById('objetos_estado').innerHTML =
      '<div class="aviso"><h3>Calabazas</h3>'
      + '<p>En el mapa ahora: <b>' + o.libres + '</b> · cogidas en este evento: <b>' + o.comidas + '</b>'
      + ' · por <b>' + (o.corredores || 0) + '</b> corredores</p>'
      + '<div class="meta">' + top + '</div>'
      + (antes > 0 ? '<p class="meta">De antes de este evento hay ' + antes
          + ' guardadas, que no cuentan para el ranking.</p>' : '')
      + '</div>';
  }
  function cargarObjetos() { api('/admin/objetos?tipo=calabaza').then(pintarObjetos).catch(function () {}); }
  function msgObjetos(texto, ok) {
    var m = document.getElementById('o_msg');
    m.style.display = 'block';
    m.style.color = ok ? '#4caf50' : '#f44336';
    m.style.borderLeftColor = ok ? '#4caf50' : '#f44336';
    m.textContent = (ok ? '✓ ' : '✗ ') + texto;
  }
  api('/admin/calles').then(function (r) {
    var e = document.getElementById('calles_estado');
    e.textContent = r.celdas > 0
      ? 'Mapa de calles cargado: ' + r.celdas.toLocaleString('es-ES') + ' puntos de calle repartidos por '
        + Math.round(r.celdas / 100).toLocaleString('es-ES') + ' km². Las calabazas pueden caer por cualquiera de ellos.'
      : 'Sin mapa de calles cargado: las calabazas solo pueden caer por donde ya ha corrido alguien.';
  }).catch(function () {});
  // Campaña de marca. Los campos se llaman igual que en el servidor sin el
  // "c_", así se rellenan y se leen en un bucle.
  var CAMPOS_CAMPANA = ['tipo', 'nombre', 'imagen', 'cartel', 'fechas', 'titulo', 'texto', 'premio', 'foto', 'normas', 'ciudad'];
  function verLogo(url) {
    document.getElementById('c_logo_previo').style.display = url ? '' : 'none';
    if (url) document.getElementById('c_logo_img').src = url;
  }
  function verFoto(url) {
    document.getElementById('c_foto_previo').style.display = url ? '' : 'none';
    if (url) document.getElementById('c_foto_img').src = url;
  }
  function msgCampana(t, ok) {
    var m = document.getElementById('c_msg');
    m.style.display = 'block';
    m.style.color = ok ? '#4caf50' : '#f44336';
    m.style.borderLeftColor = ok ? '#4caf50' : '#f44336';
    m.textContent = t;
  }
  // La lista va en desplegables, primero las encendidas. El formulario es uno
  // solo: se mete dentro del desplegable que se abre.
  var retosPanel = [];
  var ORDEN_MODO = { todos: 0, prueba: 1, apagado: 2 };
  var TEXTO_MODO = { todos: 'ENCENDIDA', prueba: 'EN PRUEBA', apagado: 'APAGADA' };
  function cuandoAcabo(iso) {
    return new Date(iso).toLocaleString('es-ES', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  }
  // Un reto terminado sale en «Finalizados» de la app 7 días (retosPara).
  var SIETE_DIAS_MS = 7 * 24 * 3600 * 1000;
  function yaNoSale(iso) {
    return Date.now() - new Date(iso).getTime() > SIETE_DIAS_MS;
  }
  function fechaLocal(d) {
    var dos = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + dos(d.getMonth() + 1) + '-' + dos(d.getDate()) + 'T' + dos(d.getHours()) + ':' + dos(d.getMinutes());
  }
  function rellenarCampana(r, conservarFechas) {
    var c = r.campana || {};
    CAMPOS_CAMPANA.forEach(function (k) { document.getElementById('c_' + k).value = c[k] || ''; });
    // El identificador es el que llevan sus logos y sus apuntados: no se cambia.
    document.getElementById('c_tipo').readOnly = !!c.tipo;
    document.getElementById('c_archivo').value = '';
    document.getElementById('c_ganan').value = r.ganan || c.ganan || 3;
    // Terminado: cuándo y quién ha ganado, lo mismo que ve la gente en la app.
    var fin = document.getElementById('c_final');
    fin.style.display = r.finalizado ? 'block' : 'none';
    if (r.finalizado) {
      var gana = r.ganadores || [];
      fin.textContent = 'Este reto terminó el ' + cuandoAcabo(r.fin) + '. '
        + (gana.length
          ? (gana.length === 1 ? 'Ganador: ' : 'Ganadores: ') + gana.map(function (g, i) {
              return (i + 1) + '.º ' + g.name + ' (' + g.cuantos + ')'; }).join(' · ') + '.'
          : 'Sin ganadores: nadie cogió ningún logo.')
        + (yaNoSale(r.fin)
          ? ' Ya no sale en la app: han pasado 7 días desde que terminó.'
          : ' En la app sale en Finalizados hasta el ' + cuandoAcabo(new Date(new Date(r.fin).getTime() + SIETE_DIAS_MS).toISOString()) + '.')
        + ' Si siembras más logos con otra fecha, vuelve a empezar de cero.';
    }
    var zonas = c.zonas && c.zonas.length ? c.zonas : (c.lugar ? [{ lugar: c.lugar }] : []);
    document.getElementById('c_lugar').innerHTML = zonas.length
      ? 'Se planta en:' + zonas.map(function (z) { return '<br>&middot; ' + esc(z.lugar); }).join('') : '';
    // Los fijos, con su punto en Google Maps para mirar que cae en la acera buena.
    var fijos = c.fijos || [];
    document.getElementById('c_fijos').value = fijos.map(function (f) { return f.direccion; }).join('\\n');
    document.getElementById('c_fijos_donde').innerHTML = fijos.length
      ? 'Logos fijos (pulsa para verlo en el mapa):' + fijos.map(function (f) {
          return '<br>&middot; <a href="https://www.google.com/maps?q=' + Number(f.lat) + ',' + Number(f.lon)
            + '" target="_blank" rel="noopener" style="color:var(--naranja)">' + esc(f.lugar) + '</a>';
        }).join('') : '';
    verLogo(c.imagen);
    verFoto(c.foto);
    document.getElementById('c_foto_archivo').value = '';
    document.getElementById('c_modo').value = r.modo || 'apagado';
    document.getElementById('c_probadores').value = r.corredor || 'Ibanto';
    verProbadores();
    // Si ya hay logos puestos, «Hasta» sale con SU fecha: el ranking del reto
    // solo cuenta los de la fecha de fin más alta, y sembrar más con otra
    // dejaría fuera todo lo cogido hasta ahora.
    var notaHasta = document.getElementById('c_hasta_nota');
    notaHasta.textContent = r.hasta && r.libres > 0
      ? 'Ya hay logos hasta esa fecha. Si siembras más, déjala igual: con otra, el ranking del reto empieza de cero.' : '';
    if (!conservarFechas) {
      document.getElementById('c_desde').value = fechaLocal(new Date());
      document.getElementById('c_hasta').value = r.hasta && r.libres > 0
        ? fechaLocal(new Date(r.hasta))
        : fechaLocal(new Date(Date.now() + 7 * 24 * 3600 * 1000));
    }
    document.getElementById('c_eliminar').style.display = c.tipo ? '' : 'none';
    document.getElementById('c_quitar').style.display = c.tipo ? '' : 'none';
    document.getElementById('c_msg').style.display = 'none';
  }
  // Desplegable de grupos: elegir uno lo añade a «Quién la prueba» (sin escribirlo).
  function cargarSelGrupos() {
    api('/admin/grupos').then(function (r) {
      var gs = r.grupos || [];
      document.getElementById('c_grupo_sel').innerHTML = gs.length === 0
        ? '<option value="">(todavía no hay grupos: se crean en la pestaña Gente)</option>'
        : '<option value="">+ Añadir un grupo…</option>' + gs.map(function (g) {
          return '<option value="' + esc(g.grupo) + '">' + esc(g.grupo) + ' (' + g.miembros.length + ')</option>';
        }).join('');
    }).catch(function () {});
  }
  document.getElementById('c_grupo_sel').addEventListener('change', function (ev) {
    var g = ev.target.value;
    if (!g) return;
    var campo = document.getElementById('c_probadores');
    var ya = campo.value.split(',').map(function (x) { return x.trim().toLowerCase(); });
    if (ya.indexOf('grupo ' + g.toLowerCase()) < 0 && ya.indexOf('grupo:' + g.toLowerCase()) < 0) {
      campo.value = (campo.value.trim() ? campo.value.trim().replace(/,\\s*$/, '') + ', ' : '') + 'grupo ' + g;
    }
    ev.target.value = '';
  });
  cargarSelGrupos();
  // Al entrar en Campañas se vuelve a pedir la lista: así salen los grupos creados hace un momento en Gente.
  document.querySelector('[data-pestana="campanas"]').addEventListener('click', cargarSelGrupos);
  function verProbadores() {
    cargarSelGrupos();
    document.getElementById('c_probadores_campo').style.display =
      document.getElementById('c_modo').value === 'prueba' ? '' : 'none';
  }
  document.getElementById('c_modo').addEventListener('change', verProbadores);
  function abrirCampana(detalle, r, conservarFechas) {
    [].forEach.call(document.querySelectorAll('#c_lista details'), function (d) {
      if (d !== detalle) d.open = false;
    });
    detalle.appendChild(document.getElementById('fc'));
    rellenarCampana(r, conservarFechas);
  }
  function filaCampana(r) {
    var c = r.campana || {};
    var d = document.createElement('details');
    d.className = 'caja';
    d.dataset.tipo = c.tipo || '';
    d.innerHTML = '<summary>'
      + (c.imagen ? '<img src="' + esc(c.imagen) + '" alt="">' : '')
      + '<span><b>' + esc(c.nombre || 'Nueva campaña') + '</b>'
      + (c.tipo ? '<br><span class="c_cifras">' + esc(c.ciudad) + ' · ' + r.apuntados + (r.apuntados === 1 ? ' apuntado · ' : ' apuntados · ')
        + r.libres + ' logos en el mapa · ' + r.cogidos + ' cogidos'
        + (r.finalizado ? ' · <b>FINALIZADO</b> el ' + esc(cuandoAcabo(r.fin))
          + (yaNoSale(r.fin) ? ' · ya no sale en la app' : '') : '') + '</span>' : '') + '</span>'
      + (c.tipo ? '<span class="c_estado ' + r.modo + '">' + TEXTO_MODO[r.modo] + '</span>' : '')
      + '</summary>';
    // El aviso se escribe nada más repintar y el toggle llega después: sin esta
    // marca, abrir el desplegable borraría el «✓ Guardada» recién puesto.
    d.addEventListener('toggle', function () {
      if (!d.open) { delete d.dataset.yaAbierto; return; }
      if (!d.dataset.yaAbierto) abrirCampana(d, r);
    });
    return d;
  }
  function pintarLista(abrir) {
    var lista = document.getElementById('c_lista');
    document.getElementById('c_guardado').appendChild(document.getElementById('fc'));
    lista.innerHTML = '';
    retosPanel.slice().sort(function (a, b) { return ORDEN_MODO[a.modo] - ORDEN_MODO[b.modo]; })
      .forEach(function (r) {
        var d = filaCampana(r);
        lista.appendChild(d);
        if (abrir && r.campana.tipo === abrir) {
          d.dataset.yaAbierto = '1';
          abrirCampana(d, r, true);
          d.open = true;
        }
      });
  }
  function cargarCampanasPanel(abrir) {
    return api('/admin/campanas').then(function (r) {
      retosPanel = r.retos;
      pintarLista(abrir);
    });
  }
  cargarCampanasPanel().catch(function () {});
  document.getElementById('c_nueva').addEventListener('click', function () {
    var lista = document.getElementById('c_lista');
    var ya = lista.querySelector('details[data-tipo=""]');
    var d = ya || filaCampana({ modo: 'apagado' });
    if (!ya) lista.insertBefore(d, lista.firstChild);
    d.open = true;
  });
  // Guarda lo que hay escrito en el formulario. También antes de sembrar: la
  // siembra va a la ciudad GUARDADA, y si no, al cambiar la ciudad y darle a
  // sembrar los logos seguían cayendo en la de antes.
  function guardarCampana() {
    var cuerpo = { modo: document.getElementById('c_modo').value, corredores: val('c_probadores') };
    CAMPOS_CAMPANA.forEach(function (k) { cuerpo[k] = val('c_' + k); });
    cuerpo.ganan = val('c_ganan');
    cuerpo.fijos = document.getElementById('c_fijos').value;
    if (cuerpo.modo === 'todos' && !confirm('¿Encender la campaña? La verá todo el mundo en Retos. Los logos se plantan en ' + cuerpo.ciudad + '.')) return null;
    return api('/admin/campana', { method: 'POST', body: JSON.stringify(cuerpo) });
  }
  document.getElementById('c_guardar').addEventListener('click', function () {
    var guardando = guardarCampana();
    if (!guardando) return;
    guardando.then(function (r) {
      return cargarCampanasPanel(r.campana.tipo).then(function () {
        msgCampana(r.modo === 'todos' ? '✓ Guardada y encendida: la ve todo el mundo. Logos en ' + r.campana.ciudad + '.'
          : (r.modo === 'prueba' ? '✓ Guardada en prueba. Solo la ven: ' + r.corredor + '.' : '✓ Guardada, apagada.'), true);
      });
    }).catch(function (e) { msgCampana('✗ ' + e.message, false); });
  });
  document.getElementById('c_archivo').addEventListener('change', function (ev) {
    var f = ev.target.files && ev.target.files[0];
    if (!f) return;
    if (!val('c_tipo')) { msgCampana('✗ Pon primero el identificador', false); ev.target.value = ''; return; }
    var lector = new FileReader();
    lector.onload = function () {
      msgCampana('Subiendo el logo...', true);
      api('/admin/campana/logo', { method: 'POST', body: JSON.stringify({
        tipo: val('c_tipo'), imagen: lector.result,
      }) }).then(function (r) {
        document.getElementById('c_imagen').value = r.url;
        verLogo(r.url);
        msgCampana('✓ Logo subido (' + r.kb + ' KB). Ahora pulsa «Guardar la campaña».', true);
      }).catch(function (e) { msgCampana('✗ ' + e.message, false); });
    };
    lector.readAsDataURL(f);
  });
  document.getElementById('c_foto_archivo').addEventListener('change', function (ev) {
    var f = ev.target.files && ev.target.files[0];
    if (!f) return;
    if (!val('c_tipo')) { msgCampana('✗ Pon primero el identificador', false); ev.target.value = ''; return; }
    var lector = new FileReader();
    lector.onload = function () {
      msgCampana('Subiendo la foto...', true);
      api('/admin/campana/foto', { method: 'POST', body: JSON.stringify({
        tipo: val('c_tipo'), imagen: lector.result,
      }) }).then(function (r) {
        document.getElementById('c_foto').value = r.url;
        verFoto(r.url);
        msgCampana('✓ Foto subida (' + r.kb + ' KB). Ahora pulsa «Guardar la campaña».', true);
      }).catch(function (e) { msgCampana('✗ ' + e.message, false); });
    };
    lector.readAsDataURL(f);
  });
  // ── Pestaña Dobles ──
  function msgDobles(t, ok) {
    var m = document.getElementById('d_msg');
    m.style.display = 'block';
    m.style.color = ok ? '#4caf50' : '#f44336';
    m.style.borderLeftColor = ok ? '#4caf50' : '#f44336';
    m.textContent = t;
  }
  function verDoble(url) {
    document.getElementById('d_previo').style.display = url ? '' : 'none';
    if (url) document.getElementById('d_img').src = url;
  }
  function campanaDobles() {
    var tipo = document.getElementById('d_tipo').value;
    return retosPanel.filter(function (x) { return x.campana.tipo === tipo; })[0];
  }
  // Rellena el formulario con lo guardado de la campaña elegida.
  function cargarDobles() {
    var r = campanaDobles();
    var d = r && r.campana.dobles;
    document.getElementById('d_pct').value = d ? d.porcentaje : 10;
    document.getElementById('d_imagen').value = d && d.imagen ? d.imagen : '';
    verDoble(d && d.imagen ? d.imagen : '');
    document.getElementById('d_cartel').value = d && d.cartel ? d.cartel : '';
    document.getElementById('d_cuenta').textContent = '';
  }
  function pintarDobles() {
    var sel = document.getElementById('d_tipo');
    var antes = sel.value;
    sel.innerHTML = '';
    retosPanel.forEach(function (r) {
      var o = document.createElement('option');
      o.value = r.campana.tipo;
      o.textContent = r.campana.nombre + ' (' + r.campana.tipo + ')';
      sel.appendChild(o);
    });
    if (antes) sel.value = antes;
    cargarDobles();
  }
  document.querySelector('[data-pestana="dobles"]').addEventListener('click', function () {
    cargarCampanasPanel().then(pintarDobles).catch(function () {});
  });
  document.getElementById('d_tipo').addEventListener('change', cargarDobles);
  document.getElementById('d_quitar').addEventListener('click', function () {
    document.getElementById('d_imagen').value = '';
    verDoble('');
  });
  document.getElementById('d_archivo').addEventListener('change', function (ev) {
    var f = ev.target.files && ev.target.files[0];
    if (!f) return;
    var tipo = document.getElementById('d_tipo').value;
    if (!tipo) { msgDobles('✗ No hay ninguna campaña', false); ev.target.value = ''; return; }
    var lector = new FileReader();
    lector.onload = function () {
      msgDobles('Subiendo el dibujo...', true);
      // Se guarda como el logo normal, con el identificador acabado en -x2.
      api('/admin/campana/logo', { method: 'POST', body: JSON.stringify({
        tipo: tipo + '-x2', imagen: lector.result,
      }) }).then(function (r) {
        document.getElementById('d_imagen').value = r.url;
        verDoble(r.url);
        msgDobles('✓ Dibujo subido (' + r.kb + ' KB). Ahora pulsa «Guardar los dobles».', true);
      }).catch(function (e) { msgDobles('✗ ' + e.message, false); });
    };
    lector.readAsDataURL(f);
  });
  document.getElementById('d_guardar').addEventListener('click', function () {
    var tipo = document.getElementById('d_tipo').value;
    if (!tipo) { msgDobles('✗ No hay ninguna campaña', false); return; }
    api('/admin/campana/dobles', { method: 'POST', body: JSON.stringify({
      tipo: tipo, porcentaje: val('d_pct'), imagen: document.getElementById('d_imagen').value,
      cartel: val('d_cartel'),
    }) }).then(function (r) {
      document.getElementById('d_cuenta').textContent = 'Ahora mismo hay ' + r.enElMapa
        + ' logos dobles sin coger en el mapa y ' + r.cogidos + ' cogidos.';
      return cargarCampanasPanel().then(function () {
        msgDobles('✓ Guardado: ' + r.dobles.porcentaje + ' % de dobles'
          + (r.dobles.imagen ? ', con dibujo propio.' : ', sin dibujo propio (se ven como los demás).'), true);
      });
    }).catch(function (e) { msgDobles('✗ ' + e.message, false); });
  });
  document.getElementById('rg_archivo').addEventListener('change', function (ev) {
    var f = ev.target.files && ev.target.files[0];
    var msg = document.getElementById('rg_msg');
    if (!f) return;
    msg.style.color = '#aaa'; msg.textContent = 'Subiendo el GIF...';
    var lector = new FileReader();
    lector.onload = function () {
      api('/admin/retos/gif', { method: 'POST', body: JSON.stringify({ imagen: lector.result }) })
        .then(function (r) {
          msg.style.color = '#4caf50';
          msg.textContent = '✓ GIF subido (' + r.kb + ' KB). Ya lo ven las apps nuevas.';
        }).catch(function (e) { msg.style.color = '#f44336'; msg.textContent = '✗ ' + e.message; });
    };
    lector.readAsDataURL(f);
  });
  document.getElementById('c_foto_quitar').addEventListener('click', function () {
    document.getElementById('c_foto').value = '';
    verFoto('');
    msgCampana('Foto quitada. Pulsa «Guardar la campaña».', true);
  });
  document.getElementById('c_sembrar').addEventListener('click', function () {
    var tipo = val('c_tipo');
    if (!tipo) { msgCampana('✗ Falta el identificador', false); return; }
    var antes = retosPanel.filter(function (x) { return x.campana.tipo === tipo; })[0];
    var guardando = guardarCampana();
    if (!guardando) return;
    var b = document.getElementById('c_sembrar');
    b.disabled = true;
    msgCampana('Sembrando... (no toques nada)', true);
    guardando.then(function (g) {
      return api('/admin/objetos', { method: 'POST', body: JSON.stringify({
        tipo: g.campana.tipo, fuente: 'calles', enCampana: true, todos: false,
        cuantos: Number(document.getElementById('c_cuantos').value),
        puntos: Number(document.getElementById('c_puntos').value),
        desde: horaServidor('c_desde'), hasta: horaServidor('c_hasta'),
      }) }).then(function (r) {
        return cargarCampanasPanel(g.campana.tipo).then(function () {
          b.disabled = false;
          if (!r.puestas && !r.fijos) { msgCampana('✗ No ha cabido ningún logo' + (r.donde || '') + '. Allí no hay calles cargadas ni nadie ha corrido.', false); return; }
          // Los de la ciudad anterior no se tocan solos: los quita el botón.
          var cambio = antes && antes.libres > 0 && antes.campana.ciudad !== g.campana.ciudad;
          var vacias = r.vacias && r.vacias.length
            ? '. En ' + r.vacias.join(', ') + ' no ha cabido ninguno: no hay calles cargadas ni nadie ha corrido. Hay que cargar sus calles.' : '';
          msgCampana('✓ Sembrados ' + r.puestas + ' logos de ' + r.puntos + ' puntos' + (r.donde || '')
            + (r.fijos ? ', y ' + r.fijos + (r.fijos === 1 ? ' fijo en su sitio' : ' fijos en su sitio') : '') + vacias
            + (cambio ? '. Ojo: siguen los ' + antes.libres + ' de ' + antes.campana.ciudad + '.' : ''), true);
        });
      });
    }).catch(function (e) { b.disabled = false; msgCampana('✗ ' + e.message, false); });
  });
  document.getElementById('c_quitar').addEventListener('click', function () {
    var tipo = val('c_tipo');
    if (!tipo || !confirm('¿Quitar del mapa los logos de ' + tipo + ' sin coger? Los ya cogidos se quedan.')) return;
    api('/admin/objetos?tipo=' + encodeURIComponent(tipo), { method: 'DELETE' }).then(function (r) {
      return cargarCampanasPanel(tipo).then(function () { msgCampana('✓ Quitados ' + r.quitadas + ' logos.', true); });
    }).catch(function (e) { msgCampana('✗ ' + e.message, false); });
  });
  document.getElementById('c_eliminar').addEventListener('click', function () {
    var tipo = val('c_tipo');
    if (!tipo || !confirm('¿Eliminar la campaña ' + tipo + '? Se borran el reto, sus apuntados, su logo y los logos sin coger del mapa. No se puede deshacer.')) return;
    api('/admin/campana?tipo=' + encodeURIComponent(tipo), { method: 'DELETE' }).then(function () {
      return cargarCampanasPanel();
    }).catch(function (e) { msgCampana('✗ ' + e.message, false); });
  });

  // ── Vaciles desde el panel (§9-sexies): la lista y un formulario único ──
  var vacilesPanel = [];
  function msgVaciles(t, ok) {
    var m = document.getElementById('v_msg');
    m.style.display = 'block';
    m.style.color = ok ? '#4caf50' : '#f44336';
    m.style.borderLeftColor = ok ? '#4caf50' : '#f44336';
    m.textContent = t;
  }
  function estadoVacile(modo) {
    if (modo === 'si') return 'ENCENDIDA';
    if (modo === 'no') return 'APAGADA';
    return 'EN PRUEBA: ' + modo.slice('prueba:'.length);
  }
  function msgLista(t, ok) {
    var m = document.getElementById('v_msg_lista');
    m.style.display = 'block';
    m.style.color = ok ? '#4caf50' : '#f44336';
    m.style.borderLeftColor = ok ? '#4caf50' : '#f44336';
    m.textContent = t;
  }
  function botonInterruptor(encendida, atributo) {
    return '<button class="inter ' + (encendida ? 'apaga' : 'enciende') + '" type="button" ' + atributo + '>'
      + (encendida ? 'Apagar' : 'Encender') + '</button>';
  }
  // Lo que se ve con la pestaña cerrada: nombre, cuántos mensajes, estado y el botón.
  function cabeceraVacile(p) {
    var cuenta = p.tipo === 'imagen'
      ? p.mensajes.length + (p.mensajes.length === 1 ? ' pareja de carteles' : ' parejas de carteles')
      : p.mensajes.length + (p.mensajes.length === 1 ? ' mensaje' : ' mensajes')
        + (p.respuestas.length ? ' y ' + p.respuestas.length + (p.respuestas.length === 1 ? ' respuesta' : ' respuestas') : '');
    return '<span class="vnom"><b>' + esc(p.nombre) + '</b><br><span class="c_cifras">' + cuenta + '</span></span>'
      + '<span class="vestado" style="color:' + (p.modo === 'si' ? '#4caf50' : (p.modo === 'no' ? '#888' : '#f59e0b')) + '">'
      + esc(estadoVacile(p.modo)) + '</span>'
      + botonInterruptor(p.modo === 'si', 'data-vacile-inter="' + p.id + '"');
  }
  // Un solo formulario para todas: se mueve dentro de la pestaña que se abre.
  function abrirDentro(d) {
    [].forEach.call(document.querySelectorAll('#v_lista details'), function (o) { if (o !== d) o.open = false; });
    d.appendChild(document.getElementById('fv'));
    abrirVacile(vacilesPanel.filter(function (x) { return String(x.id) === d.dataset.id; })[0] || null);
  }
  function filaVacile(p) {
    var d = document.createElement('details');
    d.className = 'vpest';
    d.dataset.id = p ? String(p.id) : '';
    d.innerHTML = '<summary class="vcab">' + (p ? cabeceraVacile(p) : '<span class="vnom"><b>Nueva pestaña</b></span>') + '</summary>';
    // Al repintar tras guardar, la pestaña se abre por código y escribe su
    // aviso: sin esta marca, el toggle que llega después volvería a abrirla y
    // borraría el «✓ Guardada» recién puesto.
    d.addEventListener('toggle', function () {
      if (!d.open) { delete d.dataset.yaAbierto; return; }
      if (!d.dataset.yaAbierto) abrirDentro(d);
    });
    return d;
  }
  function pintarVaciles(abrir) {
    var lista = document.getElementById('v_lista');
    // El formulario se aparca antes de vaciar la lista, o se iría con ella.
    document.getElementById('v_guardado').appendChild(document.getElementById('fv'));
    lista.innerHTML = '';
    if (!vacilesPanel.length) { lista.innerHTML = '<p class="nota">Todavía no hay ninguna pestaña. Pulsa «Nueva pestaña».</p>'; return; }
    vacilesPanel.forEach(function (p) {
      var d = filaVacile(p);
      lista.appendChild(d);
      if (abrir !== undefined && abrir !== null && String(p.id) === String(abrir)) {
        d.dataset.yaAbierto = '1';
        abrirDentro(d);
        d.open = true;
      }
    });
  }
  // El botón de la cabecera: enciende para todo el mundo o apaga. «En prueba» se
  // elige dentro, en el desplegable.
  function cambiarInterruptor(p, boton) {
    var quiere = p.modo === 'si' ? 'apagado' : 'todos';
    if (quiere === 'todos' && !confirm('¿Encender la pestaña «' + p.nombre + '» para TODO el mundo?')) return;
    boton.disabled = true;
    api('/admin/vaciles/modo', { method: 'POST', body: JSON.stringify({ id: p.id, modo: quiere, corredores: '' }) }).then(function (r) {
      p.modo = r.modo;
      var d = document.querySelector('#v_lista details[data-id="' + p.id + '"]');
      if (d) {
        d.querySelector('summary').innerHTML = cabeceraVacile(p);
        if (d.contains(document.getElementById('fv')) && val('v_id') === String(p.id)) ponerModoVacile(p);
      }
      msgLista(quiere === 'todos'
        ? '✓ «' + p.nombre + '» encendida para todo el mundo: sale al abrir el selector.'
        : '✓ «' + p.nombre + '» apagada: ya no sale en el selector.', true);
    }).catch(function (e) { boton.disabled = false; msgLista('✗ ' + e.message, false); });
  }
  var SALTO = String.fromCharCode(10);
  function pintarParejas(p) {
    var caja = document.getElementById('v_parejas');
    if (!p || p.tipo !== 'imagen' || !p.mensajes.length) {
      caja.innerHTML = '<p class="nota">Todavía no hay carteles en esta pestaña.</p>';
      return;
    }
    caja.innerHTML = p.mensajes.map(function (m, i) {
      var r = p.respuestas[i];
      var mini = function (x) { return x && x.miniatura ? '<img src="' + esc(x.miniatura) + '" style="width:36px;height:64px;object-fit:contain;background:#000;border-radius:4px">' : ''; };
      return '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:6px 0;border-bottom:1px solid #222">'
        + mini(m) + mini(r) + '<b>' + esc(m.texto) + '</b><span style="color:#888">'
        + (m.imagen ? 'provocación' : 'SIN provocación') + (r && r.imagen ? ' y respuesta' : ' y SIN respuesta') + '</span>'
        + '<button class="mini" type="button" data-pareja="' + esc(m.texto) + '">Quitar</button></div>';
    }).join('');
  }
  // El interruptor del formulario según la pestaña (también lo usa el botón de la cabecera).
  function ponerModoVacile(p) {
    var modo = !p || p.modo === 'no' ? 'apagado' : (p.modo === 'si' ? 'todos' : 'prueba');
    document.getElementById('v_modo').value = modo;
    document.getElementById('v_probadores').value = p && p.modo.indexOf('prueba:') === 0 ? p.modo.slice('prueba:'.length) : '';
    document.getElementById('v_probadores_campo').style.display = modo === 'prueba' ? '' : 'none';
  }
  function abrirVacile(p) {
    var tipo = p && p.tipo === 'imagen' ? 'imagen' : 'texto';
    // display y no el atributo hidden: la clase .form (display:grid) le gana
    // al hidden del navegador y el formulario se veía siempre.
    document.getElementById('fv').style.display = '';
    document.getElementById('v_id').value = p ? p.id : '';
    document.getElementById('v_nombre').value = p ? p.nombre : '';
    document.getElementById('v_tipo').value = tipo;
    // El tipo se decide al crearla: cambiarlo después dejaría los mensajes de
    // un tipo colgando en una pestaña del otro.
    document.getElementById('v_tipo').disabled = !!p;
    document.getElementById('v_zona_texto').style.display = tipo === 'texto' ? '' : 'none';
    document.getElementById('v_zona_imagen').style.display = tipo === 'imagen' ? '' : 'none';
    document.getElementById('v_mensajes').value = p && tipo === 'texto' ? p.mensajes.map(function (m) { return m.texto; }).join(SALTO) : '';
    document.getElementById('v_respuestas').value = p && tipo === 'texto' ? p.respuestas.map(function (m) { return m.texto; }).join(SALTO) : '';
    document.getElementById('v_archivos').value = '';
    pintarParejas(p);
    document.getElementById('v_orden').value = p ? p.orden : (vacilesPanel.length ? vacilesPanel[vacilesPanel.length - 1].orden + 1 : 0);
    ponerModoVacile(p);
    document.getElementById('v_eliminar').style.display = p ? '' : 'none';
    document.getElementById('v_msg').style.display = 'none';
  }
  function cargarVaciles(abrir) {
    return api('/admin/vaciles').then(function (r) {
      vacilesPanel = r.pestanas || [];
      pintarVaciles(abrir);
      pintarDibujada((r.dibujadas || {}).halloween);
    });
  }
  // La pestaña de Halloween, dibujada dentro de la app: su interruptor va aquí
  // con las demás (apps 1.11.15 o más nuevas). Clásicos no se apaga.
  var vhModo = 'apagado';
  function pintarDibujada(h) {
    h = h || { modo: 'apagado', corredores: '' };
    vhModo = h.modo;
    var valor = h.modo === 'todos' ? 'si' : (h.modo === 'prueba' ? 'prueba:' + (h.corredores || '') : 'no');
    var e = document.getElementById('vh_estado');
    e.textContent = estadoVacile(valor);
    e.style.color = h.modo === 'todos' ? '#4caf50' : (h.modo === 'apagado' ? '#888' : '#f59e0b');
    var b = document.getElementById('vh_inter');
    b.disabled = false;
    b.textContent = h.modo === 'todos' ? 'Apagar' : 'Encender';
    b.className = 'inter ' + (h.modo === 'todos' ? 'apaga' : 'enciende');
    document.getElementById('vh_modo').value = h.modo;
    document.getElementById('vh_probadores').value = h.corredores || '';
    document.getElementById('vh_probadores').style.display = h.modo === 'prueba' ? '' : 'none';
  }
  document.getElementById('vh_modo').addEventListener('change', function (ev) {
    document.getElementById('vh_probadores').style.display = ev.target.value === 'prueba' ? '' : 'none';
  });
  // Lo usan el botón de la cabecera (el aviso sale arriba) y el Guardar de dentro (sale dentro).
  function guardarDibujada(modo, corredores, decir) {
    decir('Un momento…', null);
    return api('/admin/vaciles/dibujada', { method: 'POST', body: JSON.stringify({
      clave: 'halloween', modo: modo, corredores: corredores,
    }) }).then(function (r) {
      pintarDibujada(r);
      decir(r.modo === 'todos'
        ? '✓ Halloween encendida para todos: sale en el selector (apps 1.11.15 o más nuevas).'
        : (r.modo === 'prueba' ? '✓ Solo la ven ' + r.corredores + '.' : '✓ Apagada: la pestaña Halloween no sale en el selector.'), true);
    }).catch(function (e) {
      document.getElementById('vh_inter').disabled = false;
      decir('✗ ' + e.message, false);
    });
  }
  document.getElementById('vh_guardar').addEventListener('click', function () {
    var modo = document.getElementById('vh_modo').value;
    if (modo === 'todos' && !confirm('¿Encender la pestaña HALLOWEEN para TODO el mundo?')) return;
    var m = document.getElementById('vh_msg');
    guardarDibujada(modo, val('vh_probadores'), function (t, ok) {
      m.style.display = 'block';
      m.style.color = ok === null ? '#bbb' : (ok ? '#4caf50' : '#f44336');
      m.style.borderLeftColor = ok === null ? '#555' : (ok ? '#4caf50' : '#f44336');
      m.textContent = t;
    });
  });
  document.getElementById('vh_inter').addEventListener('click', function (ev) {
    ev.preventDefault();
    ev.stopPropagation();
    var quiere = vhModo === 'todos' ? 'apagado' : 'todos';
    if (quiere === 'todos' && !confirm('¿Encender la pestaña HALLOWEEN para TODO el mundo?')) return;
    ev.currentTarget.disabled = true;
    guardarDibujada(quiere, '', function (t, ok) { if (ok === null) msgLista(t, true); else msgLista(t, ok); });
  });
  cargarVaciles().catch(function (e) {
    document.getElementById('v_lista').innerHTML = '<p class="nota">No se han podido cargar: ' + esc(e.message) + '</p>';
  });
  document.getElementById('v_lista').addEventListener('click', function (ev) {
    var b = ev.target.closest ? ev.target.closest('button[data-vacile-inter]') : null;
    if (!b) return;
    // Que no abra ni cierre el desplegable: es solo el botón.
    ev.preventDefault();
    ev.stopPropagation();
    var p = vacilesPanel.filter(function (x) { return String(x.id) === b.getAttribute('data-vacile-inter'); })[0];
    if (p) cambiarInterruptor(p, b);
  });
  document.getElementById('v_nueva').addEventListener('click', function () {
    var lista = document.getElementById('v_lista');
    var ya = lista.querySelector('details[data-id=""]');
    var d = ya || filaVacile(null);
    if (!ya) {
      if (!vacilesPanel.length) lista.innerHTML = '';
      lista.appendChild(d);
    }
    d.open = true;
  });
  document.getElementById('v_tipo').addEventListener('change', function (ev) {
    document.getElementById('v_zona_texto').style.display = ev.target.value === 'texto' ? '' : 'none';
    document.getElementById('v_zona_imagen').style.display = ev.target.value === 'imagen' ? '' : 'none';
  });
  document.getElementById('v_modo').addEventListener('change', function (ev) {
    document.getElementById('v_probadores_campo').style.display = ev.target.value === 'prueba' ? '' : 'none';
  });
  // El nombre de un cartel: 03_01_PROVOCACION_sombra_azul.png o 03_RESPUESTA_azul.png
  // (la misma expresión que parteDeCartel en services/vaciles.ts).
  function parteDeCartel(archivo) {
    var m = /^(\\d+)(?:[_-]0?[12])?[_-](PROVOCACION|RESPUESTA)[_-](.+)\\.png$/i.exec(archivo.trim());
    if (!m) return null;
    return { numero: Number(m[1]), cual: m[2].toUpperCase() === 'PROVOCACION' ? 'provocacion' : 'respuesta',
      nombre: m[3].replace(/[_-]+/g, ' ').trim() };
  }
  // Empareja los archivos elegidos por su número; el nombre lo da la provocación.
  function parejasDeArchivos(archivos) {
    var porNumero = {};
    var sueltos = [];
    [].forEach.call(archivos, function (f) {
      var p = parteDeCartel(f.name);
      if (!p) { sueltos.push(f.name); return; }
      porNumero[p.numero] = porNumero[p.numero] || { numero: p.numero };
      porNumero[p.numero][p.cual] = f;
      if (p.cual === 'provocacion' || !porNumero[p.numero].nombre) porNumero[p.numero].nombre = p.nombre;
    });
    var todas = Object.keys(porNumero).map(function (k) { return porNumero[k]; }).sort(function (a, b) { return a.numero - b.numero; });
    return {
      parejas: todas.filter(function (p) { return p.provocacion && p.respuesta; }),
      incompletas: todas.filter(function (p) { return !p.provocacion || !p.respuesta; }).map(function (p) { return p.numero; }),
      sueltos: sueltos,
    };
  }
  function leerArchivo(f) {
    return new Promise(function (ok, mal) {
      var l = new FileReader();
      l.onload = function () { ok(l.result); };
      l.onerror = function () { mal(new Error('No se puede leer ' + f.name)); };
      l.readAsDataURL(f);
    });
  }
  function estadoGuardada(p) {
    return p.modo === 'si' ? 'ENCENDIDA para todo el mundo' : (p.modo === 'no' ? 'apagada' : 'en prueba, solo la ven ' + p.modo.slice('prueba:'.length));
  }
  document.getElementById('v_guardar').addEventListener('click', function () {
    var modo = document.getElementById('v_modo').value;
    if (modo === 'todos' && !confirm('¿Encender la pestaña «' + val('v_nombre') + '» para todo el mundo?')) return;
    var b = document.getElementById('v_guardar');
    var tipo = document.getElementById('v_tipo').value;
    var lote = tipo === 'imagen' ? parejasDeArchivos(document.getElementById('v_archivos').files) : { parejas: [], incompletas: [], sueltos: [] };
    b.disabled = true;
    api('/admin/vaciles', { method: 'POST', body: JSON.stringify({
      id: val('v_id') || null, nombre: val('v_nombre'), orden: Number(val('v_orden') || 0),
      modo: modo, corredores: val('v_probadores'), tipo: tipo,
      mensajes: document.getElementById('v_mensajes').value,
      respuestas: document.getElementById('v_respuestas').value,
    }) }).then(function (r) {
      var p = r.pestana;
      document.getElementById('v_id').value = p.id;
      var subidas = 0;
      // Las parejas, una detrás de otra: cada cartel pesa medio mega.
      var cola = lote.parejas.reduce(function (prom, pareja) {
        return prom.then(function () {
          msgVaciles('Subiendo ' + (subidas + 1) + ' de ' + lote.parejas.length + ': ' + pareja.nombre + '… (no toques nada)', true);
          return Promise.all([leerArchivo(pareja.provocacion), leerArchivo(pareja.respuesta)]).then(function (datos) {
            return api('/admin/vaciles/imagen', { method: 'POST', body: JSON.stringify({
              pestanaId: p.id, orden: pareja.numero, nombre: pareja.nombre, provocacion: datos[0], respuesta: datos[1],
            }) });
          }).then(function () { subidas++; });
        });
      }, Promise.resolve());
      return cola.then(function () { return cargarVaciles(p.id); }).then(function () {
        b.disabled = false;
        var ahora = vacilesPanel.filter(function (x) { return x.id === p.id; })[0] || p;
        abrirVacile(ahora);
        var cuantos = ahora.mensajes.length + (ahora.mensajes.length === 1 ? (tipo === 'imagen' ? ' pareja' : ' mensaje') : (tipo === 'imagen' ? ' parejas' : ' mensajes'));
        var aviso = '';
        if (tipo === 'imagen') {
          if (subidas) aviso += ' Subidas ' + subidas + ' ahora.';
          if (lote.incompletas.length) aviso += ' Sin pareja (falta la provocación o la respuesta): ' + lote.incompletas.join(', ') + '.';
          if (lote.sueltos.length) aviso += ' Nombres que no entiendo: ' + lote.sueltos.join(', ') + '.';
          if (!ahora.mensajes.length) aviso += ' Sin carteles no sale en la app.';
        }
        msgVaciles('✓ Guardada, ' + estadoGuardada(ahora) + ': ' + cuantos + '.' + aviso
          + (ahora.modo === 'si' ? ' Saldrá al abrir el selector de vaciles.' : ''), true);
      });
    }).catch(function (e) { b.disabled = false; msgVaciles('✗ ' + e.message, false); });
  });
  document.getElementById('v_parejas').addEventListener('click', function (ev) {
    var b = ev.target.closest ? ev.target.closest('button[data-pareja]') : null;
    if (!b) return;
    var nombre = b.getAttribute('data-pareja');
    var id = val('v_id');
    if (!id || !confirm('¿Quitar la pareja «' + nombre + '» de la pestaña? Los vaciles ya enviados con ella se siguen viendo.')) return;
    api('/admin/vaciles/quitar-pareja', { method: 'POST', body: JSON.stringify({ pestanaId: Number(id), nombre: nombre }) })
      .then(function () { return cargarVaciles(id); })
      .then(function () {
        var ahora = vacilesPanel.filter(function (x) { return String(x.id) === id; })[0];
        if (ahora) abrirVacile(ahora);
        msgVaciles('✓ Quitada la pareja «' + nombre + '».', true);
      })
      .catch(function (e) { msgVaciles('✗ ' + e.message, false); });
  });
  document.getElementById('v_eliminar').addEventListener('click', function () {
    var id = val('v_id');
    if (!id) return;
    if (!confirm('¿Eliminar la pestaña «' + val('v_nombre') + '»? Desaparece del selector; los vaciles ya enviados se siguen leyendo.')) return;
    api('/admin/vaciles/' + encodeURIComponent(id), { method: 'DELETE' }).then(function () {
      document.getElementById('fv').style.display = 'none';
      return cargarVaciles();
    }).catch(function (e) { msgVaciles('✗ ' + e.message, false); });
  });

  function pintarHalloween(r) {
    document.getElementById('hw_modo').value = r.modo || 'apagado';
    document.getElementById('hw_corredor').value = r.corredor || '';
    document.getElementById('hw_corredor').style.display = r.modo === 'prueba' ? '' : 'none';
  }
  api('/admin/ajustes').then(pintarHalloween).catch(function () {});
  document.getElementById('hw_modo').addEventListener('change', function (ev) {
    document.getElementById('hw_corredor').style.display = ev.target.value === 'prueba' ? '' : 'none';
  });
  document.getElementById('hw_guardar').addEventListener('click', function () {
    var modo = document.getElementById('hw_modo').value;
    if (modo === 'todos' && !confirm('¿Encender Halloween para TODO el mundo?')) return;
    var m = document.getElementById('hw_msg');
    m.style.display = 'block'; m.style.color = '#bbb'; m.style.borderLeftColor = '#555';
    m.textContent = 'Un momento…';
    api('/admin/ajustes', { method: 'POST', body: JSON.stringify({
      clave: 'halloween', modo: modo, corredor: val('hw_corredor'),
    }) }).then(function (r) {
      pintarHalloween(r);
      m.style.color = '#4caf50'; m.style.borderLeftColor = '#4caf50';
      m.textContent = r.modo === 'todos'
        ? '✓ Halloween encendido para todos. Lo verán al abrir la app o al volver a ella.'
        : (r.modo === 'prueba'
            ? '✓ Solo lo ve ' + r.corredor + '. Para el resto sigue sin existir.'
            : '✓ Apagado. Vuelve a salir el cartel de "prepárate" en Retos.');
    }).catch(function (e) {
      m.style.color = '#f44336'; m.style.borderLeftColor = '#f44336';
      m.textContent = '✗ ' + e.message;
    });
  });
  // Sembrar por todas las ciudades tarda entre 10 y 30 segundos: son 26 zonas
  // y por cada una hay que leer su territorio, buscar calles y comprobar la
  // separación. Durante ese rato el panel parece colgado, y el segundo clic
  // SIEMBRA OTRA VEZ — las calabazas no se reemplazan, se suman. Por eso los
  // dos botones se apagan mientras tanto y el cartel va diciendo el rato que
  // lleva, en vez de dejar al que mira pensando si ha pasado algo.
  var sembrando = false;
  var relojSiembra = null;
  function botonesSiembra(apagados) {
    document.getElementById('o_sembrar').disabled = apagados;
    document.getElementById('o_todos').disabled = apagados;
    document.getElementById('o_quitar').disabled = apagados;
  }
  function sembrarCalabazas(todas) {
    if (sembrando) return;
    sembrando = true;
    botonesSiembra(true);
    var cuerpo = {
      tipo: 'calabaza',
      fuente: document.getElementById('o_fuente').value,
      cerca: todas ? null : (val('o_cerca') || null),
      todos: !!todas,
      cuantos: Number(document.getElementById('o_cuantas').value),
      puntos: Number(document.getElementById('o_puntos').value),
      desde: horaServidor('o_desde'),
      hasta: horaServidor('o_hasta'),
    };
    var desdeCuando = Date.now();
    var base = todas ? 'Sembrando por todas las ciudades' : 'Sembrando';
    msgObjetos(base + '... (no toques nada)', true);
    relojSiembra = setInterval(function () {
      msgObjetos(base + '... ' + Math.round((Date.now() - desdeCuando) / 1000) + ' s (no toques nada)', true);
    }, 1000);
    function terminar() {
      sembrando = false;
      botonesSiembra(false);
      if (relojSiembra) { clearInterval(relojSiembra); relojSiembra = null; }
    }
    api('/admin/objetos', { method: 'POST', body: JSON.stringify(cuerpo) }).then(function (r) {
      terminar();
      msgObjetos('Sembradas ' + r.puestas + ' calabazas de ' + r.puntos + ' puntos y '
        + r.fantasmas + ' fantasmas alrededor' + (r.donde || '')
        + (r.puestas < r.pedidas ? ' · de las calabazas, el resto caía demasiado cerca de otra' : '')
        + (r.fantasmas === 0 ? ' · OJO: no cupo ningún fantasma, no hay calles alrededor' : ''), true);
      cargarObjetos();
    }).catch(function (e) { terminar(); msgObjetos(e.message, false); });
  }
  document.getElementById('o_sembrar').addEventListener('click', function () { sembrarCalabazas(false); });
  document.getElementById('o_todos').addEventListener('click', function () {
    var n = Number(document.getElementById('o_cuantas').value);
    if (!confirm('Se van a sembrar hasta ' + n + ' calabazas (con sus fantasmas) alrededor de CADA corredor con territorio: 26 zonas. Tarda entre 10 y 30 segundos y NO reemplaza las que ya hay, las suma. Seguimos?')) return;
    sembrarCalabazas(true);
  });
  document.getElementById('o_quitar').addEventListener('click', function () {
    if (!confirm('¿Quitar del mapa las calabazas y los fantasmas sin coger? Los ya cogidos se quedan.')) return;
    Promise.all([
      api('/admin/objetos?tipo=calabaza', { method: 'DELETE' }),
      api('/admin/objetos?tipo=zombi', { method: 'DELETE' }),
      api('/admin/objetos?tipo=fantasma', { method: 'DELETE' }),
    ]).then(function (rs) {
      msgObjetos('Quitadas ' + rs[0].quitadas + ' calabazas y ' + (rs[1].quitadas + rs[2].quitadas) + ' fantasmas.', true);
      cargarObjetos();
    }).catch(function (e) { msgObjetos(e.message, false); });
  });
  function msgRevision(texto, ok) {
    var m = document.getElementById('cr_msg');
    m.style.display = 'block';
    m.style.color = ok ? '#4caf50' : '#f44336';
    m.style.borderLeftColor = ok ? '#4caf50' : '#f44336';
    m.textContent = (ok ? '\u2713 ' : '\u2717 ') + texto;
  }
  document.getElementById('cr_crear').addEventListener('click', function () {
    var correo = val('cr_email');
    if (!confirm('Se va a crear (o reparar) la cuenta ' + correo + ' con la contrasena escrita. Seguimos?')) return;
    msgRevision('Un momento...', true);
    api('/admin/cuenta-revision', { method: 'POST', body: JSON.stringify({
      email: correo, password: document.getElementById('cr_pass').value,
      nombre: val('cr_nombre'), ciudad: val('cr_ciudad'),
    }) }).then(function (r) {
      msgRevision(r.creada
        ? 'Cuenta creada y verificada. Ya puede entrar quien revise.'
        : 'Ya existia: le he puesto la contrasena nueva y la he dejado verificada.', true);
    }).catch(function (e) { msgRevision(e.message, false); });
  });
  document.getElementById('cr_ver').addEventListener('click', function () {
    msgRevision('Mirando...', true);
    api('/admin/cuenta-revision?email=' + encodeURIComponent(val('cr_email'))).then(function (r) {
      if (!r.existe) { msgRevision('NO EXISTE. Apple no podria entrar: dale al boton de arriba.', false); return; }
      if (!r.puedeEntrar) {
        msgRevision('Existe pero NO puede entrar'
          + (r.tieneClave ? '' : ' (no tiene contrasena)')
          + (r.verificada ? '' : ' (sin verificar)') + '. Dale al boton de arriba.', false);
        return;
      }
      msgRevision('Viva y lista: entra como "' + r.nombre + '"'
        + (r.esAdmin ? ' OJO: tiene marca de administrador, veria el resumen' : '') + '.', !r.esAdmin);
    }).catch(function (e) { msgRevision(e.message, false); });
  });
  function administrador(dar) {
    var m = document.getElementById('ad_msg');
    m.style.display = 'block'; m.style.color = '#bbb'; m.style.borderLeftColor = '#555';
    m.textContent = 'Un momento…';
    api('/admin/administrador', {
      method: 'POST', body: JSON.stringify({ quien: val('ad_quien'), dar: dar }),
    }).then(function (r) {
      m.style.color = '#4caf50'; m.style.borderLeftColor = '#4caf50';
      m.textContent = '✓ ' + r.quienes.join(', ') + (dar ? ' ya es administrador.' : ' ya no lo es.');
      document.getElementById('fad').reset();
    }).catch(function (e) {
      m.style.color = '#f44336'; m.style.borderLeftColor = '#f44336';
      m.textContent = '✗ ' + e.message;
    });
  }
  document.getElementById('ad_dar').addEventListener('click', function () { administrador(true); });
  document.getElementById('ad_quitar').addEventListener('click', function () { administrador(false); });
  api('/admin/carreras').then(function (lista) {
    document.getElementById('rc_carrera').innerHTML = lista.map(function (c) {
      return '<option value="' + c.id + '">' + esc(c.nombre) + ' · ' + c.km + ' km · '
        + esc(c.cuando) + ' · ' + c.celdas + ' celdas</option>';
    }).join('');
    document.getElementById('rc_rellenar').disabled = false;
  }).catch(function () {});
  document.getElementById('rc_rellenar').addEventListener('click', function () {
    var sel = document.getElementById('rc_carrera');
    var texto = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text : '';
    if (!confirm('¿Devolverle el interior de esta carrera?\\n\\n' + texto)) return;
    var m = document.getElementById('rc_msg');
    m.style.display = 'block'; m.style.color = '#bbb'; m.style.borderLeftColor = '#555';
    m.textContent = 'Calculando el interior…';
    api('/admin/carreras/' + sel.value + '/rellenar', { method: 'POST', body: '{}' }).then(function (r) {
      m.style.color = '#4caf50'; m.style.borderLeftColor = '#4caf50';
      m.textContent = '✓ ' + (r.nuevas
        ? r.corredor + ' recupera ' + r.nuevas + ' celdas y ' + r.puntos + ' puntos ('
          + r.robadas + ' se las quita a otros, avisados). '
        : (r.mensaje || 'No había nada que devolver.'));
    }).catch(function (e) {
      m.style.color = '#f44336'; m.style.borderLeftColor = '#f44336';
      m.textContent = '✗ ' + e.message;
    });
  });
  document.getElementById('cz_dar').addEventListener('click', function () {
    var m = document.getElementById('cz_msg');
    m.style.display = 'block'; m.style.color = '#bbb'; m.style.borderLeftColor = '#555';
    m.textContent = 'Calculando el cerco…';
    api('/admin/corredores/cercos', { method: 'POST', body: JSON.stringify({ quien: val('cz_quien') }) })
      .then(function (r) {
        m.style.color = '#4caf50'; m.style.borderLeftColor = '#4caf50';
        m.textContent = '✓ ' + (r.nuevas
          ? r.corredor + ' cobra ' + r.nuevas + ' celdas y ' + r.puntos + ' puntos ('
            + r.robadas + ' se las quita a otros, que pierden 1 punto por celda y reciben aviso).'
          : (r.mensaje || 'No había ningún cerco.'));
      }).catch(function (e) {
        m.style.color = '#f44336'; m.style.borderLeftColor = '#f44336';
        m.textContent = '✗ ' + e.message;
      });
  });
  // ── Gente: buscador, casillas y grupos (Iban, 19-nov-2026) ──
  (function () {
    var filas = [].slice.call(document.querySelectorAll('.g_fila'));
    var plano = function (t) {
      return String(t || '').toLowerCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').trim();
    };
    var marcado = function (f) { return f.querySelector('.g_sel').checked; };
    function msg(t, ok) {
      var m = document.getElementById('g_msg');
      m.style.display = 'block';
      m.style.color = ok ? '#4caf50' : '#f44336';
      m.style.borderLeftColor = ok ? '#4caf50' : '#f44336';
      m.textContent = (ok ? '✓ ' : '✗ ') + t;
    }
    function filtrar() {
      var n = plano(val('g_buscar_nombre')), c = plano(val('g_buscar_ciudad')), vistos = 0;
      filas.forEach(function (f) {
        var se = (!n || f.dataset.busca.indexOf(n) >= 0) && (!c || f.dataset.ciudad.indexOf(c) >= 0);
        f.hidden = !se;
        if (se) vistos++;
      });
      document.getElementById('g_cuantos').textContent = n || c ? 'Salen ' + vistos + ' de ' + filas.length : '';
      contar();
    }
    function contar() {
      var m = filas.filter(marcado).length;
      document.getElementById('g_marcados').textContent = m
        ? m + (m === 1 ? ' corredor marcado' : ' corredores marcados')
        : 'Marca corredores en la lista para meterlos en un grupo.';
      var visibles = filas.filter(function (f) { return !f.hidden; });
      document.getElementById('g_todos').checked = visibles.length > 0 && visibles.every(marcado);
    }
    function pintarGrupos(grupos) {
      var de = {};
      grupos.forEach(function (g) {
        g.miembros.forEach(function (m) { (de[m.id] = de[m.id] || []).push(g.grupo); });
      });
      filas.forEach(function (f) { f.querySelector('.g_de').textContent = (de[f.dataset.id] || []).join(', '); });
      // Desplegable con todos los grupos (no hay que escribirlos); «Grupo nuevo» abre la casilla de nombre.
      var sel = document.getElementById('g_sel_grupo');
      var antes = sel.value;
      sel.innerHTML = '<option value="">Elige un grupo…</option>'
        + grupos.map(function (g) {
          return '<option value="' + esc(g.grupo) + '">' + esc(g.grupo) + ' (' + g.miembros.length + ')</option>';
        }).join('')
        + '<option value="__nuevo__">+ Grupo nuevo…</option>';
      sel.value = grupos.some(function (g) { return g.grupo === antes; }) ? antes : (antes === '__nuevo__' ? antes : '');
      document.getElementById('g_nombre').style.display = sel.value === '__nuevo__' ? '' : 'none';
      document.getElementById('g_grupos').innerHTML = grupos.length === 0
        ? '<p class="nota">Todavía no hay ningún grupo.</p>'
        : grupos.map(function (g) {
          return '<div class="g_grupo"><h3>' + esc(g.grupo) + ' · ' + g.miembros.length
            + (g.miembros.length === 1 ? ' corredor' : ' corredores') + '</h3>'
            + g.miembros.map(function (m) {
              return '<span class="g_chip">' + esc(m.nombre) + '<button title="Sacar del grupo" data-sacar="'
                + esc(m.id) + '" data-grupo="' + esc(g.grupo) + '" data-nombre="' + esc(m.nombre) + '">✕</button></span>';
            }).join('') + '</div>';
        }).join('');
    }
    function cargarGrupos() {
      return api('/admin/grupos').then(function (r) { pintarGrupos(r.grupos || []); })
        .catch(function (e) { msg('No se han podido cargar los grupos: ' + e.message, false); });
    }
    document.getElementById('g_buscar_nombre').addEventListener('input', filtrar);
    document.getElementById('g_buscar_ciudad').addEventListener('input', filtrar);
    document.getElementById('g_todos').addEventListener('change', function (ev) {
      filas.forEach(function (f) { if (!f.hidden) f.querySelector('.g_sel').checked = ev.target.checked; });
      contar();
    });
    filas.forEach(function (f) { f.querySelector('.g_sel').addEventListener('change', contar); });
    document.getElementById('g_sel_grupo').addEventListener('change', function (ev) {
      var nuevo = ev.target.value === '__nuevo__';
      document.getElementById('g_nombre').style.display = nuevo ? '' : 'none';
      if (nuevo) document.getElementById('g_nombre').focus();
    });
    document.getElementById('g_meter').addEventListener('click', function () {
      var ids = filas.filter(marcado).map(function (f) { return f.dataset.id; });
      var elegido = document.getElementById('g_sel_grupo').value;
      var grupo = elegido === '__nuevo__' ? val('g_nombre') : elegido;
      if (ids.length === 0) return msg('Marca antes a alguien en la lista.', false);
      if (!grupo) return msg(elegido === '__nuevo__' ? 'Escribe el nombre del grupo nuevo.' : 'Elige un grupo del desplegable.', false);
      var b = document.getElementById('g_meter');
      b.disabled = true;
      api('/admin/grupos/meter', { method: 'POST', body: JSON.stringify({ grupo: grupo, ids: ids }) })
        .then(function (r) {
          var ya = ids.length - r.metidos;
          msg((r.metidos === 1 ? '1 corredor metido' : r.metidos + ' corredores metidos') + ' en el grupo «' + r.grupo + '»'
            + (ya > 0 ? ' (' + ya + (ya === 1 ? ' ya estaba' : ' ya estaban') + ')' : '') + '.', true);
          filas.forEach(function (f) { f.querySelector('.g_sel').checked = false; });
          contar();
          return cargarGrupos();
        })
        .catch(function (e) { msg(e.message, false); })
        .then(function () { b.disabled = false; });
    });
    document.getElementById('g_grupos').addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-sacar]');
      if (!b) return;
      if (!confirm('¿Sacar a ' + b.dataset.nombre + ' del grupo «' + b.dataset.grupo + '»? Dejará de ver los retos de prueba de ese grupo.')) return;
      api('/admin/grupos/sacar', { method: 'POST', body: JSON.stringify({ grupo: b.dataset.grupo, id: b.dataset.sacar }) })
        .then(function () { msg(b.dataset.nombre + ' ya no está en «' + b.dataset.grupo + '».', true); return cargarGrupos(); })
        .catch(function (e) { msg(e.message, false); });
    });
    filtrar();
    cargarGrupos();
  })();
  cargarObjetos();
  cargarCampanas();
  cargar();
</script>

<script>
  // Pestañas: el panel tenía nueve apartados en una sola columna de tres mil
  // píxeles y había que recordar dónde estaba cada cosa. La elegida se guarda,
  // así que al recargar (o al auto-refrescarse) sigues donde estabas.
  (function () {
    var botones = [].slice.call(document.querySelectorAll('.pestana'));
    function abrir(clave) {
      botones.forEach(function (b) {
        var suya = b.dataset.pestana === clave;
        b.setAttribute('aria-selected', suya ? 'true' : 'false');
        document.getElementById('p-' + b.dataset.pestana).hidden = !suya;
      });
      try { sessionStorage.setItem('corrr_panel_pestana', clave); } catch (e) {}
    }
    botones.forEach(function (b) {
      b.addEventListener('click', function () { abrir(b.dataset.pestana); });
    });
    var guardada;
    try { guardada = sessionStorage.getItem('corrr_panel_pestana'); } catch (e) {}
    abrir(botones.some(function (b) { return b.dataset.pestana === guardada; })
      ? guardada : botones[0].dataset.pestana);
  })();
</script>
</body></html>`;

  return reply
    .header('cache-control', 'no-store')
    .type('text/html; charset=utf-8')
    .send(html);
});

// El endpoint /admin/wipe-users vivía aquí: vaciaba de golpe usuarios,
// carreras, celdas, taunts y amistades. Se hizo para un borrado puntual
// durante el desarrollo y se quedó, pero con la app ya publicada y gente
// real dentro era una mina: una sola petición, y todo fuera. La barrera
// del ?confirm=... no protege de lo que de verdad pasa (una clave
// filtrada, un copia-pega), solo de un despiste.
//
// No se sustituye por nada. Si algún día hay que vaciar la base de datos,
// se hace desde Supabase: cuesta más y obliga a pensarlo, que es
// justamente lo que quieres antes de un borrado irreversible.

/** ¿Sigue viva nuestra app de Strava? Lo pregunta a Strava con las claves que
 *  hay configuradas y contesta en cristiano. Sirve para saber si podemos usar
 *  su API sin pagar nada (la suscripción la exigen para CREAR apps nuevas; la
 *  nuestra es anterior) antes de escribirles o de tocar código. */
app.get('/admin/strava/estado', { preHandler: requireAdmin }, async (_req, reply) => {
  if (!STRAVA_CLIENT_ID || !STRAVA_CLIENT_SECRET) {
    return reply.send({ ok: false, mensaje: 'No hay claves de Strava configuradas en el servidor.' });
  }
  const url = `https://www.strava.com/api/v3/push_subscriptions?client_id=${STRAVA_CLIENT_ID}&client_secret=${STRAVA_CLIENT_SECRET}`;
  try {
    const res = await fetch(url);
    const texto = await res.text();
    if (res.ok) {
      let n = 0;
      try { n = (JSON.parse(texto) as any[]).length; } catch {}
      return reply.send({
        ok: true,
        mensaje: `La app de Strava responde bien (${n} aviso${n === 1 ? '' : 's'} automático${n === 1 ? '' : 's'} configurado${n === 1 ? '' : 's'}). Las claves siguen valiendo.`,
      });
    }
    return reply.send({
      ok: false,
      mensaje: `Strava responde ${res.status}: ${texto.slice(0, 200)}`,
    });
  } catch (e: any) {
    return reply.send({ ok: false, mensaje: `No se pudo preguntar a Strava: ${String(e?.message ?? e)}` });
  }
});

/** GET /admin/strava/subscriptions — lista las suscripciones webhook activas
 *  con Strava (solo puede haber 1 por app). Útil para diagnosticar. */
app.get('/admin/strava/subscriptions', { preHandler: requireAdmin }, async (_req, reply) => {
  const url = `https://www.strava.com/api/v3/push_subscriptions?client_id=${STRAVA_CLIENT_ID}&client_secret=${STRAVA_CLIENT_SECRET}`;
  const res = await fetch(url);
  const data = await res.json();
  return reply.send(data);
});

/** POST /admin/strava/subscribe — registra el webhook con Strava (uno solo
 *  por app). Llamar UNA VEZ tras desplegar el backend para activar el flujo
 *  Strava → CORRR auto-import. */
app.post('/admin/strava/subscribe', { preHandler: requireAdmin }, async (_req, reply) => {
  const callbackUrl = `${RAILWAY_URL}/strava/webhook`;
  const form = new URLSearchParams();
  form.append('client_id', String(STRAVA_CLIENT_ID));
  form.append('client_secret', String(STRAVA_CLIENT_SECRET));
  form.append('callback_url', callbackUrl);
  form.append('verify_token', STRAVA_VERIFY_TOKEN);
  const res = await fetch('https://www.strava.com/api/v3/push_subscriptions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const data = await res.json();
  if (!res.ok) return reply.status(res.status).send({ error: 'Strava rechazó la suscripción', strava: data });
  return reply.send({ ok: true, subscription: data, callback: callbackUrl });
});

/** DELETE /admin/strava/unsubscribe?id=<subscriptionId> — borra una suscripción.
 *  Útil si necesitas re-suscribir con otro callback URL. */
app.delete('/admin/strava/unsubscribe', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { id } = req.query as any;
  if (!id) return reply.status(400).send({ error: 'id requerido' });
  const url = `https://www.strava.com/api/v3/push_subscriptions/${id}?client_id=${STRAVA_CLIENT_ID}&client_secret=${STRAVA_CLIENT_SECRET}`;
  const res = await fetch(url, { method: 'DELETE' });
  if (!res.ok) return reply.status(res.status).send({ error: 'Fallo al desuscribir', status: res.status });
  return reply.send({ ok: true });
});

app.get('/admin/zones', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { rows } = await db.query(
    `SELECT z.id, z.area_km2, z.points, z.center_lat, z.center_lng, z.conquered_at,
            u.display_name, array_length(regexp_split_to_array(z.polygon::text, ','), 1) as poly_size
     FROM zones z JOIN users u ON z.owner_id = u.id ORDER BY z.conquered_at DESC`
  );
  return reply.send(rows);
});

// ── Admin Stats ──────────────────────────────────────────────────────────────

app.get('/admin/stats', { preHandler: requireAdmin }, async (req: any, reply) => {
  const [users, runs, zones, stats, today, week] = await Promise.all([
    db.query('SELECT COUNT(*) as total FROM users'),
    db.query('SELECT COUNT(*) as total FROM runs'),
    db.query('SELECT COUNT(*) as total FROM zones'),
    db.query('SELECT COALESCE(SUM(total_km),0) as km, COALESCE(SUM(total_points),0) as points FROM user_stats'),
    db.query("SELECT COUNT(*) as runs, COUNT(DISTINCT user_id) as active_users FROM runs WHERE created_at > NOW() - INTERVAL '1 day'"),
    db.query("SELECT COUNT(*) as new_users FROM users WHERE created_at > NOW() - INTERVAL '7 days'"),
  ]);

  const data = {
    usuarios_total: parseInt(users.rows[0].total),
    usuarios_nuevos_7d: parseInt(week.rows[0].new_users),
    usuarios_activos_hoy: parseInt(today.rows[0].active_users),
    carreras_total: parseInt(runs.rows[0].total),
    carreras_hoy: parseInt(today.rows[0].runs),
    zonas_total: parseInt(zones.rows[0].total),
    km_total: parseFloat(stats.rows[0].km).toFixed(1),
    puntos_total: parseInt(stats.rows[0].points),
  };

  // Si piden HTML (navegador), devolver página bonita
  const accept = req.headers.accept || '';
  if (accept.includes('text/html')) {
    return reply.type('text/html').send(`<!DOCTYPE html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CORRR Admin</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:#0A0A0A;color:#fff;font-family:-apple-system,sans-serif;padding:24px}
  h1{font-size:28px;font-weight:900;color:#FF5500;margin-bottom:24px}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  .card{background:#111;border:1px solid #222;border-radius:16px;padding:20px}
  .card .num{font-size:32px;font-weight:900;color:#FF5500}
  .card .label{font-size:13px;color:#888;margin-top:4px}
  /* La etiqueta ENCIMA del campo, no dentro. Un placeholder desaparece en
     cuanto escribes, y dos casillas de números seguidas se vuelven iguales. */
  .form label.campo{display:block;font-size:12px;color:#888;margin-bottom:2px}
  .form label.campo input{margin-top:3px}
</style></head><body>
<h1>CORRR Dashboard</h1>
<div class="grid">
  <div class="card"><div class="num">${data.usuarios_total}</div><div class="label">Usuarios total</div></div>
  <div class="card"><div class="num">${data.usuarios_nuevos_7d}</div><div class="label">Nuevos (7 días)</div></div>
  <div class="card"><div class="num">${data.usuarios_activos_hoy}</div><div class="label">Activos hoy</div></div>
  <div class="card"><div class="num">${data.carreras_hoy}</div><div class="label">Carreras hoy</div></div>
  <div class="card"><div class="num">${data.carreras_total}</div><div class="label">Carreras total</div></div>
  <div class="card"><div class="num">${data.zonas_total}</div><div class="label">Zonas total</div></div>
  <div class="card"><div class="num">${data.km_total} km</div><div class="label">Km recorridos</div></div>
  <div class="card"><div class="num">${data.puntos_total.toLocaleString()}</div><div class="label">Puntos total</div></div>
</div>
</body></html>`);
  }

  return reply.send(data);
});

// ── Helpers ───────────────────────────────────────────────────────────────────

interface Coord { latitude: number; longitude: number; }

/** Decodifica un polyline codificado (formato Google/Strava). */
function decodePolyline(encoded: string): Coord[] {
  const coords: Coord[] = [];
  let index = 0, lat = 0, lng = 0;
  while (index < encoded.length) {
    let b: number, shift = 0, result = 0;
    do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);
    shift = 0; result = 0;
    do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);
    coords.push({ latitude: lat / 1e5, longitude: lng / 1e5 });
  }
  return coords;
}

// ── Grid (5m × 5m cells) ─────────────────────────────────────────────────────
// Cell coordinates are integer indices computed by dividing lat/lng by a fixed
// per-axis degree step. The lng step is scaled by cos(SPAIN_LAT) so cells stay
// roughly square (~5m × 5m) at Spanish latitudes. Tradeoff vs. proper Mercator:
// at Canarias (~28°N) cells are ~7% larger east-west, at Pirineos (~43°N) ~3%
// smaller. Imperceptible for gameplay; keeps math trivial.
// Cell size moved from 5m to 10m in v1.8.0. Smaller cells were too prone to
// urban GPS drift (5-15m typical accuracy) — every reading would fall in a
// different cell, producing zigzag claims. 10m gives the GPS room to "settle"
// inside one cell across multiple readings, so the resulting blob looks clean.
const CELL_SIZE_M = 10;
const SPAIN_REF_LAT_RAD = 40 * Math.PI / 180;
const CELL_LAT_DEG = CELL_SIZE_M / 111000;
const CELL_LNG_DEG = CELL_SIZE_M / (111000 * Math.cos(SPAIN_REF_LAT_RAD));

function coordToCell(lat: number, lng: number): { x: number; y: number } {
  return {
    x: Math.floor(lng / CELL_LNG_DEG),
    y: Math.floor(lat / CELL_LAT_DEG),
  };
}

function cellToCoord(x: number, y: number): { lat: number; lng: number } {
  return {
    lat: y * CELL_LAT_DEG,
    lng: x * CELL_LNG_DEG,
  };
}

/** Línea 4-conexa entre dos coordenadas de celda. Mismo algoritmo que el mobile
 *  (greedy: cada paso es un único movimiento ortogonal hacia el destino). Sirve
 *  para "puentear" lecturas GPS consecutivas que estén separadas por más de una
 *  celda — así el rastro queda continuo. */
function cellLine(x0: number, y0: number, x1: number, y1: number): { x: number; y: number }[] {
  const cells: { x: number; y: number }[] = [{ x: x0, y: y0 }];
  let x = x0, y = y0, guard = 0;
  while ((x !== x1 || y !== y1) && guard++ < 5000) {
    const remX = x1 - x, remY = y1 - y;
    if (Math.abs(remX) >= Math.abs(remY) && remX !== 0) x += Math.sign(remX);
    else if (remY !== 0) y += Math.sign(remY);
    else if (remX !== 0) x += Math.sign(remX);
    cells.push({ x, y });
  }
  return cells;
}

/** Flood fill — para cada celda vacía rodeada por celdas claimed (cualquier
 *  forma), la añade al set. Garantiza "si se cierra, se cierra". */
function fillEnclosedCells(cellKeys: Set<string>): Set<string> {
  if (cellKeys.size < 8) return cellKeys;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  cellKeys.forEach(k => {
    const ci = k.indexOf(',');
    const x = parseInt(k.slice(0, ci), 10);
    const y = parseInt(k.slice(ci + 1), 10);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  });
  minX--; maxX++; minY--; maxY++;
  if ((maxX - minX) * (maxY - minY) > 2_000_000) return cellKeys; // safety cap
  const outside = new Set<string>();
  const stack: [number, number][] = [[minX, minY]];
  outside.add(`${minX},${minY}`);
  const dirs: [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  while (stack.length > 0) {
    const [x, y] = stack.pop()!;
    for (const [dx, dy] of dirs) {
      const nx = x + dx, ny = y + dy;
      if (nx < minX || nx > maxX || ny < minY || ny > maxY) continue;
      const nk = `${nx},${ny}`;
      if (outside.has(nk) || cellKeys.has(nk)) continue;
      outside.add(nk);
      stack.push([nx, ny]);
    }
  }
  const result = new Set(cellKeys);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const k = `${x},${y}`;
      if (!outside.has(k) && !cellKeys.has(k)) result.add(k);
    }
  }
  return result;
}

/** Ray-casting point-in-polygon. Devuelve true si (lat,lng) está dentro del polígono. */
function pointInPolygon(lat: number, lng: number, polygon: Coord[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].latitude,  yi = polygon[i].longitude;
    const xj = polygon[j].latitude,  yj = polygon[j].longitude;
    const intersect = ((yi > lng) !== (yj > lng)) &&
      (lat < (xj - xi) * (lng - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

// ── Achievements system ────────────────────────────────────────────────────────

interface AchievementDef {
  key: string;
  title: string;
  description: string;
  icon: string;
  category: 'distancia' | 'zonas' | 'carreras' | 'robos' | 'racha';
  target: number;
  stat: string; // which stat to check
  reward: number;
}

const ACHIEVEMENTS: AchievementDef[] = [
  // Distancia
  { key: 'dist_10',   title: 'Primeros pasos',       description: 'Acumula 10 km corriendo',       icon: '👟', category: 'distancia', target: 10,   stat: 'total_km',     reward: 100 },
  { key: 'dist_50',   title: 'Medio maratón',        description: 'Acumula 50 km corriendo',       icon: '🏃', category: 'distancia', target: 50,   stat: 'total_km',     reward: 300 },
  { key: 'dist_100',  title: 'Centenario',           description: 'Acumula 100 km corriendo',      icon: '💯', category: 'distancia', target: 100,  stat: 'total_km',     reward: 600 },
  { key: 'dist_500',  title: 'Ultra runner',          description: 'Acumula 500 km corriendo',      icon: '🏅', category: 'distancia', target: 500,  stat: 'total_km',     reward: 1500 },
  // Zonas
  { key: 'zones_5',   title: 'Conquistador novato',   description: 'Conquista 5 zonas',             icon: '🗺️', category: 'zonas',     target: 5,    stat: 'total_zones',  reward: 100 },
  { key: 'zones_25',  title: 'Señor del territorio',  description: 'Conquista 25 zonas',            icon: '🏰', category: 'zonas',     target: 25,   stat: 'total_zones',  reward: 400 },
  { key: 'zones_50',  title: 'Emperador',             description: 'Conquista 50 zonas',            icon: '👑', category: 'zonas',     target: 50,   stat: 'total_zones',  reward: 800 },
  { key: 'zones_100', title: 'Leyenda territorial',   description: 'Conquista 100 zonas',           icon: '⚔️', category: 'zonas',     target: 100,  stat: 'total_zones',  reward: 2000 },
  // Carreras
  { key: 'runs_5',    title: 'Calentamiento',         description: 'Completa 5 carreras',           icon: '🔥', category: 'carreras',  target: 5,    stat: 'total_runs',   reward: 100 },
  { key: 'runs_20',   title: 'Rutina sana',           description: 'Completa 20 carreras',          icon: '💪', category: 'carreras',  target: 20,   stat: 'total_runs',   reward: 400 },
  { key: 'runs_50',   title: 'Máquina imparable',     description: 'Completa 50 carreras',          icon: '⚡', category: 'carreras',  target: 50,   stat: 'total_runs',   reward: 1000 },
  // Robos
  { key: 'steals_1',  title: 'Primer robo',           description: 'Roba tu primera zona',          icon: '🎭', category: 'robos',     target: 1,    stat: 'total_steals', reward: 150 },
  { key: 'steals_10', title: 'Ladrón experto',        description: 'Roba 10 zonas a rivales',       icon: '🦹', category: 'robos',     target: 10,   stat: 'total_steals', reward: 500 },
  { key: 'steals_25', title: 'El terror del barrio',  description: 'Roba 25 zonas a rivales',       icon: '😈', category: 'robos',     target: 25,   stat: 'total_steals', reward: 1200 },
];

async function getRunStreak(client: any, userId: string): Promise<number> {
  const { rows } = await client.query(
    `SELECT DISTINCT DATE(created_at AT TIME ZONE 'Europe/Madrid') AS d
     FROM runs WHERE user_id = $1
     ORDER BY d DESC LIMIT 60`,
    [userId]
  );
  if (!rows.length) return 0;
  let streak = 1;
  for (let i = 1; i < rows.length; i++) {
    const prev = new Date(rows[i - 1].d);
    const curr = new Date(rows[i].d);
    const diff = (prev.getTime() - curr.getTime()) / (1000 * 60 * 60 * 24);
    if (Math.round(diff) === 1) streak++;
    else break;
  }
  return streak;
}

async function checkAchievements(client: any, userId: string) {
  // Get user stats
  const { rows: statsRows } = await client.query(
    'SELECT total_zones, total_points, total_km, total_runs, COALESCE(total_steals,0) AS total_steals FROM user_stats WHERE user_id = $1',
    [userId]
  );
  if (!statsRows.length) return;
  const stats = statsRows[0];

  // Get already unlocked
  const { rows: unlocked } = await client.query(
    'SELECT achievement_key FROM user_achievements WHERE user_id = $1',
    [userId]
  );
  const unlockedSet = new Set(unlocked.map((r: any) => r.achievement_key));

  // Check stat-based achievements
  for (const ach of ACHIEVEMENTS) {
    if (unlockedSet.has(ach.key)) continue;
    const val = parseFloat(stats[ach.stat] ?? 0);
    if (val >= ach.target) {
      await client.query(
        'INSERT INTO user_achievements (user_id, achievement_key) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [userId, ach.key]
      );
      // Award bonus points
      await client.query(
        'UPDATE user_stats SET total_points = total_points + $2 WHERE user_id = $1',
        [userId, ach.reward]
      );
    }
  }

  // Check streak achievements
  const streak = await getRunStreak(client, userId);
  const streakAchievements = [
    { key: 'streak_3',  target: 3,  title: 'Racha de 3',   description: 'Corre 3 días seguidos',  icon: '🔥', reward: 200 },
    { key: 'streak_7',  target: 7,  title: 'Semana perfecta', description: 'Corre 7 días seguidos', icon: '📅', reward: 500 },
    { key: 'streak_14', target: 14, title: 'Imparable',     description: 'Corre 14 días seguidos', icon: '🌟', reward: 1000 },
  ];
  for (const sa of streakAchievements) {
    if (unlockedSet.has(sa.key)) continue;
    if (streak >= sa.target) {
      await client.query(
        'INSERT INTO user_achievements (user_id, achievement_key) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [userId, sa.key]
      );
      await client.query(
        'UPDATE user_stats SET total_points = total_points + $2 WHERE user_id = $1',
        [userId, sa.reward]
      );
    }
  }
}

// ── Runs ──────────────────────────────────────────────────────────────────────

/** Coordenada de celda máxima admisible. El planeta entero cabe de sobra:
 *  ±180° / CELL_LNG_DEG ≈ 1,53M. Fuera de esto son coords corruptas o
 *  fabricadas, y meterlas en la BD ensucia el grid global. */
const MAX_CELL_COORD = 1_600_000;

/** Holgura del tope de SUPERFICIE. Es un máximo matemático que una carrera
 *  real nunca alcanza, así que un 15% cubre el ruido del GPS de sobra. */
const RUN_AREA_TOLERANCE = 1.15;

/** Holgura del tope de EXTENSIÓN, mucho mayor. Contrastado con carreras
 *  reales: el GPS dispersa las celdas bastante más de lo que sugiere la
 *  distancia contabilizada (saltos de señal, distancia infracontada por el
 *  Doppler), y con un 15% se rechazaban carreras legítimas. El trabajo duro lo
 *  hace el tope de superficie, que sí es exacto; este solo caza dispersiones
 *  descaradas del tipo "celdas por toda la ciudad". */
const RUN_SPAN_TOLERANCE = 2.0;
const RUN_SPAN_FLOOR_M = 300;

/** Techo absoluto de celdas por carrera, independiente de lo que se declare.
 *  El tope isoperimétrico se dispara con distancias grandes (un supuesto
 *  ultramaratón de 100 km lo dejaría en millones), así que sin este techo
 *  bastaba con declarar una carrera larga para saltárselo. 25.000 celdas son
 *  2,5 km² — veinte veces la mayor conquista real registrada. */
const MAX_CELLS_PER_RUN = 25_000;

/** Tope de celdas que `POST /runs` apunta de una carrera. No es el de arriba,
 *  que solo MARCA.
 *
 *  La app manda el recorrido MÁS el interior relleno de cada vuelta que cierra
 *  (`claimLoopInterior`, solo si la vuelta cabe en unos 5×5 km), y todo cuenta
 *  como pisado (§9-bis). El 22-oct-2026 el tope era 50.000 y tiró una carrera
 *  real de ~61.000 celdas: 400, y la app la guardaba para «mandarla sola» y
 *  fallaba siempre. Desde el 23 es el mismo número que el cerco (10 km²).
 *
 *  Medido con 100.000: el cuerpo pesa ~2,4 MB (el bodyLimit es 10 MB) y las
 *  consultas van en bloque (unnest), no una por celda. Por encima ya no hay
 *  400: se apunta solo el borde y lo de dentro pasa por la regla de los cercos
 *  (`celdasParaGuardar`, services/territorio.ts). Una vuelta compacta de
 *  13-20 km que vuelve a la salida manda 100.000-245.000 celdas, y se perdía
 *  entera con sus kilómetros. */
const MAX_CELDAS_POR_PETICION = MAX_CELDAS_CERCO;

/** Velocidad máxima sostenida creíble. El récord de maratón ronda los 21 km/h;
 *  30 deja margen para ciclistas ocasionales y errores del GPS sin permitir
 *  "100 km en diez minutos". */
const MAX_AVG_SPEED_KMH = 30;

/** ¿Son las celdas reclamadas compatibles con la carrera declarada?
 *
 *  Sin esto, /runs se limitaba a comprobar que la distancia fuese < 100 km y
 *  que el array no pasara de 50.000 celdas — pero NO que las celdas tuvieran
 *  nada que ver con la carrera. Cualquiera con una cuenta podía mandar una
 *  petición con 50.000 celdas de toda la ciudad y quedarse con el territorio
 *  de todos los usuarios de una sentada, porque el UPSERT de más abajo
 *  reasigna owner_id sin preguntar.
 *
 *  Dos límites, ambos derivados de la física del recorrido:
 *
 *  1. EXTENSIÓN. Un recorrido de D metros no puede separarse más de D metros
 *     de su punto de partida (el caso extremo es la línea recta), así que la
 *     diagonal de la caja que contiene las celdas no puede superar D.
 *
 *  2. SUPERFICIE. Por la desigualdad isoperimétrica, la mayor área que puede
 *     encerrar una curva cerrada de perímetro P es la del círculo: P²/4π. Como
 *     el flood-fill solo rellena lo que el corredor encierra, y su perímetro
 *     no puede exceder la distancia recorrida, el área total reclamable está
 *     acotada. Le sumamos el propio rastro (D/10 celdas) porque una carrera en
 *     línea recta pinta celdas sin encerrar nada.
 *
 *  Devuelve null si todo correcto, o el motivo del rechazo. */
function validateClaimedCellsGeometry(
  cells: { x: number; y: number }[],
  distanceKm: number,
  durationSecs: number,
): string | null {
  if (cells.length === 0) return null;

  if (cells.length > MAX_CELLS_PER_RUN) {
    return 'demasiadas celdas para una sola carrera';
  }

  // Velocidad media creíble. Sin esto bastaba con declarar una distancia
  // enorme para ensanchar todos los límites de abajo.
  if (durationSecs > 0) {
    const speedKmh = distanceKm / (durationSecs / 3600);
    if (speedKmh > MAX_AVG_SPEED_KMH) {
      return 'la velocidad media declarada no es creíble';
    }
  }

  for (const c of cells) {
    if (!Number.isInteger(c?.x) || !Number.isInteger(c?.y)) {
      return 'claimedCells contiene coordenadas no enteras';
    }
    if (Math.abs(c.x) > MAX_CELL_COORD || Math.abs(c.y) > MAX_CELL_COORD) {
      return 'claimedCells contiene coordenadas fuera del planeta';
    }
  }

  const distanceM = distanceKm * 1000;

  // 1. Extensión: la caja envolvente no puede ser mayor que el recorrido.
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const c of cells) {
    if (c.x < minX) minX = c.x; if (c.x > maxX) maxX = c.x;
    if (c.y < minY) minY = c.y; if (c.y > maxY) maxY = c.y;
  }
  const widthM  = (maxX - minX + 1) * CELL_SIZE_M;
  const heightM = (maxY - minY + 1) * CELL_SIZE_M;
  const diagonalM = Math.hypot(widthM, heightM);
  // Suelo: en carreras muy cortas el redondeo a celdas domina sobre la
  // distancia y un corredor legítimo daría falso positivo.
  const maxSpanM = Math.max(distanceM * RUN_SPAN_TOLERANCE, RUN_SPAN_FLOOR_M);
  if (diagonalM > maxSpanM) {
    return 'las celdas cubren un área mayor que la distancia recorrida';
  }

  // 2. Superficie: tope isoperimétrico + el propio rastro.
  const maxEnclosedCells = (distanceM * distanceM) / (4 * Math.PI * CELL_SIZE_M * CELL_SIZE_M);
  const trailCells = distanceM / CELL_SIZE_M;
  const maxCells = Math.ceil((maxEnclosedCells + trailCells) * RUN_AREA_TOLERANCE) + 20;
  if (cells.length > maxCells) {
    return 'demasiadas celdas para la distancia recorrida';
  }

  return null;
}

/** Lo que tarda en aparecer el objeto que sustituye a uno recogido. */
const ESPERA_REAPARICION_MS = 10 * 60 * 1000;
/** Los logos de las campañas renacen antes (Iban, 6-nov-2026, tras probar la
 *  campaña: «cuando cojas uno, a los 5 minutos aparezca en otro lado pero
 *  cerca de donde apareció») y a menos de RADIO_RENACER_LOGO cuadrados de
 *  donde estaba (50 = 500 m), recortado a la zona de su campaña. Si ahí no
 *  cabe ninguno (hay que guardar 300 m con los demás), en toda la zona. */
const ESPERA_REAPARICION_LOGO_MS = 5 * 60 * 1000;
const RADIO_RENACER_LOGO = 50;
const DE_HALLOWEEN = ['calabaza', 'fantasma', 'zombi'];

/** Hasta cuándo vale el objeto que nace al comerse otro: hereda el final del
 *  evento del que se acaba de comer. */
function objetoHasta(o: Objeto): Date {
  return o.hasta ? new Date(o.hasta) : new Date(Date.now() + 7 * 24 * 3600 * 1000);
}

app.post('/runs', {
  preHandler: requireAuth,
  // Nadie corre 20 veces en una hora. Sin este límite, el endpoint solo tenía
  // el global de 500/min, suficiente para automatizar la conquista del mapa.
  // Va por USUARIO, no por IP: el endpoint está autenticado, y con la clave
  // por IP bastaría con cambiar de red (o salir por CGNAT) para esquivarlo.
  config: {
    rateLimit: {
      max: 20,
      timeWindow: '1 hour',
      keyGenerator: (req: any) => req.userId ?? req.ip,
    },
  },
}, async (req: any, reply) => {
  // `points` (legacy) is the client's estimate. We recompute authoritatively
  // server-side below using loopBonus + cellPoints + kmPoints * multipliers.
  const { distanceKm, durationSecs, points: clientPointsEstimate, loopBonus, loopClosed, zonesCount, zones, claimedCells,
          source, externalId, startedAt, endedAt, diag } = req.body ?? {};

  // Sanitización + límites anti-cheat. Aunque la lógica de puntos se
  // recomputa server-side, valores absurdos en los inputs (carreras de
  // 10000 km, arrays de millones de celdas) podrían romper queries o
  // dejar runs falsos en la BD. Top-cap a valores físicos creíbles:
  //   - distanceKm: máx 100 km por carrera (ultramarathon teórico).
  //   - durationSecs: máx 24h.
  //   - claimedCells: se apuntan como mucho MAX_CELDAS_POR_PETICION (100.000,
  //     ver la constante); por encima, solo el borde.
  //   - zones: máx 200.
  const isFiniteNum = (v: any) => typeof v === 'number' && Number.isFinite(v);

  // `diag` viene del móvil: se guarda solo si son números y son pocos, para
  // que nadie pueda meter ahí texto libre ni un objeto enorme.
  let diagSafe: Record<string, number> | null = null;
  if (diag && typeof diag === 'object' && !Array.isArray(diag)) {
    const pares = Object.entries(diag)
      .filter(([k, v]) => /^[a-zA-Z]{1,20}$/.test(k) && isFiniteNum(v))
      .slice(0, 20)
      .map(([k, v]) => [k, Math.round(v as number)]);
    if (pares.length > 0) diagSafe = Object.fromEntries(pares);
  }
  if (!isFiniteNum(distanceKm) || distanceKm < 0 || distanceKm > 100) {
    return reply.status(400).send({ error: 'distanceKm fuera de rango (0-100 km)' });
  }
  if (!isFiniteNum(durationSecs) || durationSecs < 0 || durationSecs > 86400) {
    return reply.status(400).send({ error: 'durationSecs fuera de rango (0-86400 s)' });
  }
  if (claimedCells != null && !Array.isArray(claimedCells)) {
    return reply.status(400).send({ error: 'claimedCells inválido o demasiado grande' });
  }
  if (zones != null && (!Array.isArray(zones) || zones.length > 200)) {
    return reply.status(400).send({ error: 'zones inválido o demasiado grande' });
  }

  // Las celdas que se van a apuntar: solo las de coordenadas enteras y dentro
  // del planeta. Antes una sola celda rara (x nulo) llegaba al INSERT, que
  // fallaba: 500, y la app reenviaba la misma copia para siempre. Ante la duda
  // se guarda la carrera, sin esa celda (validateClaimedCellsGeometry, más
  // abajo, sigue mirando lo que llegó en bruto).
  const celdasEnBruto: any[] = Array.isArray(claimedCells) ? claimedCells : [];
  const celdasValidas: Celda[] = celdasEnBruto.filter((c: any) =>
    Number.isInteger(c?.x) && Number.isInteger(c?.y)
    && Math.abs(c.x) <= MAX_CELL_COORD && Math.abs(c.y) <= MAX_CELL_COORD);
  // Una vuelta de más de 10 km² ya no tira la carrera: se apunta el borde y lo
  // de dentro (`dentroSinApuntar`) lo decide el cerco, más abajo.
  const paraGuardar = celdasParaGuardar(celdasValidas, MAX_CELDAS_POR_PETICION);
  if (!paraGuardar) {
    return reply.status(400).send({ error: 'claimedCells inválido o demasiado grande' });
  }
  const celdas = paraGuardar.celdas;
  const dentroSinApuntar = paraGuardar.dentro;
  if (dentroSinApuntar > 0) {
    req.log.warn(
      { userId: req.userId, llegaron: celdasValidas.length, borde: celdas.length, dentro: dentroSinApuntar },
      '[runs] vuelta de más de 10 km²: se apunta el borde y lo de dentro va al cerco',
    );
  }

  // ── Cuándo se corrió ─────────────────────────────────────────────────────
  // Las carreras del Apple Watch llegan horas después de correrse. Para que el
  // territorio sea justo, una celda la gana quien PASÓ por ella más tarde, no
  // quien guardó más tarde: si alguien te la quitó a mediodía, tu carrera de
  // la mañana importada por la noche no se la vuelve a robar.
  //
  // La app manda startedAt/endedAt desde la 1.11.6. Las versiones anteriores
  // no, y para ellas la carrera acaba "ahora", como hasta hoy.
  const isImport = source === 'healthkit';
  if (source !== undefined && source !== 'app' && !isImport) {
    return reply.status(400).send({ error: 'source no válido' });
  }
  const nowMs = Date.now();
  let runStartMs = nowMs - durationSecs * 1000;
  let runEndMs = nowMs;
  if (startedAt !== undefined || endedAt !== undefined) {
    const s = typeof startedAt === 'string' ? Date.parse(startedAt) : NaN;
    const e = typeof endedAt === 'string' ? Date.parse(endedAt) : NaN;
    if (!Number.isFinite(s) || !Number.isFinite(e) || s >= e || e > nowMs + 5 * 60_000 || e - s > 86_400_000) {
      return reply.status(400).send({ error: 'startedAt/endedAt no válidos' });
    }
    runStartMs = s;
    runEndMs = e;
  }
  if (isImport) {
    if (typeof externalId !== 'string' || externalId.length < 8 || externalId.length > 100) {
      return reply.status(400).send({ error: 'externalId no válido' });
    }
    if (startedAt === undefined) {
      return reply.status(400).send({ error: 'Una carrera importada necesita startedAt y endedAt' });
    }
    // La app solo importa entrenos posteriores a conectar el reloj; esto es un
    // tope por si acaso, para que nadie se traiga meses de carreras de golpe.
    if (nowMs - runEndMs > 8 * 86_400_000) {
      return reply.status(400).send({ error: 'Entreno demasiado antiguo para importar' });
    }
  }
  // Las carreras hechas con la app ganan sus celdas "ahora", igual que siempre,
  // con la hora de la propia base de datos (NOW()): así ni el reloj del móvil
  // ni una diferencia de reloj entre Railway y Supabase pueden bloquear un robo.
  const claimAtMs = runEndMs;

  // Duplicados de una importación: el mismo entreno otra vez, o una carrera
  // que ya registraste con CORRR a la vez que con el reloj (se solapan más de
  // la mitad). Las carreras antiguas no guardaban la hora de fin: su
  // started_at es el momento de guardarlas, y empezaron duration_secs antes.
  if (isImport) {
    const { rows: dup } = await db.query(
      `SELECT id FROM runs
       WHERE user_id = $1
         AND (external_id = $2 OR (
           LEAST(COALESCE(ended_at, started_at), $4::timestamptz)
           - GREATEST(CASE WHEN ended_at IS NULL
                           THEN started_at - make_interval(secs => duration_secs)
                           ELSE started_at END, $3::timestamptz)
           > ($4::timestamptz - $3::timestamptz) * 0.5
         ))
       LIMIT 1`,
      [req.userId, externalId, new Date(runStartMs).toISOString(), new Date(runEndMs).toISOString()],
    );
    if (dup.length > 0) return reply.send({ duplicate: true, runId: dup[0].id });
  }

  // Coherencia geométrica: las celdas tienen que ser compatibles con la
  // carrera declarada. Ver validateClaimedCellsGeometry — es lo que impide
  // reclamar territorio arbitrario con una petición fabricada.
  //
  // NO se rechaza la carrera: se anota y se guarda igual. Esta comprobación
  // rechazaba, y tiró carreras de corredoras reales — la carrera se perdía
  // para siempre, el mapa del móvil quedaba diciendo una cosa y el servidor
  // otra, y la persona se quedaba sin su esfuerzo y sin explicación.
  //
  // El error de los dos lados no cuesta lo mismo. Si acepto por error a un
  // tramposo, gana unas celdas que puedo revertir en cuanto lo vea. Si
  // rechazo por error a alguien que ha salido a correr, le borro su carrera
  // y probablemente lo pierdo como usuario. Lo primero se arregla; lo
  // segundo no. Así que ante la duda, se guarda.
  //
  // La señal anti-trampas no se pierde: queda registrada en flagged_reason y
  // en el log con las cifras, para poder revisarla y calibrar el umbral con
  // datos reales en vez de a ojo. Los topes duros de más arriba (distancia
  // 0-100 km, celdas que la app no puede mandar) sí siguen rechazando: esos
  // son físicamente imposibles, no discutibles.
  let flaggedReason: string | null = null;
  // Sobre lo que ha LLEGADO, no sobre `celdas`: si se ha quitado alguna rara,
  // la marca tiene que contar lo que se mandó.
  if (Array.isArray(claimedCells) && claimedCells.length > 0) {
    flaggedReason = validateClaimedCellsGeometry(claimedCells, distanceKm, durationSecs);
    if (flaggedReason) {
      req.log.warn(
        {
          userId: req.userId,
          cells: claimedCells.length,
          distanceKm,
          durationSecs,
          reason: flaggedReason,
          // Cifras para poder recalibrar sin adivinar.
          maxCellsPermitidas: Math.ceil(
            (((distanceKm * 1000) ** 2) / (4 * Math.PI * CELL_SIZE_M * CELL_SIZE_M)
              + (distanceKm * 1000) / CELL_SIZE_M) * RUN_AREA_TOLERANCE,
          ) + 20,
        },
        '[anti-cheat] carrera MARCADA (se guarda igual) por geometría inusual',
      );
    }
  }

  const userId = req.userId;
  const client = await db.connect();

  const stolenZones: { id: string; ownerName: string; points: number }[] = [];
  const stolenCells: { x: number; y: number; prevOwnerId: string; prevOwnerName: string }[] = [];
  // Casillas del mapa que toca esta carrera (pisadas y cerco): sus tiras
  // precalculadas se rehacen antes del COMMIT, para que el corredor vea su
  // territorio en cuanto la app recargue el mapa.
  const casillasTocadas: Casilla[] = [];

  try {
    await client.query('BEGIN');

    // La misma carrera de la app, otra vez (19-dic-2026). Si el envío de PARAR
    // llega al servidor pero la respuesta no vuelve (sin cobertura, app
    // cerrada, una vuelta grande que tarda), el móvil guarda la copia y la
    // REENVÍA al abrirse, y el servidor la guardaba de nuevo: km, racha y
    // puntos dos veces, y los logos que habían renacido por su camino. Pasó 6
    // veces desde el 4-nov, dos con segundos de diferencia y las otras horas
    // después; la del 17-dic le dio 19 logos de más a un corredor del reto.
    // Las seis tenían la MISMA hora de inicio y de fin, que la app manda desde
    // la 1.11.6 y vienen de la copia tal cual. Solo las del reloj se miraban.
    // El candado por corredor hace esperar al segundo envío hasta que el
    // primero haya terminado: sin él, los dos mirarían a la vez, no verían
    // nada y se guardarían los dos. (Clave de un número: no se cruza con los
    // candados de dos números de las casillas.)
    if (!isImport && startedAt !== undefined) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`runs-app:${userId}`]);
      const { rows: yaEsta } = await client.query(
        `SELECT id FROM runs
          WHERE user_id = $1 AND source = 'app'
            AND started_at = $2::timestamptz AND ended_at = $3::timestamptz
          LIMIT 1`,
        [userId, new Date(runStartMs).toISOString(), new Date(runEndMs).toISOString()],
      );
      if (yaEsta.length > 0) {
        await client.query('ROLLBACK');
        req.log.warn({ userId, runId: yaEsta[0].id }, '[runs] la misma carrera otra vez: no se guarda');
        // Lo mismo que contesta una importación repetida: la app borra la copia
        // y no avisa de nada (MapScreen, «duplicate»).
        return reply.send({ duplicate: true, runId: yaEsta[0].id });
      }
    }

    // created_at es la fecha que ve el usuario en su historial: para una
    // importada, la del entreno, no la de la importación (como con Strava).
    const { rows } = await client.query(
      `INSERT INTO runs (user_id, distance_km, duration_secs, points, zones_count, flagged_reason,
                         started_at, ended_at, created_at, source, external_id, diag)
       VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz,$9::timestamptz,$10,$11,$12::jsonb) RETURNING id`,
      [userId, distanceKm, durationSecs, clientPointsEstimate || 0, zonesCount, flaggedReason,
       new Date(runStartMs).toISOString(), new Date(runEndMs).toISOString(),
       new Date(isImport ? runEndMs : nowMs).toISOString(),
       isImport ? 'healthkit' : 'app', isImport ? externalId : null,
       diagSafe ? JSON.stringify(diagSafe) : null]
    );
    const runId = rows[0].id;

    // ── Puente entre carreras seguidas ───────────────────────────────────────
    // Si esta carrera empieza pocos minutos después de acabar otra de la
    // misma persona (la app se cerró, o pulsó PARAR sin querer, y volvió a
    // darle), las celdas que faltan entre el final de una y el principio de
    // la otra se unen con una línea, para que el círculo pueda cerrarse a
    // través de las dos. Sin esto el hueco deja el perímetro abierto y el
    // cerco (que mira lo que ya es tuyo) no se cierra nunca.
    // Reglas cortas a propósito: solo carreras de la app, hueco de ≤ 5 min y
    // ≤ 30 celdas (300 m). Un fallo aquí no puede costar la carrera.
    if (!isImport && celdas.length > 0) {
      await client.query('SAVEPOINT puente');
      try {
        const primera = celdas[0];
        const { rows: previa } = await client.query(
          `SELECT id FROM runs
            WHERE user_id = $1 AND id <> $2 AND source = 'app' AND ended_at IS NOT NULL
              AND ended_at BETWEEN $3::timestamptz - interval '5 minutes' AND $3::timestamptz
            ORDER BY ended_at DESC LIMIT 1`,
          [userId, runId, new Date(runStartMs).toISOString()],
        );
        if (previa.length > 0) {
          // Lo último que pisó la carrera anterior: su celda más cercana al
          // principio de esta (el orden de las celdas no dice cuál fue la última).
          const { rows: cercanas } = await client.query(
            `SELECT cell_x, cell_y FROM cells
              WHERE owner_id = $1 AND run_id = $2
                AND cell_x BETWEEN $3 AND $4 AND cell_y BETWEEN $5 AND $6
              ORDER BY ABS(cell_x - $7) + ABS(cell_y - $8) LIMIT 1`,
            [userId, previa[0].id, primera.x - 30, primera.x + 30, primera.y - 30, primera.y + 30,
             primera.x, primera.y],
          );
          if (cercanas.length > 0) {
            const a = cercanas[0];
            const distancia = Math.abs(a.cell_x - primera.x) + Math.abs(a.cell_y - primera.y);
            if (distancia > 1 && distancia <= 30) {
              const ya = new Set(celdas.map((c: Celda) => `${c.x},${c.y}`));
              let puestas = 0;
              for (const c of cellLine(a.cell_x, a.cell_y, primera.x, primera.y)) {
                if (!ya.has(`${c.x},${c.y}`)) { celdas.push({ x: c.x, y: c.y }); puestas++; }
              }
              req.log.info({ userId, runId, previa: previa[0].id, puestas }, '[puente] carreras seguidas unidas');
            }
          }
        }
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT puente');
        req.log.warn({ err }, '[puente] no se pudo calcular; se sigue sin él');
      }
    }

    // ── Grid (v2) — process claimedCells if present ──────────────────────────
    // Coexists with the polygon logic below. v1.5.x clients send only `zones`,
    // v1.6+ clients send `claimedCells`. Server handles whichever arrives.
    // De aquí abajo, siempre `celdas` (las ya filtradas).
    let newCellCount = 0;
    let newerCellsKept = 0;
    if (celdas.length > 0) {
      // Bounding box of all claims — used to fetch existing ownership in one query.
      // Con cajaDe (un bucle) y NO con Math.min(...xs): el spread pasa cada
      // celda como un argumento y, medido en Node 20 (también dentro de un
      // handler de Fastify), revienta la pila («Maximum call stack size
      // exceeded») entre 110.000 y 120.000. El margen sobre el tope era solo
      // del 10-20 % y depende de la versión de Node. Ese fallo acababa en el
      // catch de abajo: 500 y carrera perdida igual.
      const bbox = cajaDe(celdas, 0);

      const { rows: existing } = await client.query(
        `SELECT cell_x, cell_y, owner_id, claimed_at FROM cells
         WHERE cell_x BETWEEN $1 AND $2 AND cell_y BETWEEN $3 AND $4`,
        [bbox.x0, bbox.x1, bbox.y0, bbox.y1]
      );
      const existingMap = new Map<string, { owner: string; at: number }>();
      for (const e of existing) {
        existingMap.set(`${e.cell_x},${e.cell_y}`, {
          owner: e.owner_id,
          at: e.claimed_at ? new Date(e.claimed_at).getTime() : 0,
        });
      }

      // Classify: new claims vs robos vs self-reclaims — y las que NO se tocan
      // porque alguien pasó por ellas después de esta carrera (solo ocurre con
      // importadas: una carrera de la app siempre es la más reciente).
      const robosByPrevOwner = new Map<string, { x: number; y: number }[]>();
      const toClaim: { x: number; y: number }[] = [];
      for (const c of celdas) {
        const prev = existingMap.get(`${c.x},${c.y}`);
        if (!prev) {
          newCellCount++;
        } else if (isImport && prev.at > claimAtMs) {
          newerCellsKept++;
          continue;
        } else if (prev.owner !== userId) {
          const list = robosByPrevOwner.get(prev.owner) ?? [];
          list.push({ x: c.x, y: c.y });
          robosByPrevOwner.set(prev.owner, list);
        }
        // prev.owner === userId → self-reclaim, just refresh timestamp (no count change)
        toClaim.push({ x: c.x, y: c.y });
      }

      // Batch upsert all claimed cells. ON CONFLICT transfers ownership for robos
      // and refreshes the timestamp for self-reclaims.
      // claimed_at = cuándo se pasó por la celda. El WHERE repite la regla de
      // arriba dentro de la base de datos, por si dos carreras se guardan a la vez.
      const xArr = toClaim.map(c => c.x);
      const yArr = toClaim.map(c => c.y);
      await client.query(
        `INSERT INTO cells (cell_x, cell_y, owner_id, run_id, claimed_at)
         SELECT x, y, $3::uuid, $4::uuid, COALESCE($5::timestamptz, NOW())
         FROM unnest($1::int[], $2::int[]) AS t(x, y)
         ON CONFLICT (cell_x, cell_y) DO UPDATE
         SET owner_id = EXCLUDED.owner_id, run_id = EXCLUDED.run_id, claimed_at = EXCLUDED.claimed_at
         WHERE COALESCE(cells.claimed_at, '-infinity'::timestamptz) <= EXCLUDED.claimed_at`,
        [xArr, yArr, userId, runId, isImport ? new Date(claimAtMs).toISOString() : null]
      );
      // El mapa de esta zona acaba de cambiar de dueño: tira su caché para que
      // el robo se vea al instante y no dentro de 30 segundos.
      invalidateViewportCache(toClaim);
      casillasTocadas.push(...casillasDe(toClaim));

      // Aquí solo se restan CELDAS. Los puntos de la víctima se descuentan más
      // abajo, en el bloque que recorre stolenCells (1 punto por celda). Están
      // separados desde el principio; restarlos también aquí penalizaba el
      // doble — comprobado con un robo real: 12 puntos por 6 celdas.
      for (const [prevOwnerId, robosList] of robosByPrevOwner.entries()) {
        await client.query(
          `UPDATE user_stats SET total_cells = GREATEST(0, total_cells - $2) WHERE user_id = $1`,
          [prevOwnerId, robosList.length]
        );
        const { rows: prev } = await client.query(
          `SELECT push_token, display_name, es_bot FROM users WHERE id = $1`, [prevOwnerId]
        );
        const prevName = prev[0]?.display_name ?? 'Alguien';
        for (const r of robosList) stolenCells.push({ x: r.x, y: r.y, prevOwnerId, prevOwnerName: prevName });
        if (prev[0]?.es_bot) {
          // Al EJÉRCITO CORRR se le da la vuelta a la conversación.
          //
          // El taunt solo se puede mandar a quien te ha robado A TI, y el
          // ejército no roba: así que nadie podría picarles nunca, y —lo que es
          // peor— le quitas territorio a El Galgo y no pasa absolutamente nada.
          // Un rival que no reacciona no es un rival, es decorado.
          //
          // Así que es ÉL quien te pica a ti en cuanto le quitas terreno. Es el
          // mismo mensaje que te mandaría una persona a la que acabas de robar,
          // de los diez de siempre (los de Halloween se ganan con calabazas y
          // esos no se regalan), y la app ya sabe enseñarlo y dejarte contestar.
          // Ahí empieza la conversación de verdad.
          await client.query(
            `INSERT INTO taunts (from_user_id, to_user_id, mode, taunt_id, run_id)
             VALUES ($1, $2, 'taunt', $3, $4)`,
            [prevOwnerId, userId, 1 + Math.floor(Math.random() * 10), runId],
          );
        } else {
          // Create the "robo_notif" inbox entry that the victim sees when they
          // open the app — gateway to the taunt chat. One row per robo (per
          // thief/victim/run trio). The mobile shows the existing "te han robado"
          // image popup with a "Devolver" button that opens the TauntSelector.
          await client.query(
            `INSERT INTO taunts (from_user_id, to_user_id, mode, run_id) VALUES ($1, $2, 'robo_notif', $3)`,
            [userId, prevOwnerId, runId]
          );
        }
        // Un solo aviso en el móvil mientras no abra la app: si ya tiene un
        // robo sin leer de OTRA carrera, ese aviso ya está en su móvil y este
        // nombre irá a la franja de la app. Sin esto, tras una semana sin
        // entrar le llegaban hasta 15 avisos seguidos.
        const { rowCount: yaAvisado } = await client.query(
          `SELECT 1 FROM taunts
            WHERE to_user_id = $1 AND mode = 'robo_notif' AND read_at IS NULL
              AND run_id IS DISTINCT FROM $2
            LIMIT 1`,
          [prevOwnerId, runId],
        );
        if (prev[0]?.push_token && !yaAvisado) {
          const { rows: thief } = await client.query(
            `SELECT display_name FROM users WHERE id = $1`, [userId]
          );
          sendPushNotification(
            prev[0].push_token,
            '😱 ¡Te han robado territorio!',
            // Se dice el coste en puntos a propósito: si la penalización no se ve,
            // no genera ninguna reacción. Es 1 punto por celda, mismo número.
            `${thief[0]?.display_name ?? 'Alguien'} te ha quitado ${robosList.length} ${robosList.length === 1 ? 'celda' : 'celdas'} y ${robosList.length} ${robosList.length === 1 ? 'punto' : 'puntos'}`
              // Una importada roba con horas de retraso: se dice cuándo corrió,
              // para que no parezca que alguien te está robando ahora mismo.
              + (isImport ? ` con su Apple Watch ${formatRunMoment(runStartMs)}` : '')
              + '. ¡Sal a recuperarlas!'
          );
        }
      }
    }

    if (Array.isArray(zones) && zones.length > 0) {
      for (const z of zones) {
        const coords: Coord[] = z.coords;
        const centerLat = coords.reduce((s, c) => s + c.latitude,  0) / coords.length;
        const centerLng = coords.reduce((s, c) => s + c.longitude, 0) / coords.length;

        // Bounding box del nuevo polígono para pre-filtrar candidatos
        const minLat = Math.min(...coords.map(c => c.latitude));
        const maxLat = Math.max(...coords.map(c => c.latitude));
        const minLng = Math.min(...coords.map(c => c.longitude));
        const maxLng = Math.max(...coords.map(c => c.longitude));

        // Zonas de otros usuarios cuyo centro cae en el bounding box
        const { rows: candidates } = await client.query(
          `SELECT z.id, z.owner_id, z.polygon, z.points, z.center_lat, z.center_lng,
                  u.display_name AS owner_name, u.push_token AS owner_push_token
           FROM zones z
           JOIN users u ON u.id = z.owner_id
           WHERE z.owner_id != $1
             AND z.center_lat BETWEEN $2::float AND $3::float
             AND z.center_lng BETWEEN $4::float AND $5::float`,
          [userId, minLat, maxLat, minLng, maxLng]
        );

        // Point-in-polygon: ¿el centroide de la zona rival cae dentro del nuevo polígono?
        for (const rival of candidates) {
          if (pointInPolygon(rival.center_lat ?? 0, rival.center_lng ?? 0, coords)) {
            // ROBO: transferir ownership
            await client.query('UPDATE zones SET owner_id = $1, run_id = $2 WHERE id = $3',
              [userId, runId, rival.id]);

            // Restar stats al usuario robado (nunca baja de 0)
            await client.query(
              `UPDATE user_stats
               SET total_zones  = GREATEST(0, total_zones  - 1),
                   total_points = GREATEST(0, total_points - $2)
               WHERE user_id = $1`,
              [rival.owner_id, rival.points]
            );

            stolenZones.push({ id: rival.id, ownerName: rival.owner_name, points: rival.points });

            // Notificar al usuario robado
            if (rival.owner_push_token) {
              const thiefName = (await client.query('SELECT display_name FROM users WHERE id = $1', [userId])).rows[0]?.display_name ?? 'Alguien';
              sendPushNotification(
                rival.owner_push_token,
                '😱 ¡Te han robado una zona!',
                `${thiefName} ha conquistado una de tus zonas (${rival.points} pts). ¡Sal a recuperarla!`
              );
            }
          }
        }

        // Guardar nueva zona (o actualizar si ya era nuestra y la reconquistamos)
        await client.query(
          `INSERT INTO zones (owner_id, run_id, polygon, area_km2, points, center_lat, center_lng)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [userId, runId, JSON.stringify(coords), z.area, z.points, centerLat, centerLng]
        );
      }
    }

    // ── Points engine (v1.7 economy) ─────────────────────────────────────────
    // Authoritative computation server-side. Client sends a rough estimate but
    // we ignore it. Formula:
    //   km_points   = round(distance * 10) * pb_mult   (10 pts/km, ×1.2 if PB)
    //   cell_points = new_cells * 1 + stolen_cells * 2
    //   loop_bonus  = trusted from client (it knows when loops closed)
    //   subtotal    = km_points + cell_points + loop_bonus
    //   total       = round(subtotal * streak_mult)    (×1.5 if streak ≥ 3 days)
    const kmPointsBase = Math.round((distanceKm || 0) * 10);
    const robadasPorVictima = new Map<string, number>();
    for (const sc of stolenCells) {
      robadasPorVictima.set(sc.prevOwnerId, (robadasPorVictima.get(sc.prevOwnerId) ?? 0) + 1);
    }
    // Loop bonus — AUTORITATIVO server-side (v1.10.10+). El cliente moderno
    // envía `loopClosed` (bool: ¿cerró un círculo en la carrera?). Calculamos
    // aquí el bono y NO confiamos en ningún estimate del cliente:
    //   - El territorio interior del loop ya se premia como cell_points (1/celda
    //     vía flood-fill), así que el bono es un "extra plano por cerrar", no
    //     por-celda → evita el doble conteo que tenía el sistema legacy.
    //   - 25 pts por loop; 50 si la carrera fue ≥ 3 km (premia loops grandes).
    // Compat: clientes antiguos sin `loopClosed` pero con `loopBonus` → usamos
    // su valor con clamp (cap 75). Si NO mandan ninguno de los dos → 0. Antes
    // ahí confiábamos el estimate COMPLETO del cliente (bypass anti-cheat);
    // ahora siempre recomputamos.
    const sentLoopClosed = typeof loopClosed === 'boolean';
    let safeLoopBonus = 0;
    if (sentLoopClosed) {
      safeLoopBonus = loopClosed ? (distanceKm >= 3 ? 50 : 25) : 0;
    } else if (loopBonus !== undefined) {
      safeLoopBonus = Math.max(0, Math.min(75, Math.floor(Number(loopBonus) || 0)));
    }

    // Streak: look at last_run_date. Same day = no change. Consecutive day = +1.
    // Anything else = reset to 1.
    const { rows: statsRows } = await client.query(
      'SELECT last_run_date, streak_days, best_daily_km, total_points FROM user_stats WHERE user_id = $1',
      [userId]
    );
    const prevStats = statsRows[0] || { last_run_date: null, streak_days: 0, best_daily_km: 0, total_points: 0 };
    // El día de la carrera, no el de guardarla: una importada de ayer cuenta
    // para ayer. Si es anterior a tu última carrera, la racha no se toca (ni
    // se rompe ni se mueve la fecha hacia atrás).
    // Carreras de la app: la fecha del servidor, como siempre (el reloj del
    // móvil puede ir mal). Importadas: la del entreno.
    const today = new Date(isImport ? runEndMs : nowMs); today.setUTCHours(0, 0, 0, 0);
    let newStreak = 1;
    let lastRunDay = today;
    if (prevStats.last_run_date) {
      const last = new Date(prevStats.last_run_date); last.setUTCHours(0, 0, 0, 0);
      const diffDays = Math.round((today.getTime() - last.getTime()) / 86_400_000);
      if (diffDays < 0) { newStreak = prevStats.streak_days || 1; lastRunDay = last; }
      else if (diffDays === 0) newStreak = prevStats.streak_days || 1; // same day, keep
      else if (diffDays === 1) newStreak = (prevStats.streak_days || 0) + 1; // consecutive
      // else: streak broken, newStreak stays at 1
    }
    // DOBLE PARA QUIEN EMPIEZA. Con 100 puntos o menos —que es prácticamente
    // nadie que haya corrido un par de veces— la carrera cuenta doble. Está
    // pensado para el primer empujón: quien se registra y no sale, o sale una
    // vez y ve cuatro puntos al lado de los miles de los demás, no vuelve.
    // Se apaga solo en cuanto pasa de 100, así que no hace falta gestionarlo
    // ni caduca; y se mira lo que tenía ANTES de esta carrera, para que la
    // que le hace pasar de 100 también cuente doble.
    const dobleBienvenida = Number(prevStats.total_points || 0) <= 100;
    const streakMultiplier = newStreak >= 3 ? 1.5 : 1;
    const pbMultiplier = distanceKm > (prevStats.best_daily_km || 0) ? 1.2 : 1;
    const newBestKm = Math.max(prevStats.best_daily_km || 0, distanceKm || 0);

    // Las robadas valen según a quién se las quites: el doble si va por delante
    // de ti, la mitad si va por detrás (ver `factorRobo`). Va aquí abajo porque
    // hace falta saber cuántos puntos tengo YO, y eso sale de prevStats.
    const misPuntos = Number(prevStats.total_points) || 0;
    const cellPoints = newCellCount * 1 + await puntosDeRobo(client, misPuntos, robadasPorVictima);

    const kmPoints = Math.round(kmPointsBase * pbMultiplier);
    const subtotal = kmPoints + cellPoints + safeLoopBonus;
    // Siempre recomputamos server-side (el bypass legacy que confiaba el
    // estimate del cliente se ha eliminado). clientPointsEstimate solo se usa
    // ya como valor de display optimista en el cliente, nunca aquí.
    // ── Cercos ────────────────────────────────────────────────────────────
    // Si tu territorio rodea un hueco, el hueco es tuyo, lo hayas cerrado hoy
    // o llevándolo tres días. Se mira después de apuntar las celdas de esta
    // carrera, porque es esta carrera la que puede haber cerrado el cerco.
    //
    // Da TERRITORIO, no puntos: los puntos se ganan corriendo, y un cerco
    // grande daría decenas de miles de golpe y descolocaría el ranking.
    let cercadas = 0;
    let cercadasRobadas = 0;
    let victimasCerco = new Map<string, number>();
    // Lo que ha quedado DENTRO del cerco. Se guarda para recoger también las
    // calabazas de ahí: si rodeas una manzana, lo de dentro es tuyo, y una
    // calabaza en mitad de esa manzana también. Antes solo contaban las que
    // pisabas, así que cerrabas el círculo, veías dos dentro y se quedaban
    // ahí, encima de tu propio territorio, sin poder cogerlas.
    let celdasDelCerco: Celda[] = [];
    if (celdas.length > 0) {
      // Un fallo aquí no puede costarle la carrera a nadie, y para eso no basta
      // con el catch: todo va dentro de la misma transacción, y en Postgres
      // una consulta que falla la deja ABORTADA — el COMMIT de abajo fallaba
      // igual y la carrera se perdía. El SAVEPOINT deshace solo el cerco.
      await client.query('SAVEPOINT cerco');
      try {
        // Solo la zona de esta carrera, con hasta 3 km de margen: el cerco
        // que se acaba de cerrar está aquí, y así no se repasa el territorio
        // de toda la ciudad en cada carrera. El margen se encoge si no cabe,
        // que es mejor que no mirar (antes era fijo, no cabía en cuanto la
        // carrera pasaba de 1,1 km de ancho, y se saltaba el cerco entero sin
        // decir nada: por eso hubo que dar cercos a mano desde el panel).
        const caja = cajaDeTrabajo(celdas, 300);
        if (caja) {
          const { rows: mias } = await client.query(
            `SELECT cell_x, cell_y FROM cells
              WHERE owner_id = $1 AND cell_x BETWEEN $2 AND $3 AND cell_y BETWEEN $4 AND $5`,
            [userId, caja.x0, caja.x1, caja.y0, caja.y1],
          );
          const encerradas = celdasEncerradas(
            mias.map((c: any) => ({ x: c.cell_x, y: c.cell_y })), caja,
          );
          if (encerradas.length > MAX_CELDAS_CERCO) {
            // Callarse es lo peor que se puede hacer aquí: el corredor cierra
            // su vuelta, no pasa nada y no sabe por qué. Se le dice — y como
            // el aviso queda en la tabla, sale también en la lista del panel,
            // así que se entera quien lleva el juego.
            req.log.warn(
              { userId, encerradas: encerradas.length },
              '[cerco] demasiado grande, no se rellena',
            );
            // Sin .catch propio: si falla, que lo deshaga el SAVEPOINT. Tragarse
            // aquí el error dejaba la transacción abortada.
            await avisarCercoEnorme(client, userId, encerradas.length);
          } else if (encerradas.length > 0) {
            const cerco = await ocuparCercadas(client, userId, encerradas, runId);
            cercadas = cerco.total;
            cercadasRobadas = cerco.robadas;
            victimasCerco = cerco.victimas;
            celdasDelCerco = encerradas;
            casillasTocadas.push(...casillasDe(encerradas));
          }
        } else {
          req.log.warn(
            { userId, celdas: celdas.length },
            '[cerco] la carrera abarca más de 10 km de lado, no se mira el cerco',
          );
          // Si además se quedó lo de dentro sin apuntar, el corredor vería
          // desaparecer su vuelta sin saber por qué: mismo aviso que un cerco
          // que no cabe.
          if (dentroSinApuntar > 0) await avisarCercoEnorme(client, userId, dentroSinApuntar);
        }
        await client.query('RELEASE SAVEPOINT cerco');
      } catch (e) {
        // Si esto también falla, la transacción ya no tiene arreglo: que salte
        // al catch de fuera (ROLLBACK, la app guarda la copia y reintenta).
        await client.query('ROLLBACK TO SAVEPOINT cerco');
        cercadas = 0;
        cercadasRobadas = 0;
        victimasCerco = new Map();
        celdasDelCerco = [];
        req.log.warn({ err: String(e) }, '[cerco] no se pudo calcular; se guarda la carrera sin él');
      }
    }

    // Objetos del mapa (calabazas): los recoge el SERVIDOR mirando por dónde
    // ha pasado la carrera, así que la app no puede inventarse ninguno. Sus
    // puntos se suman al final, sin multiplicadores: 200 son 200, y así el
    // corredor puede echar la cuenta de cabeza.
    // El interruptor de Halloween manda TAMBIÉN aquí, no solo en lo que pinta
    // la app. Sin esto, durante la prueba del 2-oct fausrunner se llevó una
    // calabaza corriendo: no podía verla —ni tenía la versión— pero el
    // servidor se la dio igual y le sumó los 200 puntos.
    let halloweenLeToca = false;
    if (celdas.length > 0) {
      const valorHw = await valorAjuste('halloween');
      if (valorHw === 'si') halloweenLeToca = true;
      else if (valorHw.startsWith('prueba:')) {
        const { rows: yo } = await client.query('SELECT display_name FROM users WHERE id = $1', [userId]);
        halloweenLeToca = ajusteLeToca(valorHw, yo[0]?.display_name ?? null);
      }
    }
    // Los logos de las campañas NO dependen de ese interruptor: van por su
    // propio reto (LOGO_ES_SUYO). Antes la recogida entera colgaba de
    // Halloween, y al apagarlo los logos se habrían seguido viendo en el mapa
    // sin poder cogerse (visto el 6-nov, antes de apagarlo).
    let tieneRetos = false;
    if (celdas.length > 0 && !halloweenLeToca) {
      const { rows: retos } = await client.query(
        `SELECT 1 FROM campana_apuntados a JOIN campanas c ON c.tipo = a.tipo
          WHERE a.user_id = $1 AND c.modo <> 'no' LIMIT 1`, [userId]);
      tieneRetos = retos.length > 0;
    }
    const objetos = halloweenLeToca || tieneRetos
      ? await recoger(client, userId, celdas, new Date(isImport ? runEndMs : nowMs), celdasDelCerco, halloweenLeToca)
      : [];
    const puntosObjetos = objetos.reduce((n: number, o: Objeto) => n + o.puntos, 0);
    // Separados para el resumen: una carrera con una calabaza y un zombi suma
    // -300, y enseñar "Calabazas (2) -300" no lo entendería nadie. Son dos
    // líneas distintas, una en verde y otra en rojo.
    const calabazasCogidas = objetos.filter((o: Objeto) => o.tipo === 'calabaza');
    const fantasmasPisados = objetos.filter((o: Objeto) => o.tipo === 'fantasma');

    // Una celda vale lo mismo la pises o la rodees: +1 si estaba libre, +2 si
    // se la quitas a alguien (y a ese se le resta 1, como en cualquier robo).
    // Van dentro del subtotal, así que la racha y el ×2 de los primeros pasos
    // les afectan igual que a las celdas pisadas.
    // En el cerco, igual: las celdas de otros valen según quién va por delante.
    const puntosCercoRobo = await puntosDeRobo(client, misPuntos, victimasCerco);
    const puntosCerco = (cercadas - cercadasRobadas) + puntosCercoRobo;
    /** Tope de puntos por carrera.
     *
     *  El TERRITORIO no se toca: corre lo que quieras y todo lo que pises es
     *  tuyo. Lo que se limita son los PUNTOS, que son los que ordenan el
     *  ranking.
     *
     *  Hace falta porque un cerco grande los dispara: el 3-oct una carrera de
     *  13 km cerró 8,8 km² y dio 127.494 puntos de golpe, cuando una buena
     *  carrera normal ronda los 5.000. Una sola vuelta decidía la
     *  clasificación de todos.
     *
     *  El tope ya no es un número fijo: SE GANA CORRIENDO. Eran 8.000 para
     *  todos, y el 4-oct una carrera de 3,4 km se llevó los 8.000 enteros
     *  —casi todo de un cerco— lo mismo que quien se hace diez kilómetros.
     *  Premiaba igual la vuelta a la manzana bien dada que la paliza.
     *
     *  Ahora son 2.000 puntos por kilómetro recorrido, con un techo de 20.000:
     *
     *      3,4 km →  6.800      10 km → 20.000
     *      5   km → 10.000      20 km → 20.000 (el techo)
     *
     *  Casi nadie lo nota: una carrera normal ronda los 5.000 y solo lo toca
     *  quien cierra un cerco gordo, que es justo para lo que está. */
    const TOPE_POR_KM = 2000;
    const TECHO_CARRERA = 20000;
    const MAX_PUNTOS_CARRERA = Math.min(
      Math.max(Math.round(distanceKm * TOPE_POR_KM), TOPE_POR_KM),
      TECHO_CARRERA,
    );
    // Las calabazas van POR FUERA del tope, a propósito. Doscientos puntos son
    // doscientos puntos: si entraran dentro, quien cierra un cerco gordo ya
    // estaría topado y las calabazas que cogiera no le darían nada — sales a
    // buscarlas, pillas cuatro, y no ves los 800 por ningún lado. Además
    // tienen su propio ranking (el de la pestaña de Retos, que cuenta
    // calabazas y no puntos), así que son un juego aparte y así se comportan.
    const puntosCarrera =
      Math.round((subtotal + puntosCerco) * streakMultiplier * (dobleBienvenida ? 2 : 1));
    const puntosBrutos = puntosCarrera + puntosObjetos;
    // Nunca por debajo de cero: pisar zombis puede dejarte la carrera en nada,
    // pero no en deuda. Salir a correr jamás te puede costar puntos.
    const authoritativePoints = Math.max(0, Math.min(puntosCarrera, MAX_PUNTOS_CARRERA) + puntosObjetos);
    if (puntosCarrera > MAX_PUNTOS_CARRERA) {
      req.log.info(
        { userId, puntosCarrera, dados: MAX_PUNTOS_CARRERA, km: distanceKm, calabazas: puntosObjetos },
        '[puntos] carrera por encima del tope (las calabazas van aparte)',
      );
    }

    // Persist the recomputed points on the run row (we inserted with the
    // client's estimate earlier).
    await client.query(`UPDATE runs SET points = $1 WHERE id = $2`, [authoritativePoints, runId]);

    // Robos: deduct 1 pt per stolen cell from each previous owner (in addition
    // to the cell ownership transfer + total_cells decrement above). 1 pt feels
    // like a light enough castigo — territory loss is the real penalty.
    if (stolenCells.length > 0) {
      // Re-group by previous owner to batch the deduction.
      const robbedByOwner = new Map<string, number>();
      for (const sc of stolenCells) {
        robbedByOwner.set(sc.prevOwnerId, (robbedByOwner.get(sc.prevOwnerId) || 0) + 1);
      }
      for (const [prevOwnerId, count] of robbedByOwner.entries()) {
        await client.query(
          `UPDATE user_stats SET total_points = GREATEST(0, total_points - $2) WHERE user_id = $1`,
          [prevOwnerId, count]
        );
      }
    }

    await client.query(
      `UPDATE user_stats
       SET total_zones    = total_zones  + $2,
           total_points   = total_points + $3,
           total_km       = total_km     + $4,
           total_runs     = total_runs   + 1,
           total_steals   = COALESCE(total_steals, 0) + $5,
           total_cells    = COALESCE(total_cells,  0) + $6,
           last_run_date  = $7::date,
           streak_days    = $8,
           best_daily_km  = $9
       WHERE user_id = $1`,
      [userId, zonesCount, authoritativePoints, distanceKm,
       stolenZones.length + stolenCells.length, newCellCount + cercadas,
       lastRunDay.toISOString().slice(0, 10), newStreak, newBestKm]
    );

    // Por cada objeto comido nace otro, para que el mapa no se quede pelado el
    // primer día. Nace en la misma zona (caja de 5 km alrededor), no al otro
    // lado del país.
    //
    // Pero TARDA 10 MINUTOS EN APARECER: si naciera al momento, lo rentable
    // sería dar vueltas en corto por la zona recogiendo lo que va saliendo, y
    // esto va de salir a correr, no de hacer caja en una manzana. Con la
    // espera, seguir corriendo por otro lado renta más que quedarse.
    //
    // Si falla, la carrera se guarda igual: es un extra.
    for (const o of objetos) {
      // Los fantasmas NO renacen por su cuenta: nacen con su calabaza y se
      // quedan con ella. Uno suelto por la ciudad no significa nada, y además
      // renacería con el mismo premio que el que acabas de pisar, con lo que
      // bastaría con acordarse de cuál era bueno.
      if (o.tipo === 'fantasma') continue;
      const radio = 500; // celdas = 5 km
      const esLogo = !DE_HALLOWEEN.includes(o.tipo);
      const desde = new Date(Date.now() + (esLogo ? ESPERA_REAPARICION_LOGO_MS : ESPERA_REAPARICION_MS));
      const hasta = objetoHasta(o);
      // El logo de una campaña renace DENTRO de su zona, no a 5 km de donde
      // estaba: si no, a fuerza de cogerlos acabarían fuera del barrio. Y
      // primero se intenta CERCA de donde estaba (RADIO_RENACER_LOGO), para
      // que el reto no se vaya moviendo de barrio a fuerza de cogerlos.
      const campana = esLogo ? await campanaDe(o.tipo).catch(() => null) : null;
      // Un logo fijo (delante de la tienda) vuelve a SU casilla, no a otra.
      if (esLogo && esLogoFijo(campana, o.x, o.y)) {
        await renacerLogoFijo(client, o, hasta, ESPERA_REAPARICION_LOGO_MS);
        continue;
      }
      const zonaReto = zonaDeCampana(campana, o.x, o.y);
      const cajaEntera = zonaReto?.caja ?? { x0: o.x - radio, x1: o.x + radio, y0: o.y - radio, y1: o.y + radio };
      // Y dentro de la línea del término, si la tiene (5-dic-2026): cerca del
      // borde, el rectángulo lo mandaba a Rubí o a Collserola.
      const dentro = filtroDeZona(zonaReto);
      let nuevas: { x: number; y: number }[] = [];
      if (esLogo) {
        const cerca = {
          x0: Math.max(cajaEntera.x0, o.x - RADIO_RENACER_LOGO), x1: Math.min(cajaEntera.x1, o.x + RADIO_RENACER_LOGO),
          y0: Math.max(cajaEntera.y0, o.y - RADIO_RENACER_LOGO), y1: Math.min(cajaEntera.y1, o.y + RADIO_RENACER_LOGO),
        };
        nuevas = await sembrar(client as any, {
          cuantos: 1, tipo: o.tipo, puntos: o.puntos, heredaDoble: o.doble, desde, hasta, caja: cerca, dentro,
        }).catch(() => [] as { x: number; y: number }[]);
      }
      if (nuevas.length === 0) {
        nuevas = await sembrar(client as any, {
          cuantos: 1, tipo: o.tipo, puntos: o.puntos, heredaDoble: o.doble, desde, hasta, caja: cajaEntera, dentro,
        }).catch(() => [] as { x: number; y: number }[]);
      }
      // Y la calabaza que nace trae sus fantasmas, con premios nuevos.
      if (o.tipo === 'calabaza' && nuevas.length > 0) {
        await sembrarFantasmas(client as any, {
          calabazas: nuevas, desde, hasta, premios: PREMIOS_FANTASMA,
        }).catch(() => 0);
      }
    }

    if (victimasCerco.size > 0) {
      const { rows: yo } = await client.query('SELECT display_name FROM users WHERE id = $1', [userId]);
      await avisarCercados(client, victimasCerco, yo[0]?.display_name ?? 'Alguien');
    }

    // Check and unlock achievements
    await checkAchievements(client, userId);

    // Las tiras precalculadas de lo que ha tocado la carrera, dentro de la
    // misma transacción (con su SAVEPOINT: si falla, la carrera se guarda
    // igual y esas casillas se sirven al vuelo).
    const casillasCarrera = juntarCasillas(casillasTocadas);
    await recalcularCasillasConRed(client, casillasCarrera, req.log);

    await client.query('COMMIT');
    // Otra vez DESPUÉS del commit: la invalidación de arriba va antes, y un
    // vistazo al mapa entre medias habría vuelto a guardar lo viejo en caché.
    invalidarCasillas(casillasCarrera);
    return reply.status(201).send({
      runId,
      stolenZones,
      stolenCells,
      newCellCount,
      // Celdas de la carrera que se quedan con quien pasó por ellas después.
      newerCellsKept,
      points: authoritativePoints,
      // Lo que se ha encontrado por el camino. La app lo enseña al terminar.
      objetos,
      // Celdas ganadas por cerrar un cerco con el territorio que ya tenías.
      cercadas,
      cercadasRobadas,
      breakdown: {
        kmPoints,
        cellPoints,
        newCells: newCellCount,
        stolenCells: stolenCells.length,
        loopBonus: safeLoopBonus,
        streakMultiplier,
        pbMultiplier,
        streakDays: newStreak,
        beatPB: pbMultiplier > 1,
        // Para que la app pueda enseñar de dónde sale el ×2 en vez de un
        // número que no cuadra con el desglose.
        dobleBienvenida,
        objetos: objetos.length,
        puntosObjetos,
        calabazas: calabazasCogidas.length,
        puntosCalabazas: calabazasCogidas.reduce((n: number, o: Objeto) => n + o.puntos, 0),
        // Los fantasmas van uno a uno: cada uno te ha dado una cosa distinta
        // (nada, −1.000 o +500) y el resumen los enseña por separado, que es
        // donde está la gracia de truco o trato.
        fantasmas: fantasmasPisados.map((o: Objeto) => o.puntos),
        puntosFantasmas: fantasmasPisados.reduce((n: number, o: Objeto) => n + o.puntos, 0),
        // Los logos de una campaña de marca, con su nombre: sin esta línea la
        // app no podría explicar de dónde salen esos puntos (§9, el desglose).
        campana: await (async () => {
          const suyos = objetos.filter((o: Objeto) => !['calabaza', 'fantasma', 'zombi'].includes(o.tipo));
          if (suyos.length === 0) return null;
          // Con varios retos a la vez, una carrera puede coger logos de más de uno.
          const unoSolo = suyos.every((o: Objeto) => o.tipo === suyos[0].tipo);
          const c = unoSolo ? await campanaDe(suyos[0].tipo).catch(() => null) : null;
          return {
            nombre: c ? c.nombre : 'Logos',
            cuantos: suyos.length,
            puntos: suyos.reduce((n: number, o: Objeto) => n + o.puntos, 0),
          };
        })(),
        cercadas,
        cercadasRobadas,
        puntosCerco,
        // El tope y si ha mordido. Sin esto, quien cierra un cerco ve un total
        // que no cuadra con ninguna línea del desglose y no entiende nada: el
        // 4-oct una carrera dio 8.000 y las líneas visibles sumaban 1.847.
        tope: MAX_PUNTOS_CARRERA,
        topeAplicado: puntosCarrera > MAX_PUNTOS_CARRERA,
        // Lo que habría dado la carrera sin tope, SIN contar calabazas: son las
        // que se comparan con el tope, y las calabazas se suman después.
        puntosBrutos: puntosCarrera,
      },
    });
  } catch (err) {
    await client.query('ROLLBACK');
    return reply.status(500).send({ error: String(err) });
  } finally {
    client.release();
  }
});

/** Lista paginada de las carreras del usuario. `?limit` y `?offset` opcionales
 *  (defaults: 30 y 0). Devuelve también `total` para que el cliente pueda
 *  decidir si pedir más. */
app.get('/runs/my', { preHandler: requireAuth }, async (req: any, reply) => {
  const q = req.query as any;
  const limit = Math.min(Math.max(parseInt(q.limit ?? '30', 10) || 30, 1), 100);
  const offset = Math.max(parseInt(q.offset ?? '0', 10) || 0, 0);
  const [rowsRes, countRes] = await Promise.all([
    db.query(
      `SELECT id, distance_km, duration_secs, points, zones_count, created_at, source
       FROM runs WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [req.userId, limit, offset]
    ),
    db.query(`SELECT COUNT(*)::int AS total FROM runs WHERE user_id = $1`, [req.userId]),
  ]);
  return reply.send({ runs: rowsRes.rows, total: countRes.rows[0]?.total ?? 0, limit, offset });
});

// ── Stats ─────────────────────────────────────────────────────────────────────

/** GET /territory/:userId — el marcador de territorio de un corredor.
 *
 *  Sirve tanto para tu propio perfil como para el de un rival al tocar su
 *  zona en el mapa, así que devuelve lo mismo en ambos casos.
 *
 *  Los porcentajes se miden sobre el territorio YA CONQUISTADO, no sobre la
 *  superficie real del municipio ni de España. Es una decisión, no un atajo:
 *  medido contra el terreno real, el mejor corredor tiene el 0,46% de su
 *  ciudad y el 0,000122% de España — números que no dicen nada y que no van a
 *  mejorar, porque España son 505.990 km2. Contado sobre lo conquistado, ese
 *  mismo corredor tiene el 69% de Valencia y es el nº 2 del país: eso sí se
 *  entiende y se persigue.
 *
 *  Y tiene un efecto buscado: tu porcentaje BAJA cuando entra gente nueva a
 *  tu ciudad, aunque nadie te robe. Empuja a salir a correr.
 *
 *  Además va el área absoluta, que es el dato honesto y no depende de con
 *  quién te compares. */
/** La ficha de un corredor: lo que ves al tocarlo en el ranking o al tocar su
 *  territorio en el mapa. Solo lo que ya es público dentro del juego —nombre,
 *  ciudad, foto, grito y sus números—, nunca el email ni por dónde corre. */
app.get('/users/:id/ficha', { preHandler: requireAuth }, async (req: any, reply) => {
  const { id } = req.params as any;
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) return reply.status(400).send({ error: 'id no válido' });
  const { rows } = await db.query(
    `SELECT u.id, u.display_name, u.city, u.war_cry,
            COALESCE(s.total_zones, 0)  AS zonas,
            COALESCE(s.total_km, 0)     AS km,
            COALESCE(s.total_runs, 0)   AS carreras,
            COALESCE(s.total_points, 0) AS puntos,
            COALESCE(s.total_cells, 0)  AS celdas,
            COALESCE(s.streak_days, 0)  AS racha
       FROM users u LEFT JOIN user_stats s ON s.user_id = u.id
      WHERE u.id = $1`,
    [id],
  );
  if (rows.length === 0) return reply.status(404).send({ error: 'No existe ese corredor' });
  const r = rows[0];
  const fotos = await ownerAvatars([r.id], req.log);
  return reply.send({
    id: r.id,
    name: r.display_name,
    city: r.city,
    warCry: r.war_cry,
    avatar: fotos[r.id]?.avatar ?? null,
    zonas: r.zonas,
    km: Number(r.km),
    carreras: r.carreras,
    puntos: r.puntos,
    // Cada celda son 10×10 m: 100 celdas = una hectárea.
    hectareas: Number(r.celdas) / 100,
    racha: r.racha,
    mine: r.id === req.userId,
  });
});

app.get('/territory/:userId', { preHandler: requireAuth }, async (req: any, reply) => {
  const { userId } = req.params as any;
  if (!/^[0-9a-f-]{36}$/i.test(String(userId))) {
    return reply.status(400).send({ error: 'userId no válido' });
  }

  // Sin avatar_url a propósito: las fotos se guardan como la imagen entera en
  // base64 (hasta 2,3 MB) y esta respuesta solo debería llevar números. Quien
  // la necesita ya la tiene por otra vía — el mapa la manda en `owners` y el
  // perfil propio la tiene en su ficha.
  const { rows: u } = await db.query(
    'SELECT display_name, city FROM users WHERE id = $1',
    [userId],
  );
  if (u.length === 0) return reply.status(404).send({ error: 'Usuario no encontrado' });
  const user = u[0];

  // La ciudad se guarda como texto libre, así que "Valencia" y "València"
  // conviven. Se comparan sin distinguir mayúsculas ni acentos (unaccent no
  // está disponible, así que se normaliza a mano lo que aparece de verdad).
  const cityKey = (user.city ?? '').trim();

  const [mine, cityTotal, national, ranking] = await Promise.all([
    db.query('SELECT count(*)::int n FROM cells WHERE owner_id = $1', [userId]),
    cityKey
      ? db.query(
          `SELECT count(*)::int n FROM cells c JOIN users u ON u.id = c.owner_id
            WHERE corrr_ciudad(u.city) = corrr_ciudad($1)`,
          [cityKey],
        )
      : Promise.resolve({ rows: [{ n: 0 }] } as any),
    db.query('SELECT count(*)::int n FROM cells', []),
    db.query(
      `SELECT owner_id, count(*)::int n FROM cells GROUP BY owner_id ORDER BY n DESC`,
      [],
    ),
  ]);

  const cells = mine.rows[0]?.n ?? 0;
  const cityCells = cityTotal.rows[0]?.n ?? 0;
  const allCells = national.rows[0]?.n ?? 0;
  const pos = ranking.rows.findIndex((r: any) => r.owner_id === userId);

  return reply.send({
    displayName: user.display_name,
    city: cityKey || null,
    cells,
    // Cada celda son 10x10 m = 100 m2. Se manda en metros cuadrados y que
    // decida el cliente cómo presentarlo (m2 o hectáreas según tamaño).
    areaM2: cells * 100,
    citySharePct: cityCells > 0 ? Math.round((cells / cityCells) * 100) : null,
    nationalSharePct: allCells > 0 ? Math.round((cells / allCells) * 1000) / 10 : 0,
    nationalRank: pos >= 0 ? pos + 1 : null,
    nationalTotal: ranking.rows.length,
  });
});

app.get('/stats/me', { preHandler: requireAuth }, async (req: any, reply) => {
  const [statsRes, runsRes] = await Promise.all([
    db.query(
      // total_steals lo usamos en mobile para el desbloqueo progresivo de
      // taunts (cada 10 robos desbloquea el siguiente mensaje y respuesta).
      `SELECT total_zones, total_points, total_km, total_runs,
              COALESCE(bonus_xp, 0)     AS bonus_xp,
              COALESCE(total_steals, 0) AS total_steals
       FROM user_stats WHERE user_id = $1`,
      [req.userId]
    ),
    db.query(
      'SELECT id, distance_km, duration_secs, points, zones_count, created_at FROM runs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [req.userId]
    ),
  ]);
  const base = statsRes.rows[0] ?? { total_zones: 0, total_points: 0, total_km: 0, total_runs: 0, bonus_xp: 0, total_steals: 0 };
  // XP final = puntos/100 (parte entera) + bonus_xp (regalado por completar perfil, etc.)
  const total_xp = Math.floor((base.total_points || 0) / 100) + (base.bonus_xp || 0);
  return reply.send({ stats: { ...base, total_xp }, runs: runsRes.rows });
});

// ── Zones ─────────────────────────────────────────────────────────────────────

// Mis zonas (para cargar el mapa al abrir la app)
app.get('/zones/my', { preHandler: requireAuth }, async (req: any, reply) => {
  const { rows } = await db.query(
    `SELECT id, polygon, area_km2, points, center_lat, center_lng, conquered_at
     FROM zones WHERE owner_id = $1 ORDER BY conquered_at DESC`,
    [req.userId]
  );
  return reply.send(rows);
});

// Zonas cercanas de otros usuarios (para ver el territorio rival)
app.get('/zones/nearby', { preHandler: requireAuth }, async (req: any, reply) => {
  const { lat, lng, radius = 0.05 } = req.query as any; // radius en grados (~5 km)
  if (!lat || !lng) return reply.status(400).send({ error: 'lat y lng requeridos' });

  const { rows } = await db.query(
    `SELECT z.id, z.polygon, z.area_km2, z.points, z.center_lat, z.center_lng,
            z.conquered_at,
            z.owner_id,
            u.display_name AS owner_name,
            (z.owner_id = $1) AS is_mine
     FROM zones z
     JOIN users u ON u.id = z.owner_id
     WHERE z.center_lat BETWEEN ($2::float - $4::float) AND ($2::float + $4::float)
       AND z.center_lng BETWEEN ($3::float - $4::float) AND ($3::float + $4::float)
     LIMIT 200`,
    [req.userId, parseFloat(lat), parseFloat(lng), parseFloat(radius)]
  );
  return reply.send(rows);
});

// ── Cells (grid territory, v2) ───────────────────────────────────────────────

/** Return all claimed cells inside a lat/lng viewport. Used by the mobile map. */
// ── Caché del mapa ───────────────────────────────────────────────────────────
// /cells/viewport es la consulta caliente: se dispara cada vez que alguien
// mueve el mapa e iba directa a la base de datos. Es lo primero que se
// atascará al crecer, así que la cacheamos.
//
// Dos decisiones que la hacen realmente útil:
//
//   · CUADRÍCULA. Si la clave fuese el viewport exacto, cada pixel de
//     desplazamiento generaría una clave distinta y el caché no acertaría
//     jamás. Redondeamos la caja hacia fuera a múltiplos de VIEWPORT_TILE
//     celdas: los encuadres parecidos caen en la misma casilla y comparten
//     resultado.
//
//   · SIN "is_mine". La consulta marcaba qué celdas son tuyas, lo que haría
//     el caché privado de cada usuario y por tanto casi inservible. Ahora
//     guardamos los dueños en crudo —iguales para todos— y el "es mía" se
//     calcula al responder. Así un barrio se consulta una vez y sirve a
//     todos los que lo miren.
//
// En memoria del proceso, no en Redis: con una sola réplica en Railway es más
// rápido (sin salto de red) y no añade otra pieza que pueda fallar. Si algún
// día hay varias réplicas, cada una tendrá su copia — sigue funcionando, solo
// que con menos aciertos, y ahí sí compensaría Redis.
const VIEWPORT_TILE = CASILLA_TIRAS;    // celdas por lado (≈1,3 km), la misma casilla que tiras_casilla
// 5 minutos (antes 30 s). Se puede porque la entrada se tira en cuanto una
// carrera o un cerco tocan la casilla (invalidarCasillas, también DESPUÉS del
// COMMIT, que entre la invalidación y el commit otro vistazo la rellenaba con
// lo viejo), así que lo que ya no cambia se sirve de memoria durante minutos.
const VIEWPORT_TTL_MS = 5 * 60_000;
// Tope de celdas por respuesta. Estaba en 5.000 y se quedó corto: con la
// cuña de KarolK (47.000 celdas) en el Eixample, la casilla de la Sagrada
// Família tenía 25.294, y como salían ordenadas por cell_x, las que pasaban
// del tope eran las del este — el mapa cortaba todo el territorio con una
// recta vertical en la longitud 2,17298 (Ibanto, 21-sep: "la diagonal que
// cruza los edificios"). Ahora el tope es mucho más alto y, si se alcanza,
// se quedan fuera las celdas MÁS LEJANAS al centro, no las del este.
const VIEWPORT_MAX_CELLS = 40_000;
// Menos entradas que antes y en formato compacto: una casilla densa son
// decenas de miles de celdas, y como objetos sueltos ocuparían varios MB
// cada una.
const VIEWPORT_CACHE_MAX = 120;
type ViewportEntry = {
  expires: number;
  /** 4 enteros por celda: x, y, índice del dueño, claimed_at en segundos. */
  datos: Int32Array;
  n: number;
  duenos: { id: string; name: string | null; warCry: string | null; color: string }[];
};
const viewportCache = new Map<string, ViewportEntry>();

// ── Formato "tiras" (app 1.11.10+) ───────────────────────────────────────────
// En vez de una fila por celda, una fila por TIRA: celdas seguidas de un mismo
// dueño en una misma fila del mapa ("de x0 a x1 en la fila y, todo de
// Ibanto"). La casilla de la Sagrada Família son 25.294 celdas y 1.072 tiras.
// Con eso no hace falta ningún tope: aunque una zona se llene entera, la
// respuesta sigue siendo pequeña. Era el tope lo que cortaba el mapa con una
// recta vertical (21-sep).
//
// El formato viejo se mantiene para las apps ya instaladas.
type StripsEntry = {
  expires: number;
  /** 4 enteros por tira: índice del dueño, y, x0, x1. */
  tiras: Int32Array;
  n: number;
  duenos: Dueno[];
};
const stripsCache = new Map<string, StripsEntry>();
// Red de seguridad para la memoria del servidor, no un límite de uso: hoy hay
// 95.000 celdas en TODA España (21-sep-2026). Si algún día una sola pantalla
// llega a esto, avisa en el registro y hay que repensarlo (bajar el zoom
// máximo con territorio, o tiras precalculadas en la base de datos).
const STRIPS_MAX_CELLS = 400_000;

/** Foto (miniatura) de cada dueño, una vez por dueño y no por celda. */
/** El color de un corredor en el mapa, a partir de su número de alta.
 *
 *  Se usa el ÁNGULO ÁUREO (137,5°): es la forma conocida de repartir N tonos
 *  por el círculo de modo que cada nuevo color caiga en el hueco más grande
 *  que queda. Con un hash del identificador, que es lo que había, el reparto
 *  es aleatorio y por el problema del cumpleaños se amontonan: once de
 *  veintiún corredores salían verdes.
 *
 *  Además la luminosidad alterna entre tres niveles, así que dos tonos
 *  parecidos se distinguen igual por claro/oscuro.
 *
 *  Se salta la franja 0-50° (el rojo-naranja), que es el color del territorio
 *  propio. */
function colorDeCorredor(idx: number): string {
  // El ángulo áureo se reparte sobre el círculo ENTERO y luego se comprime a
  // la franja libre. Haciendo el módulo directamente sobre 310 se pierde la
  // propiedad y vuelven a juntarse: medido con 21 corredores, 2,4° de
  // separación mínima en vez de 10,7°.
  const tono = 50 + ((idx * 137.508) % 360) * (310 / 360);
  const luz = [0.46, 0.58, 0.70][idx % 3];
  const a = 0.72 * Math.min(luz, 1 - luz);
  const canal = (n: number) => {
    const k = (n + tono / 30) % 12;
    const v = luz - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
    return Math.round(255 * v).toString(16).padStart(2, '0');
  };
  return `#${canal(0)}${canal(8)}${canal(4)}`;
}

/** Cuánto vale quitarle una celda a alguien, según quién va por delante.
 *
 *  Robar al que te saca ventaja vale el DOBLE; robar al que va por detrás, la
 *  MITAD. Sin esto el que manda se desmarca solo: cuanto más territorio tiene,
 *  más hay que quitarle para alcanzarlo, y además es a quien más fácil le
 *  resulta seguir quitando a los demás.
 *
 *  La franja del ±20% evita que dos que van parejos se pasen el multiplicador
 *  de uno a otro por cuatro puntos de diferencia. */
function factorRobo(puntosMios: number, puntosSuyos: number): number {
  if (puntosSuyos > puntosMios * 1.2) return 2;
  if (puntosSuyos < puntosMios * 0.8) return 0.5;
  return 1;
}

/** Los puntos de un puñado de celdas robadas, mirando a quién se le quitan.
 *  Base de 2 por celda, multiplicada por el factor de cada víctima. */
async function puntosDeRobo(
  cliente: { query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }> },
  puntosMios: number,
  porVictima: Map<string, number>,
): Promise<number> {
  if (porVictima.size === 0) return 0;
  const { rows } = await cliente.query(
    `SELECT s.user_id, s.total_points, u.es_bot
       FROM user_stats s JOIN users u ON u.id = s.user_id
      WHERE s.user_id = ANY($1::uuid[])`,
    [[...porVictima.keys()]],
  );
  const suyos = new Map<string, number>(rows.map((r: any) => [r.user_id, Number(r.total_points) || 0]));
  const bots = new Set<string>(rows.filter((r: any) => r.es_bot).map((r: any) => r.user_id));
  let total = 0;
  for (const [victima, n] of porVictima) {
    // Al EJÉRCITO CORRR se le quita territorio al precio normal, ×1.
    //
    // Si no, saldría ×0,5 siempre: ellos tienen 0 puntos, así que van por
    // detrás de todo el mundo y la regla de "robar al que va por detrás vale
    // la mitad" les aplicaría a todos. Quitarles el barrio pagaría la mitad
    // que a cualquiera — justo al revés de lo que queremos, que es que
    // apetezca ir a por ellos.
    const factor = bots.has(victima) ? 1 : factorRobo(puntosMios, suyos.get(victima) ?? 0);
    total += n * 2 * factor;
  }
  return Math.round(total);
}

// Caché de las fotos del mapa, por corredor (24-oct-2026). ownerAvatars se
// ejecuta en CADA /cells/viewport y antes iba siempre a la base de datos, y
// además pedía avatar_url —la foto ENTERA en base64, hasta 2,4 MB— aunque ya
// hubiera miniatura: el segundo mayor gasto de datos de salida de Supabase
// después del territorio. Ahora la foto de cada uno se pide una vez cada
// AVATAR_TTL_MS y se borra en cuanto cambia (PUT /users/me) o se borra la
// cuenta. Se guarda también a quien NO tiene foto (avatar null), para no
// volver a preguntar por él en cada movimiento del mapa.
//
// En memoria del proceso, como el caché del mapa: hay una réplica en Railway.
// Si algún día hay varias, un cambio de foto podría tardar hasta
// AVATAR_TTL_MS en verse en las otras; nada peor.
const AVATAR_TTL_MS = 30 * 60_000;
// Si la miniatura no se puede hacer (fotos HEIC raras) se manda la ORIGINAL,
// de hasta 2,4 MB: con 30 min serían hasta 115 MB al día por una sola foto
// si alguien mira esa zona sin parar. Como toda foto nueva entra por
// PUT /users/me, que borra la entrada, aquí se puede guardar mucho más.
const AVATAR_TTL_ORIGINAL_MS = 6 * 3600_000;
// Red de seguridad de memoria: hoy son 54 personas y casi todas miniaturas de
// pocos KB. Al llegar aquí se vacía entera y se vuelve a llenar sola.
const AVATAR_CACHE_MAX = 5_000;
const avatarCache = new Map<string, { avatar: string | null; expires: number }>();
// Sube cada vez que se olvida una foto. Una consulta que empezó ANTES de un
// cambio de foto no puede guardar en la caché lo que leyó (sería la foto
// vieja durante 20 minutos).
let avatarEpoch = 0;
function olvidarAvatar(userId: string) {
  avatarEpoch++;
  avatarCache.delete(userId);
}

async function ownerAvatars(ownerIds: string[], log: any): Promise<Record<string, { avatar: string | null }>> {
  const owners: Record<string, { avatar: string | null }> = {};
  if (ownerIds.length === 0) return owners;
  const ahora = Date.now();
  const faltan: string[] = [];
  for (const id of ownerIds) {
    const c = avatarCache.get(id);
    if (c && c.expires > ahora) {
      // Mismo criterio que la consulta: quien no tiene foto no sale en owners.
      if (c.avatar !== null) owners[id] = { avatar: c.avatar };
    } else {
      faltan.push(id);
    }
  }
  if (faltan.length === 0) return owners;

  const epoch = avatarEpoch;
  // avatar_url SOLO si no hay miniatura: con el CASE, Postgres ni lee ni manda
  // la foto grande de quien ya tiene la pequeña. El filtro `IS NOT NULL` no
  // necesita abrir la foto (mira si es nula, no su contenido).
  const av = await db.query(
    `SELECT id, avatar_thumb, CASE WHEN avatar_thumb IS NULL THEN avatar_url END AS avatar_url
       FROM users WHERE id = ANY($1::uuid[]) AND avatar_url IS NOT NULL`,
    [faltan],
  );
  const encontrados = new Map<string, string | null>();
  const originales = new Set<string>();
  for (const o of av.rows) {
    let thumb: string | null = o.avatar_thumb;
    if (!thumb) {
      // Primera vez que se ve a este corredor desde el cambio: se genera la
      // miniatura y se guarda, así solo pasa una vez por usuario. Si la foto
      // no se puede leer, se manda la original (como antes) para no dejar a
      // nadie sin foto por un fallo nuestro — y se queda en la caché, para no
      // volver a bajarla de Supabase (ni a intentar la miniatura) cada vez.
      thumb = await makeAvatarThumb(o.avatar_url);
      if (thumb) {
        await db.query(`UPDATE users SET avatar_thumb = $1 WHERE id = $2`, [thumb, o.id]);
      } else {
        log.warn({ userId: o.id }, 'no se pudo hacer la miniatura del avatar');
      }
    }
    const avatar = thumb ?? o.avatar_url;
    owners[o.id] = { avatar };
    encontrados.set(o.id, avatar);
    if (!thumb) originales.add(o.id);
  }
  if (epoch === avatarEpoch) {
    if (avatarCache.size >= AVATAR_CACHE_MAX) avatarCache.clear();
    const ahora2 = Date.now();
    for (const id of faltan) {
      avatarCache.set(id, {
        avatar: encontrados.get(id) ?? null,
        expires: ahora2 + (originales.has(id) ? AVATAR_TTL_ORIGINAL_MS : AVATAR_TTL_MS),
      });
    }
  }
  return owners;
}

async function loadStrips(x0: number, x1: number, y0: number, y1: number, log: any): Promise<StripsEntry> {
  // Las celdas salen YA COMPRIMIDAS de Postgres (SQL_TIRAS, services/tiras.ts:
  // un mapa de bits por dueño, fila y trozo de 32 columnas) y aquí se rehacen
  // las tiras. Antes venía una fila por celda —20.000-57.000 por llamada,
  // ~93 B cada una repitiendo uuid, nombre y grito— y se agrupaban aquí: era
  // el 80-90 % de los datos de salida de Supabase (plan gratis, 5 GB/mes),
  // ~1 GB al día en pleno Halloween. Ahora cada dueño viaja una vez y sus
  // celdas a 32 por entero. La app recibe exactamente las mismas tiras
  // (comprobado contra agruparEnTiras).
  //
  // Sin LIMIT: un tope que corte es lo que pintó la recta vertical del 21-sep
  // (§9 del CLAUDE.md). STRIPS_MAX_CELLS queda solo como aviso en el registro.
  const t0 = Date.now();
  const q = await consultaConMemoria(SQL_TIRAS, [x0, x1, y0, y1]);
  const ms = Date.now() - t0;
  // El color se calcula aquí y viaja con el dueño: así la app no tiene que
  // adivinarlo, que es justo lo que provocaba los tonos repetidos.
  const { celdas, ...st } = tirasDesdeDuenos(q.rows, x0, y0, colorDeCorredor);
  // En local tarda menos que la consulta de antes; si en Supabase se fuera de
  // madre, que se vea en el registro de Railway sin tocar nada.
  if (ms > 800) log.warn({ x0, x1, y0, y1, ms, celdas, tiras: st.n }, '[viewport] tiras lentas');
  if (celdas >= STRIPS_MAX_CELLS) {
    log.warn({ x0, x1, y0, y1, celdas }, '[viewport] casilla con más celdas de las esperables');
  }
  return { expires: Date.now() + VIEWPORT_TTL_MS, ...st };
}

// ── Tiras precalculadas: mantenimiento ───────────────────────────────────────
// La explicación larga está en services/tiras.ts. Aquí, las piezas:
//   recalcularCasillas  → rehace unas casillas DENTRO de una transacción ajena
//                         (POST /runs, el panel), bloqueándolas en orden.
//   recalcularCasillasAparte → lo mismo en una transacción propia (los
//                         botones de cerco del panel, la comprobación).
//   comprobarTirasCasilla → compara `cells` con la tabla y rehace lo que no
//                         cuadre. Cada TIRAS_COMPROBAR_CADA_MS y al arrancar.
//   tirasListas / casillasPendientes → mientras la tabla no esté comprobada,
//                         o una casilla se haya quedado a medias, el mapa se
//                         calcula al vuelo con SQL_TIRAS, como antes.
const TIRAS_COMPROBAR_CADA_MS = 5 * 60_000;
let tirasListas = false;
const casillasPendientes = new Set<string>();
type Casilla = { cx: number; cy: number };
const claveCasilla = (c: Casilla) => `${c.cx}:${c.cy}`;
/** Sin repetidas y en el orden de bloqueo (x, y). */
const juntarCasillas = (cs: Casilla[]): Casilla[] =>
  casillasDe(cs.map(c => ({ x: c.cx * CASILLA_TIRAS, y: c.cy * CASILLA_TIRAS })));
// Primera clave del bloqueo consultivo: un número fijo que no choque con
// otros usos (hoy no hay ninguno). Vale cualquier entero mientras sea siempre
// el mismo.
const hashCasillas = 1961;

type ClienteSQL = { query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }> };

/** Rehace las tiras de unas casillas dentro de la transacción de `cliente`.
 *  Primero las bloquea todas, en el orden que da `casillasDe` (x, y): dos
 *  transacciones que recalculen las mismas casillas se esperan en vez de
 *  pisarse, y como el bloqueo va antes de leer `cells`, la segunda lee lo
 *  que la primera dejó. Luego, por casilla: calcular, borrar los dueños que
 *  ya no están y escribir (upsert) los que sí. */
async function recalcularCasillas(cliente: ClienteSQL, casillas: Casilla[]) {
  if (casillas.length === 0) return;
  for (const c of casillas) {
    await cliente.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [hashCasillas, c.cx * 32768 + c.cy]);
  }
  for (const c of casillas) {
    const { rows } = await cliente.query(SQL_TIRAS_CASILLA, [c.cx, c.cy]);
    await cliente.query(
      `DELETE FROM tiras_casilla WHERE casilla_x = $1 AND casilla_y = $2 AND owner_id <> ALL($3::uuid[])`,
      [c.cx, c.cy, rows.map((r: any) => r.owner_id)],
    );
    for (const r of rows) {
      await cliente.query(
        `INSERT INTO tiras_casilla (casilla_x, casilla_y, owner_id, ys, x0s, x1s, celdas, actualizado_at)
         VALUES ($1, $2, $3, $4::int[], $5::int[], $6::int[], $7, NOW())
         ON CONFLICT (casilla_x, casilla_y, owner_id) DO UPDATE
           SET ys = EXCLUDED.ys, x0s = EXCLUDED.x0s, x1s = EXCLUDED.x1s,
               celdas = EXCLUDED.celdas, actualizado_at = NOW()`,
        [c.cx, c.cy, r.owner_id, r.ys, r.x0s, r.x1s, r.celdas],
      );
    }
  }
}
/** Lo mismo, en una transacción propia. Si falla, las casillas quedan en
 *  duda (se sirven al vuelo) hasta que la comprobación las rehaga. */
async function recalcularCasillasAparte(casillas: Casilla[], log: any): Promise<boolean> {
  if (casillas.length === 0) return true;
  const cliente = await db.connect();
  try {
    await cliente.query('BEGIN');
    await recalcularCasillas(cliente, casillas);
    await cliente.query('COMMIT');
    for (const c of casillas) casillasPendientes.delete(claveCasilla(c));
    invalidarCasillas(casillas);
    return true;
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    for (const c of casillas) casillasPendientes.add(claveCasilla(c));
    log.warn({ err: String(e), casillas: casillas.length }, '[tiras] no se pudieron recalcular; se sirven al vuelo');
    return false;
  } finally {
    cliente.release();
  }
}

/** Dentro de una transacción ajena y con red: un fallo aquí no puede
 *  costarle la carrera a nadie, así que va en un SAVEPOINT; si se deshace,
 *  las casillas quedan en duda y se sirven al vuelo hasta la comprobación. */
async function recalcularCasillasConRed(cliente: ClienteSQL, casillas: Casilla[], log: any) {
  if (casillas.length === 0) return;
  await cliente.query('SAVEPOINT tiras');
  try {
    await recalcularCasillas(cliente, casillas);
    await cliente.query('RELEASE SAVEPOINT tiras');
  } catch (e) {
    await cliente.query('ROLLBACK TO SAVEPOINT tiras');
    for (const c of casillas) casillasPendientes.add(claveCasilla(c));
    log.warn({ err: String(e), casillas: casillas.length }, '[tiras] no se pudieron recalcular en la carrera; se sirven al vuelo');
  }
}

let comprobandoTiras = false;
/** Compara `cells` con la tabla y rehace las casillas que no cuadren. Al
 *  acabar bien, la tabla queda lista para servir el mapa. */
async function comprobarTirasCasilla(): Promise<void> {
  if (comprobandoTiras) return;
  comprobandoTiras = true;
  const t0 = Date.now();
  try {
    const { rows } = await db.query(SQL_TIRAS_DESCUADRE);
    const descuadradas: Casilla[] = rows.map((r: any) => ({ cx: Number(r.cx), cy: Number(r.cy) }));
    const descuadre = Date.now() - t0;
    // Lo que estaba en duda y cuadra, ya no está en duda.
    const malas = new Set(descuadradas.map(claveCasilla));
    for (const k of [...casillasPendientes]) if (!malas.has(k)) casillasPendientes.delete(k);
    let rehechas = 0;
    // De una en una: la primera vez son todas las casillas con celdas (305 el
    // 6-nov-2026) y así cada transacción es corta y no estorba a las carreras.
    for (const c of descuadradas) {
      if (await recalcularCasillasAparte([c], app.log)) rehechas++;
    }
    const listas = rehechas === descuadradas.length;
    if (listas && !tirasListas) app.log.info('[tiras] tabla tiras_casilla comprobada: el mapa se sirve de ella');
    tirasListas = tirasListas || listas;
    if (descuadradas.length > 0 || !listas) {
      app.log.info({ descuadradas: descuadradas.length, rehechas, ms: Date.now() - t0, msDescuadre: descuadre }, '[tiras] comprobación');
    }
  } catch (e) {
    app.log.error({ err: String(e) }, '[tiras] no se pudo comprobar la tabla; el mapa sigue al vuelo');
  } finally {
    comprobandoTiras = false;
  }
}

function prepararTirasCasilla() {
  comprobarTirasCasilla().catch(() => {});
}

/** ¿Alguna casilla del encuadre está en duda? Entonces ese encuadre se
 *  calcula al vuelo. */
function hayCasillasPendientes(cx0: number, cx1: number, cy0: number, cy1: number): boolean {
  if (casillasPendientes.size === 0) return false;
  for (const k of casillasPendientes) {
    const [cx, cy] = k.split(':').map(Number);
    if (cx >= cx0 && cx <= cx1 && cy >= cy0 && cy <= cy1) return true;
  }
  return false;
}

/** Las tiras de un encuadre LEÍDAS de la tabla: decenas de filas (casilla ×
 *  dueño), da igual cuántas celdas haya debajo. */
async function loadStripsPrecalculadas(x0: number, x1: number, y0: number, y1: number, log: any): Promise<StripsEntry> {
  // La caja [x0, x1] de la caché incluye x1, que es la primera columna de la
  // casilla siguiente; aquí se sirven las casillas enteras hasta x1 - 1 (y1 - 1),
  // que cubren todo lo pedido (x1 ≥ neCell.x + 1).
  const cx0 = Math.floor(x0 / CASILLA_TIRAS), cx1 = Math.floor((x1 - 1) / CASILLA_TIRAS);
  const cy0 = Math.floor(y0 / CASILLA_TIRAS), cy1 = Math.floor((y1 - 1) / CASILLA_TIRAS);
  const t0 = Date.now();
  const q = await db.query(
    `SELECT t.casilla_x, t.casilla_y, t.owner_id, u.display_name AS owner_name, u.war_cry AS owner_war_cry,
            u.color_idx AS owner_color_idx, t.ys, t.x0s, t.x1s
       FROM tiras_casilla t
       JOIN users u ON u.id = t.owner_id
      WHERE t.casilla_x BETWEEN $1 AND $2 AND t.casilla_y BETWEEN $3 AND $4`,
    [cx0, cx1, cy0, cy1],
  );
  const ms = Date.now() - t0;
  const { celdas, ...st } = tirasDesdeCasillas(q.rows as FilaCasilla[], colorDeCorredor);
  if (ms > 500) log.warn({ cx0, cx1, cy0, cy1, ms, celdas, tiras: st.n, filas: q.rows.length }, '[viewport] tiras precalculadas lentas');
  return { expires: Date.now() + VIEWPORT_TTL_MS, ...st };
}

/** Una consulta con más memoria de ordenación de la que da Supabase por
 *  defecto (2 MB): SQL_TIRAS y la del formato viejo ordenan el encuadre entero
 *  (130.000 celdas en Barcelona) y con 2 MB se iban a disco («external merge
 *  Disk: 4568kB»). SET LOCAL solo vale dentro de una transacción, y así solo
 *  afecta a esta consulta. */
async function consultaConMemoria(sql: string, params: any[]): Promise<{ rows: any[] }> {
  const cliente = await db.connect();
  try {
    await cliente.query('BEGIN');
    await cliente.query(`SET LOCAL work_mem = '32MB'`);
    const r = await cliente.query(sql, params);
    await cliente.query('COMMIT');
    return r;
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    cliente.release();
  }
}

app.get('/cells/viewport', { preHandler: requireAuth }, async (req: any, reply) => {
  const { north, south, east, west } = req.query as any;
  const n = parseFloat(north), s = parseFloat(south);
  const e = parseFloat(east), w = parseFloat(west);
  if (![n, s, e, w].every(Number.isFinite)) {
    return reply.status(400).send({ error: 'north, south, east, west requeridos (float)' });
  }

  const swCell = coordToCell(s, w);
  const neCell = coordToCell(n, e);

  // Redondeo hacia fuera: nunca devolvemos menos de lo pedido.
  const x0 = Math.floor(swCell.x / VIEWPORT_TILE) * VIEWPORT_TILE;
  const x1 = Math.ceil((neCell.x + 1) / VIEWPORT_TILE) * VIEWPORT_TILE;
  const y0 = Math.floor(swCell.y / VIEWPORT_TILE) * VIEWPORT_TILE;
  const y1 = Math.ceil((neCell.y + 1) / VIEWPORT_TILE) * VIEWPORT_TILE;
  const cacheKey = `${x0}:${x1}:${y0}:${y1}`;

  if (String(req.query?.formato ?? '') === 'tiras') {
    let st = stripsCache.get(cacheKey);
    if (!st || st.expires <= Date.now()) {
      // De la tabla precalculada (decenas de filas) salvo que no esté
      // comprobada todavía o alguna casilla del encuadre esté en duda: entonces,
      // al vuelo desde `cells`, como hasta el 6-nov-2026.
      const precalculadas = tirasListas && !hayCasillasPendientes(
        Math.floor(x0 / CASILLA_TIRAS), Math.floor((x1 - 1) / CASILLA_TIRAS),
        Math.floor(y0 / CASILLA_TIRAS), Math.floor((y1 - 1) / CASILLA_TIRAS));
      st = precalculadas
        ? await loadStripsPrecalculadas(x0, x1, y0, y1, req.log)
        : await loadStrips(x0, x1, y0, y1, req.log);
      if (stripsCache.size >= VIEWPORT_CACHE_MAX) {
        const now = Date.now();
        for (const [k, v] of stripsCache) if (v.expires <= now) stripsCache.delete(k);
        if (stripsCache.size >= VIEWPORT_CACHE_MAX) {
          const oldest = stripsCache.keys().next().value;
          if (oldest !== undefined) stripsCache.delete(oldest);
        }
      }
      stripsCache.set(cacheKey, st);
    }
    const avatares = await ownerAvatars(st.duenos.map(d => d.id), req.log);
    return reply.send({
      formato: 'tiras',
      duenos: st.duenos.map(d => ({
        id: d.id, name: d.name, warCry: d.warCry, color: d.color, mine: d.id === req.userId,
      })),
      // Plano: dueño, y, x0, x1, dueño, y, x0, x1…
      tiras: Array.from(st.tiras),
      owners: avatares,
    });
  }

  let entry = viewportCache.get(cacheKey);
  if (!entry || entry.expires <= Date.now()) {
    // Ordenadas por cercanía al centro de la casilla: si algún día se llega
    // al tope, lo que se pierde son los bordes, repartido, y no una franja
    // entera del mapa. El centro es el de la casilla (no el de quien pide)
    // para que la respuesta cacheada sirva igual a todos.
    const cx = Math.round((x0 + x1) / 2);
    const cy = Math.round((y0 + y1) / 2);
    // Las MISMAS celdas de siempre (mismo JOIN, mismo orden por cercanía y
    // mismo tope), pero Postgres las manda agrupadas por dueño: el uuid, el
    // nombre y el grito UNA vez y luego tres listas de enteros (x e y desde
    // la esquina de la caja, y la fecha en segundos). Antes cada celda viajaba
    // con todo repetido (~100 B; con el tope de 40.000, ~4 MB por llamada de
    // datos de salida de Supabase, plan gratis de 5 GB/mes); así son ~20 B.
    // Importa desde que MIN_APP_VERSION baje (2-nov) y vuelvan las apps de
    // antes de la 1.11.10, que usan este formato. La app recibe lo mismo:
    // abajo se rehace la lista celda a celda en el mismo orden (por cercanía
    // al centro; los empates ya salían en cualquier orden, aquí por x e y).
    // Los tres array_agg llevan el mismo ORDER BY para ir alineados.
    const q = await consultaConMemoria(
      `WITH c AS (
         SELECT c.cell_x, c.cell_y, c.owner_id,
                EXTRACT(EPOCH FROM c.claimed_at)::int AS claimed_s
           FROM cells c
           JOIN users u ON u.id = c.owner_id
          WHERE c.cell_x BETWEEN $1 AND $2 AND c.cell_y BETWEEN $3 AND $4
          ORDER BY (c.cell_x - $5) * (c.cell_x - $5) + (c.cell_y - $6) * (c.cell_y - $6)
          LIMIT $7
       ), g AS (
         SELECT owner_id,
                array_agg(cell_x - $1 ORDER BY cell_x, cell_y) AS xs,
                array_agg(cell_y - $3 ORDER BY cell_x, cell_y) AS ys,
                array_agg(claimed_s ORDER BY cell_x, cell_y) AS ts
           FROM c
          GROUP BY owner_id
       )
       SELECT g.owner_id, u.display_name AS owner_name, u.war_cry AS owner_war_cry,
              u.color_idx AS owner_color_idx, g.xs, g.ys, g.ts
         FROM g
         JOIN users u ON u.id = g.owner_id`,
      [x0, x1, y0, y1, cx, cy, VIEWPORT_MAX_CELLS]
    );
    let total = 0;
    for (const r of q.rows) total += r.xs.length;
    if (total >= VIEWPORT_MAX_CELLS) {
      req.log.warn({ cacheKey, tope: VIEWPORT_MAX_CELLS }, '[viewport] casilla recortada por el tope de celdas');
    }
    const duenos: ViewportEntry['duenos'] = [];
    const sinOrden = new Int32Array(total * 4);
    let k = 0;
    for (const r of q.rows) {
      const d = duenos.length;
      duenos.push({
        id: r.owner_id, name: r.owner_name, warCry: r.owner_war_cry,
        color: colorDeCorredor(r.owner_color_idx ?? 0),
      });
      for (let i = 0; i < r.xs.length; i++) {
        sinOrden[k++] = x0 + Number(r.xs[i]);
        sinOrden[k++] = y0 + Number(r.ys[i]);
        sinOrden[k++] = d;
        sinOrden[k++] = Number(r.ts[i] ?? 0);
      }
    }
    // Mismo orden que el ORDER BY de antes: por cercanía al centro.
    const dist = (i: number) => {
      const dx = sinOrden[i * 4] - cx, dy = sinOrden[i * 4 + 1] - cy;
      return dx * dx + dy * dy;
    };
    const orden = Array.from({ length: total }, (_, i) => i).sort((a, b) =>
      dist(a) - dist(b) || sinOrden[a * 4] - sinOrden[b * 4] || sinOrden[a * 4 + 1] - sinOrden[b * 4 + 1]);
    const datos = new Int32Array(total * 4);
    orden.forEach((o, i) => datos.set(sinOrden.subarray(o * 4, o * 4 + 4), i * 4));
    entry = { expires: Date.now() + VIEWPORT_TTL_MS, datos, n: total, duenos };
    if (viewportCache.size >= VIEWPORT_CACHE_MAX) {
      const now = Date.now();
      for (const [k, v] of viewportCache) if (v.expires <= now) viewportCache.delete(k);
      if (viewportCache.size >= VIEWPORT_CACHE_MAX) {
        const oldest = viewportCache.keys().next().value;
        if (oldest !== undefined) viewportCache.delete(oldest);
      }
    }
    viewportCache.set(cacheKey, entry);
  }

  // Las fotos van APARTE, una por dueño, no repetidas en cada celda.
  //
  // Esto no es una optimización de manual: los avatares se guardan como la
  // imagen entera en base64, no como una URL. La de un usuario ocupa 2,3 MB.
  // Devolverla en cada fila —540 celdas de un mismo corredor es un encuadre
  // normal— daban 56 MB en UNA carga del mapa, que además se repite cada vez
  // que el usuario mueve el dedo. Mandarlas una vez por dueño lo deja en unos
  // pocos cientos de KB.
  //
  // Va fuera del caché de celdas a propósito: el caché guarda muchos encuadres
  // y no conviene tener la misma foto duplicada en cada uno.
  const owners = await ownerAvatars(entry.duenos.map(d => d.id), req.log);

  // "Es mía" se calcula aquí, no en SQL: así el caché sirve a todos.
  // Se rehace el formato de siempre (una fila por celda) para que las
  // versiones de la app que ya están en los móviles lo sigan entendiendo.
  const { datos, n: total, duenos } = entry;
  const cells = new Array(total);
  for (let i = 0; i < total; i++) {
    const d = duenos[datos[i * 4 + 2]];
    cells[i] = {
      cell_x: datos[i * 4],
      cell_y: datos[i * 4 + 1],
      owner_id: d.id,
      claimed_at: new Date(datos[i * 4 + 3] * 1000).toISOString(),
      owner_name: d.name,
      owner_war_cry: d.warCry,
      is_mine: d.id === req.userId,
    };
  }
  return reply.send({ cells, owners });
});

/** Invalida el caché del mapa alrededor de unas celdas recién conquistadas.
 *  Sin esto, quien acabara de robar territorio seguiría viéndolo del dueño
 *  anterior hasta 30 segundos, que en un juego de robos se nota. */
/** Igual, por casillas (las que acaba de rehacer un recálculo). */
function invalidarCasillas(casillas: Casilla[]) {
  if (casillas.length === 0) return;
  const toca = (key: string) => {
    const [x0, x1, y0, y1] = key.split(':').map(Number);
    const cx0 = Math.floor(x0 / CASILLA_TIRAS), cx1 = Math.floor(x1 / CASILLA_TIRAS);
    const cy0 = Math.floor(y0 / CASILLA_TIRAS), cy1 = Math.floor(y1 / CASILLA_TIRAS);
    return casillas.some(c => c.cx >= cx0 && c.cx <= cx1 && c.cy >= cy0 && c.cy <= cy1);
  };
  for (const cache of [viewportCache, stripsCache] as Map<string, unknown>[]) {
    for (const key of [...cache.keys()]) if (toca(key)) cache.delete(key);
  }
}

function invalidateViewportCache(cells: { x: number; y: number }[]) {
  if (cells.length === 0) return;
  // Cada entrada cubre un rectángulo de varias casillas (x0..x1, y0..y1). Antes
  // solo se miraba la casilla de la esquina, y un robo en otra parte del
  // rectángulo no lo borraba.
  const toca = (key: string) => {
    const [x0, x1, y0, y1] = key.split(':').map(Number);
    return cells.some(c => c.x >= x0 && c.x <= x1 && c.y >= y0 && c.y <= y1);
  };
  for (const cache of [viewportCache, stripsCache] as Map<string, unknown>[]) {
    for (const key of [...cache.keys()]) if (toca(key)) cache.delete(key);
  }
}

// ── Taunts (emote chat) ──────────────────────────────────────────────────────

/** Inbox: all unread taunt entries for the current user, oldest first.
 *  Includes the sender's display_name and the runId so the client can group
 *  notifs by run if needed. */
/** Quién me ha robado, con fecha.
 *
 *  El aviso de "te han robado" es un cartel de UNA sola vez: al cerrarlo se
 *  marca leído y ya no vuelve. Si te pilla corriendo, o no tienes las
 *  notificaciones puestas, nunca llegas a saber quién fue — y saber a quién
 *  devolvérsela es media gracia del juego.
 *
 *  No hace falta guardar nada nuevo: la fila de `robo_notif` ya lleva el
 *  ladrón, la víctima, la carrera y la hora. Esto solo la lee.
 */
app.get('/robos', { preHandler: requireAuth }, async (req: any, reply) => {
  const { rows } = await db.query(
    `SELECT t.id, t.run_id, t.created_at, t.from_user_id AS ladron_id,
            u.display_name AS ladron,
            EXISTS (
              SELECT 1 FROM taunts r
               WHERE r.from_user_id = $1 AND r.to_user_id = t.from_user_id
                 AND r.mode = 'taunt'
                 AND (r.run_id = t.run_id OR (t.run_id IS NULL AND r.run_id IS NULL))
            ) AS contestado
       FROM taunts t
       JOIN users u ON u.id = t.from_user_id
      WHERE t.to_user_id = $1 AND t.mode = 'robo_notif'
      ORDER BY t.created_at DESC
      LIMIT 30`,
    [req.userId],
  );
  return reply.send({ robos: rows });
});

app.get('/taunts/unread', { preHandler: requireAuth }, async (req: any, reply) => {
  const { rows } = await db.query(
    // `texto` y `pestana` solo vienen llenos en los vaciles del panel
    // (§9-sexies, ids desde el 1001): la app no lleva su dibujo, así que el
    // texto viaja con el aviso, ya con el nombre de quien lo recibe puesto.
    // Los dibujados (1-10, 101-110) no casan con ningún mensaje y llegan como
    // siempre. Se mira también lo apagado y lo borrado a propósito: un vacile
    // ya enviado tiene que poder leerse aunque la pestaña ya no exista.
    `SELECT t.id, t.mode, t.taunt_id, t.run_id, t.created_at,
            t.from_user_id, u.display_name AS from_user_name,
            REPLACE(v.texto, '{nombre}', COALESCE(yo.display_name, '')) AS texto,
            p.nombre AS pestana,
            i.version AS imagen_version
       FROM taunts t
       LEFT JOIN users u ON u.id = t.from_user_id
       LEFT JOIN users yo ON yo.id = t.to_user_id
       LEFT JOIN vacile_mensajes v ON v.id = t.taunt_id
       LEFT JOIN vacile_pestanas p ON p.id = v.pestana_id
       LEFT JOIN vacile_imagenes i ON i.mensaje_id = v.id
      WHERE t.to_user_id = $1 AND t.read_at IS NULL
      ORDER BY t.created_at ASC
      LIMIT 50`,
    [req.userId]
  );
  // Las pestañas de imágenes: la dirección del cartel, para enseñarlo entero.
  const base = baseVaciles(req);
  return reply.send({
    taunts: rows.map((r: any) => {
      const { imagen_version, ...t } = r;
      return { ...t, imagen: imagen_version ? direccionesDeCartel(Number(t.taunt_id), String(imagen_version), base).imagen : null };
    }),
  });
});

/** Send a taunt to another user. Used when victim hits "Devolver" on a robo
 *  notif (mode='taunt') or when the original thief replies to a taunt (mode='response').
 *
 *  Reglas del hilo (corta el bucle infinito):
 *   - taunt: la víctima del robo le manda mensaje al ladrón. Permitido solo si
 *     existe un robo_notif previo del ladrón hacia la víctima (no obligatorio
 *     a nivel servidor por ahora — el cliente lo enforce — pero la UI no abre
 *     este path en otro caso).
 *   - response: el ladrón responde a un taunt previo. Solo se permite si
 *     existe un taunt previo del 'toUserId' hacia el 'fromUserId' en el mismo
 *     runId (o sin runId). Si ya hay una response previa para ese hilo,
 *     rechazamos — un response cierra el hilo, no se puede responder a una
 *     response. */
app.post('/taunts', { preHandler: requireAuth }, async (req: any, reply) => {
  const { toUserId, tauntId, mode, runId } = req.body as any;
  if (!toUserId || !tauntId || !mode) {
    return reply.status(400).send({ error: 'toUserId, tauntId y mode requeridos' });
  }
  if (mode !== 'taunt' && mode !== 'response') {
    return reply.status(400).send({ error: 'mode debe ser taunt o response' });
  }
  if (toUserId === req.userId) {
    return reply.status(400).send({ error: 'No puedes enviarte un taunt a ti mismo' });
  }
  // Cortar el bucle: por cada hilo (mismo runId) solo se permite UNA ida
  // (taunt) y UNA vuelta (response). El runId es el identificador del robo
  // original — todos los mensajes del hilo lo arrastran. Así:
  //   - B no puede enviar 2 taunts para el mismo robo.
  //   - A no puede enviar 2 responses para el mismo robo.
  //   - Cuando A roba a B en OTRO run (otro runId), nace un hilo nuevo y
  //     se vuelve a permitir 1+1.
  const { rows: prev } = await db.query(
    `SELECT 1 FROM taunts
      WHERE from_user_id = $1 AND to_user_id = $2 AND mode = $3
        AND (run_id = $4 OR ($4::uuid IS NULL AND run_id IS NULL))
      LIMIT 1`,
    [req.userId, toUserId, mode, runId || null]
  );
  if (prev.length > 0) {
    return reply.status(409).send({
      error: mode === 'taunt'
        ? 'Ya enviaste un mensaje en este hilo.'
        : 'Ya enviaste tu respuesta en este hilo.',
    });
  }
  const { rows } = await db.query(
    `INSERT INTO taunts (from_user_id, to_user_id, mode, taunt_id, run_id)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, created_at`,
    [req.userId, toUserId, mode, tauntId, runId || null]
  );

  // Push notif to the recipient.
  const { rows: target } = await db.query(
    `SELECT push_token FROM users WHERE id = $1`, [toUserId]
  );
  if (target[0]?.push_token) {
    const { rows: sender } = await db.query(
      `SELECT display_name FROM users WHERE id = $1`, [req.userId]
    );
    const senderName = sender[0]?.display_name ?? 'Alguien';
    const title = mode === 'response' ? '🔥 Te han devuelto la jugada' : '💬 Mensaje recibido';
    sendPushNotification(target[0].push_token, title, `${senderName} te ha enviado un mensaje.`);
  }
  return reply.status(201).send({ id: rows[0].id, createdAt: rows[0].created_at });
});

/** Mark a taunt as read (single or batch). */
app.put('/taunts/read', { preHandler: requireAuth }, async (req: any, reply) => {
  const { ids } = req.body as { ids: string[] };
  if (!Array.isArray(ids) || ids.length === 0) {
    return reply.status(400).send({ error: 'ids[] requerido' });
  }
  await db.query(
    `UPDATE taunts SET read_at = NOW() WHERE to_user_id = $1 AND id = ANY($2::uuid[])`,
    [req.userId, ids]
  );
  return reply.send({ ok: true });
});

// ── Vaciles desde el panel (§9-sexies, 6-nov-2026) ──────────────────────────
// Pestañas nuevas del selector de vaciles SIN sacar versión: un nombre y sus
// textos, escritos en el panel. La app (desde la 1.11.15) las pone junto a
// Clásicos y Halloween y pinta cada texto en una tarjeta. Se mandan por
// `POST /taunts` como los de siempre, con el id del mensaje (1001 en
// adelante), y a quien lo recibe le llega el texto en `/taunts/unread`. La
// lógica y las tablas están en services/vaciles.ts.

/** Lo que va delante de las direcciones de los carteles: este servidor. */
function baseVaciles(req: any): string {
  return `${req.protocol ?? 'https'}://${req.headers.host}`;
}

/** Lo que ve este corredor: las pestañas encendidas, o en prueba para él. */
app.get('/app/vaciles', { preHandler: requireAuth }, async (req: any, reply) => {
  const { rows } = await db.query('SELECT display_name FROM users WHERE id = $1', [req.userId]);
  const nombre = rows[0]?.display_name ?? null;
  const pestanas = await pestanasVacilesPara(db, nombre, ajusteLeToca, baseVaciles(req));
  // Y las dibujadas dentro de la app: si a este corredor le sale HALLOWEEN.
  const dibujadas = pestanasDibujadasPara(await valorAjuste(AJUSTE_PESTANA_HALLOWEEN), nombre, ajusteLeToca);
  return reply.send({ pestanas, dibujadas });
});

/** Los carteles de las pestañas de imágenes: `<id>.png` el cartel entero y
 *  `<id>-v.jpg` la miniatura. Públicos y con caché de un año: cada versión
 *  lleva su `?v=` en la dirección, así que al cambiarlo nadie se queda con el
 *  viejo. Igual que los logos de las campañas. */
app.get('/vaciles/imagen/:archivo', async (req: any, reply) => {
  const m = /^(\d+)(-v)?\.(png|jpg)$/.exec(String(req.params.archivo));
  if (!m) return reply.status(404).send({ error: 'No hay cartel' });
  const cartel = await imagenVacile(db, Number(m[1]));
  if (!cartel) return reply.status(404).send({ error: 'No hay cartel' });
  const miniatura = m[2] === '-v';
  return reply
    .header('Content-Type', miniatura ? 'image/jpeg' : 'image/png')
    .header('Cache-Control', 'public, max-age=31536000, immutable')
    .send(miniatura ? cartel.jpg : cartel.png);
});

/** El interruptor de tres estados del panel ('apagado' / 'prueba' / 'todos')
 *  al valor que se guarda ('no' / 'prueba:Nombre1,Nombre2' / 'si'), mirando
 *  que los probadores existan. Las mismas reglas que las campañas: nombre de
 *  corredor o correo, separados por comas, veinte como mucho, y sin nadie
 *  escrito prueba el administrador. */
async function modoDesdePanel(modo: unknown, corredores: unknown): Promise<string> {
  if (modo === 'todos') return 'si';
  if (modo !== 'prueba') return 'no';
  const pedidos = [...new Set(String(corredores ?? '').split(/[,;\n]/).map(s => s.trim()).filter(Boolean))];
  if (pedidos.length === 0) pedidos.push(ADMIN_CORREDOR);
  if (pedidos.length > 20) throw new Error('Como mucho veinte corredores en la prueba');
  const nombres: string[] = [];
  const faltan: string[] = [];
  for (const quien of pedidos) {
    const { rows } = await db.query(
      `SELECT display_name FROM users
        WHERE LOWER(display_name) = LOWER($1) OR LOWER(email) = LOWER($1) LIMIT 1`, [quien],
    );
    if (!rows[0]) faltan.push(quien);
    else if (!nombres.includes(rows[0].display_name)) nombres.push(rows[0].display_name);
  }
  if (faltan.length > 0) {
    throw new Error(`No encuentro en la app a: ${faltan.join(', ')}. Pon su nombre de corredor o su correo`);
  }
  return `prueba:${nombres.join(',')}`;
}

app.get('/admin/vaciles', { preHandler: requireAdmin }, async (req: any, reply) => {
  return reply.send({
    pestanas: await pestanasVacilesAdmin(db, baseVaciles(req)),
    dibujadas: { halloween: interruptorParaPanel(await valorAjuste(AJUSTE_PESTANA_HALLOWEEN)) },
  });
});

/** El interruptor de una pestaña dibujada dentro de la app (de momento solo
 *  Halloween; Clásicos va siempre). Se guarda como ajuste del juego, con los
 *  mismos tres estados que las pestañas del panel. */
app.post('/admin/vaciles/dibujada', { preHandler: requireAdmin }, async (req: any, reply) => {
  const b = req.body ?? {};
  if (b.clave !== 'halloween') return reply.status(400).send({ error: 'Esa pestaña no se puede encender ni apagar' });
  try {
    const valor = await modoDesdePanel(b.modo, b.corredores);
    await db.query(
      `INSERT INTO ajustes_juego (clave, valor) VALUES ($1, $2)
       ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, cambiado_at = NOW()`,
      [AJUSTE_PESTANA_HALLOWEEN, valor],
    );
    return reply.send({ ok: true, clave: 'halloween', ...interruptorParaPanel(valor) });
  } catch (e: any) {
    return reply.status(400).send({ error: e?.message ?? 'No se ha podido guardar' });
  }
});

/** Crear o cambiar una pestaña: nombre, orden, interruptor, tipo (texto o
 *  imagen) y, en las de texto, las frases una por línea (mensajes, y
 *  respuestas si se quieren distintas). Los carteles de las de imágenes van
 *  aparte, por parejas (`/admin/vaciles/imagen`). */
app.post('/admin/vaciles', { preHandler: requireAdmin }, async (req: any, reply) => {
  const b = req.body ?? {};
  const id = b.id === null || b.id === undefined || b.id === '' ? null : Number(b.id);
  if (id !== null && !Number.isInteger(id)) return reply.status(400).send({ error: 'Identificador de pestaña raro' });
  try {
    const pestana = await guardarPestanaVaciles(db, {
      id,
      nombre: String(b.nombre ?? ''),
      orden: Number(b.orden) || 0,
      modo: await modoDesdePanel(b.modo, b.corredores),
      tipo: b.tipo === 'imagen' ? 'imagen' : 'texto',
      mensajes: lineasDeVaciles(b.mensajes),
      respuestas: lineasDeVaciles(b.respuestas),
    });
    return reply.send({ ok: true, pestana: { ...pestana, ...direccionesDePestana(pestana, baseVaciles(req)) } });
  } catch (e: any) {
    return reply.status(400).send({ error: e?.message ?? 'No se ha podido guardar' });
  }
});

/** Las direcciones de los carteles de una pestaña recién guardada, con el
 *  servidor delante (el servicio las da relativas). */
function direccionesDePestana(p: { mensajes: any[]; respuestas: any[] }, base: string) {
  const con = (m: any) => (m.imagen ? { ...m, imagen: base + m.imagen, miniatura: base + m.miniatura } : m);
  return { mensajes: p.mensajes.map(con), respuestas: p.respuestas.map(con) };
}

/** El botón de apagar y encender de la cabecera de cada pestaña: cambia solo
 *  el interruptor, sin tocar lo demás (los textos o carteles no se reenvían). */
app.post('/admin/vaciles/modo', { preHandler: requireAdmin }, async (req: any, reply) => {
  const b = req.body ?? {};
  const id = Number(b.id);
  if (!Number.isInteger(id)) return reply.status(400).send({ error: 'Identificador de pestaña raro' });
  try {
    const modo = await cambiarModoPestanaVaciles(db, id, await modoDesdePanel(b.modo, b.corredores));
    return reply.send({ ok: true, id, modo });
  } catch (e: any) {
    return reply.status(400).send({ error: e?.message ?? 'No se ha podido cambiar' });
  }
});

/** Una pareja de carteles (provocación + respuesta, PNG en base64 como los
 *  manda el panel) para una pestaña de imágenes. Una petición por pareja:
 *  cada cartel pesa medio mega y el cuerpo tiene tope de 10 MB. */
app.post('/admin/vaciles/imagen', { preHandler: requireAdmin }, async (req: any, reply) => {
  const b = req.body ?? {};
  const pestanaId = Number(b.pestanaId);
  if (!Number.isInteger(pestanaId)) return reply.status(400).send({ error: 'Identificador de pestaña raro' });
  const bytes = (dataUri: unknown): Buffer | null => {
    const s = String(dataUri ?? '');
    const coma = s.indexOf(',');
    return coma < 0 ? null : Buffer.from(s.slice(coma + 1), 'base64');
  };
  const provocacion = bytes(b.provocacion);
  const respuesta = bytes(b.respuesta);
  if (!provocacion || !respuesta) return reply.status(400).send({ error: 'Faltan los dos carteles: la provocación y la respuesta' });
  try {
    const ids = await guardarParejaVacile(db, {
      pestanaId, orden: Number(b.orden) || 0, nombre: String(b.nombre ?? ''), provocacion, respuesta,
    });
    return reply.send({ ok: true, ...ids });
  } catch (e: any) {
    return reply.status(400).send({ error: e?.message ?? 'No se ha podido guardar la pareja' });
  }
});

app.post('/admin/vaciles/quitar-pareja', { preHandler: requireAdmin }, async (req: any, reply) => {
  const b = req.body ?? {};
  const pestanaId = Number(b.pestanaId);
  if (!Number.isInteger(pestanaId)) return reply.status(400).send({ error: 'Identificador de pestaña raro' });
  if (!(await quitarParejaVacile(db, pestanaId, String(b.nombre ?? '')))) {
    return reply.status(404).send({ error: 'Esa pareja no está en la pestaña' });
  }
  return reply.send({ ok: true });
});

app.delete('/admin/vaciles/:id', { preHandler: requireAdmin }, async (req: any, reply) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return reply.status(400).send({ error: 'Identificador de pestaña raro' });
  if (!(await borrarPestanaVaciles(db, id))) return reply.status(404).send({ error: 'Esa pestaña ya no existe' });
  return reply.send({ ok: true });
});

// ── Friends ──────────────────────────────────────────────────────────────────

// Enviar solicitud de amistad (por owner_id de zona rival)
app.post('/friends/request', { preHandler: requireAuth }, async (req: any, reply) => {
  const { receiverId } = req.body;
  if (!receiverId) return reply.status(400).send({ error: 'receiverId requerido' });
  if (receiverId === req.userId) return reply.status(400).send({ error: 'No puedes agregarte a ti mismo' });

  // Check si ya existe (en CUALQUIER dirección).
  const { rows: existing } = await db.query(
    `SELECT id, status FROM friendships
     WHERE (sender_id = $1 AND receiver_id = $2) OR (sender_id = $2 AND receiver_id = $1)`,
    [req.userId, receiverId]
  );
  if (existing.length > 0) {
    return reply.send({ status: existing[0].status, message: 'Solicitud ya existe' });
  }

  // ON CONFLICT DO NOTHING absorbe race conditions de doble click: si dos
  // requests llegan al mismo tiempo, la primera inserta y la segunda no
  // tira 500 — ambas devuelven 'pending'.
  await db.query(
    `INSERT INTO friendships (sender_id, receiver_id, status)
     VALUES ($1, $2, 'pending')
     ON CONFLICT (sender_id, receiver_id) DO NOTHING`,
    [req.userId, receiverId]
  );
  return reply.send({ status: 'pending', message: 'Solicitud enviada' });
});

// Solicitudes pendientes (que me han enviado)
app.get('/friends/pending', { preHandler: requireAuth }, async (req: any, reply) => {
  const { rows } = await db.query(
    `SELECT f.id, f.sender_id, u.display_name AS sender_name, f.created_at
     FROM friendships f
     JOIN users u ON u.id = f.sender_id
     WHERE f.receiver_id = $1 AND f.status = 'pending'
     ORDER BY f.created_at DESC`,
    [req.userId]
  );
  return reply.send(rows);
});

// Aceptar / rechazar solicitud
app.put('/friends/:id', { preHandler: requireAuth }, async (req: any, reply) => {
  const { id } = req.params;
  const { action } = req.body; // 'accept' | 'reject'

  if (action === 'accept') {
    await db.query(
      `UPDATE friendships SET status = 'accepted' WHERE id = $1 AND receiver_id = $2`,
      [id, req.userId]
    );
  } else {
    await db.query(
      `DELETE FROM friendships WHERE id = $1 AND receiver_id = $2`,
      [id, req.userId]
    );
  }
  return reply.send({ ok: true });
});

// Lista de amigos aceptados + sus stats (para ranking)
app.get('/friends', { preHandler: requireAuth }, async (req: any, reply) => {
  const { rows } = await db.query(
    `SELECT u.id AS user_id, u.display_name, u.city,
            COALESCE(s.total_points, 0) AS total_points,
            COALESCE(s.total_zones, 0) AS total_zones
     FROM friendships f
     JOIN users u ON u.id = CASE WHEN f.sender_id = $1 THEN f.receiver_id ELSE f.sender_id END
     LEFT JOIN user_stats s ON s.user_id = u.id
     WHERE f.status = 'accepted' AND (f.sender_id = $1 OR f.receiver_id = $1)
     ORDER BY COALESCE(s.total_points, 0) DESC`,
    [req.userId]
  );
  return reply.send(rows);
});

// Eliminar amigo
app.delete('/friends/:userId', { preHandler: requireAuth }, async (req: any, reply) => {
  const { userId: friendId } = req.params;
  await db.query(
    `DELETE FROM friendships
     WHERE (sender_id = $1 AND receiver_id = $2) OR (sender_id = $2 AND receiver_id = $1)`,
    [req.userId, friendId]
  );
  return reply.send({ ok: true });
});

// ── Strava OAuth ──────────────────────────────────────────────────────────────

/** Mobile signup/login con Strava (v1.9). Flujo:
 *  1) App pide la URL → `/auth/strava/mobile-init`
 *  2) Browser → Strava → autoriza → Strava redirige a `/auth/strava/mobile-callback`
 *  3) Backend intercambia code → atleta + tokens → firma temp JWT → 302 al deep link `corrr://strava-auth?temp=JWT`
 *  4) App captura el deep link → POST `/auth/strava/exchange` con el temp
 *  5) Backend decide: login (atleta ya vinculado) o signup (devuelve prefill + signup token)
 *  6) Si signup → app pide email+password → POST `/auth/strava/register` → cuenta creada
 *
 *  Los tokens temporales son JWTs cortos (10 min) firmados con nuestro SECRET. */
const STRAVA_TEMP_JWT_EXP = '10m';

/** GET /auth/strava/mobile-init — público. Devuelve URL para autorizar. */
app.get('/auth/strava/mobile-init', async (_req, reply) => {
  const redirect = encodeURIComponent(`${RAILWAY_URL}/auth/strava/mobile-callback`);
  const scope = 'read,profile:read_all,activity:read_all';
  const url = `https://www.strava.com/oauth/authorize?client_id=${STRAVA_CLIENT_ID}&response_type=code` +
              `&redirect_uri=${redirect}&approval_prompt=auto&scope=${scope}`;
  return reply.send({ url });
});

/** GET /auth/strava/mobile-callback — Strava redirige aquí tras autorizar.
 *  Intercambia el code, firma un JWT temporal con los datos del atleta + tokens,
 *  y redirige al deep link `corrr://strava-auth?temp=JWT`. La app captura el deep
 *  link, extrae el token y llama a `/auth/strava/exchange`. */
app.get('/auth/strava/mobile-callback', async (req: any, reply) => {
  const { code, error } = req.query as any;
  if (error || !code) {
    return reply.type('text/html').send(htmlPage('❌ Cancelado',
      'Has cerrado el flujo de Strava. Vuelve a la app.', '#FF3B30', true));
  }
  // Intercambiar code → access_token + athlete
  const tokenRes = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: STRAVA_CLIENT_ID,
      client_secret: STRAVA_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code,
    }),
  });
  const tokenData = await tokenRes.json() as any;
  if (!tokenData.access_token || !tokenData.athlete) {
    return reply.type('text/html').send(htmlPage('❌ Error',
      `Strava dijo: ${tokenData.message ?? 'token inválido'}`, '#FF3B30', true));
  }
  // Firmar JWT temporal con todo lo que necesita la app después
  const temp = await new SignJWT({
    kind: 'strava-temp',
    athleteId: tokenData.athlete.id,
    firstName: tokenData.athlete.firstname ?? null,
    lastName: tokenData.athlete.lastname ?? null,
    city: tokenData.athlete.city ?? null,
    sex: tokenData.athlete.sex ?? null,
    profile: tokenData.athlete.profile ?? null,
    bio: tokenData.athlete.bio ?? null,
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token,
    expiresAt: tokenData.expires_at,
  }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime(STRAVA_TEMP_JWT_EXP).sign(SECRET);

  // 302 al deep link de la app
  return reply.redirect(`corrr://strava-auth?temp=${encodeURIComponent(temp)}`);
});

/** POST /auth/strava/exchange — la app llama aquí con el temp JWT del deep link.
 *  Si el atleta ya está vinculado a una cuenta → login. Si no → devuelve prefill
 *  + un signup_token que la app usará en /register-strava después de pedir email+password. */
app.post('/auth/strava/exchange', async (req: any, reply) => {
  const { temp } = req.body as any;
  if (!temp) return reply.status(400).send({ error: 'temp requerido' });
  let payload: any;
  try {
    const v = await jwtVerify(temp, SECRET);
    payload = v.payload;
    if (payload.kind !== 'strava-temp') throw new Error('kind');
  } catch {
    return reply.status(400).send({ error: 'Token temporal inválido o expirado' });
  }

  // ¿Atleta ya vinculado a un usuario CORRR?
  const { rows } = await db.query(
    'SELECT id, email, display_name, city FROM users WHERE strava_athlete_id = $1',
    [payload.athleteId]
  );
  if (rows.length > 0) {
    const u = rows[0];
    // Refrescar los tokens de Strava por si han cambiado
    await db.query(
      `UPDATE users SET strava_access_token = $1, strava_refresh_token = $2, strava_token_expires_at = $3 WHERE id = $4`,
      [payload.accessToken, payload.refreshToken, payload.expiresAt, u.id]
    );
    const accessToken = await new SignJWT({ sub: u.id })
      .setProtectedHeader({ alg: 'HS256' }).setExpirationTime(SESSION_TOKEN_TTL).sign(SECRET);
    return reply.send({
      kind: 'login',
      accessToken,
      user: { id: u.id, username: u.display_name, email: u.email, city: u.city },
    });
  }

  // Atleta nuevo → devolver prefill + signup token (mismo payload re-firmado)
  // El signup token vale 30 min para dar tiempo a rellenar el formulario.
  const signupToken = await new SignJWT({ ...payload, kind: 'strava-signup' })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('30m').sign(SECRET);
  return reply.send({
    kind: 'signup',
    signupToken,
    prefill: {
      firstName: payload.firstName,
      lastName: payload.lastName,
      city: payload.city,
      gender: payload.sex === 'M' ? 'M' : payload.sex === 'F' ? 'F' : null,
      avatarUrl: payload.profile,
      bio: payload.bio,
    },
  });
});

/** POST /auth/strava/register — finaliza el signup con Strava. Crea el usuario
 *  con todos los datos prefilled + email + password que el usuario añadió. */
app.post('/auth/strava/register', async (req: any, reply) => {
  const { signupToken, email, password, displayName, firstName, surname, city, gender } = req.body as any;
  if (!signupToken || !email || !password || !displayName) {
    return reply.status(400).send({ error: 'Faltan campos requeridos' });
  }
  let payload: any;
  try {
    const v = await jwtVerify(signupToken, SECRET);
    payload = v.payload;
    if (payload.kind !== 'strava-signup') throw new Error('kind');
  } catch {
    return reply.status(400).send({ error: 'Signup token inválido o expirado' });
  }

  // Comprobar que el email no esté ya en uso. Si colisiona, el usuario
  // probablemente tiene cuenta CORRR clásica con ese email — exponemos
  // `canLink:true` para que el cliente ofrezca el flujo de vinculación
  // (POST /auth/strava/link) en vez de fallar en seco.
  const { rows: exists } = await db.query('SELECT id FROM users WHERE email = $1', [email]);
  if (exists.length > 0) return reply.status(409).send({
    error: 'Ese email ya está registrado',
    code: 'EMAIL_EXISTS',
    canLink: true,
  });

  const ph = await hash(password);
  const verifyToken = secureToken();
  // Crear usuario con todos los datos prefilled de Strava + lo que el usuario
  // añadió manualmente (email, password, displayName).
  const { rows } = await db.query(
    `INSERT INTO users (
       email, password_hash, display_name, city,
       first_name, surname, gender, avatar_url,
       strava_athlete_id, strava_access_token, strava_refresh_token, strava_token_expires_at,
       email_verified, verify_token
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, FALSE, $13) RETURNING id`,
    [
      email, ph, displayName, city ?? null,
      firstName ?? payload.firstName, surname ?? payload.lastName,
      gender ?? (payload.sex === 'M' ? 'M' : payload.sex === 'F' ? 'F' : null),
      payload.profile,
      payload.athleteId, payload.accessToken, payload.refreshToken, payload.expiresAt,
      verifyToken,
    ]
  );
  const userId = rows[0].id;
  await db.query('INSERT INTO user_stats (user_id) VALUES ($1)', [userId]);

  // Email de verificación (mismo bloque que el /auth/register clásico)
  const verifyUrl = `${RAILWAY_URL}/auth/verify-email?token=${verifyToken}`;
  try {
    sendEmail({
      from: 'CORRR <hola@corrr.es>',
      to: email,
      subject: 'Verifica tu email — CORRR',
      html: `
        <div style="font-family:sans-serif;max-width:480px;margin:0 auto;background:#0A0A0A;padding:32px;border-radius:12px;">
          <div style="text-align:center;margin-bottom:16px;"><img src="https://ibanto.github.io/corrr/logo.png" alt="CORRR" style="width:140px;"></div>
          <p style="color:#fff;font-size:16px;">Hola ${displayName},</p>
          <p style="color:#ccc;font-size:14px;">Te acabas de registrar con Strava. Verifica tu email para activar todas las funciones:</p>
          <div style="text-align:center;margin:24px 0;">
            <a href="${verifyUrl}" style="background:#FF6600;color:#fff;padding:14px 32px;border-radius:50px;text-decoration:none;font-weight:bold;font-size:16px;">Verificar email</a>
          </div>
          <p style="color:#888;font-size:12px;">Si no has creado esta cuenta, ignora este email.</p>
        </div>
      `,
    });
  } catch (e) { console.error('[Email] verify err:', e); }

  const accessToken = await new SignJWT({ sub: userId })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime(SESSION_TOKEN_TTL).sign(SECRET);
  return reply.status(201).send({
    accessToken,
    user: { id: userId, username: displayName, email, city: city ?? null },
    pendingVerification: true,
  });
});

/** POST /auth/strava/link — vincula la cuenta Strava del signupToken a una
 *  cuenta CORRR existente. Se usa cuando el usuario hace OAuth con Strava
 *  pero su email ya está registrado clásicamente y elige vincular en vez de
 *  crear una cuenta nueva. Exige password actual para evitar que cualquiera
 *  con una cuenta Strava se apropie de cuentas ajenas (Strava no expone email
 *  vía OAuth → no podemos verificar identidad sin password). */
app.post('/auth/strava/link', {
  // Mismo límite que /auth/login — es un endpoint de password.
  config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
}, async (req: any, reply) => {
  const { signupToken, email, password } = req.body as any;
  if (!signupToken || !email || !password) {
    return reply.status(400).send({ error: 'Faltan campos requeridos' });
  }
  let payload: any;
  try {
    const v = await jwtVerify(signupToken, SECRET);
    payload = v.payload;
    if (payload.kind !== 'strava-signup') throw new Error('kind');
  } catch {
    return reply.status(400).send({ error: 'Token inválido o expirado' });
  }

  const { rows } = await db.query(
    'SELECT id, password_hash, display_name, city, email_verified, strava_athlete_id FROM users WHERE email = $1',
    [email]
  );
  if (rows.length === 0) {
    return reply.status(404).send({ error: 'No existe cuenta con ese email' });
  }
  const u = rows[0];

  const valid = await verify(u.password_hash, password);
  if (!valid) return reply.status(401).send({ error: 'Contraseña incorrecta' });

  // Si la cuenta ya está vinculada a OTRO athleteId, no sobrescribir
  // silenciosamente — el cambio debe ser explícito (desvincular primero
  // desde Perfil) para evitar que el usuario pierda el vínculo previo sin
  // querer.
  if (u.strava_athlete_id && String(u.strava_athlete_id) !== String(payload.athleteId)) {
    return reply.status(409).send({
      error: 'Esta cuenta ya está vinculada a otra cuenta Strava. Desvincúlala primero desde Perfil.',
    });
  }

  // Si el athleteId ya está vinculado a OTRA cuenta CORRR, rechazar — un
  // atleta Strava no puede estar en dos cuentas a la vez.
  const { rows: athleteCheck } = await db.query(
    'SELECT id FROM users WHERE strava_athlete_id = $1 AND id <> $2',
    [payload.athleteId, u.id]
  );
  if (athleteCheck.length > 0) {
    return reply.status(409).send({
      error: 'Esta cuenta Strava ya está vinculada a otra cuenta CORRR.',
    });
  }

  await db.query(
    `UPDATE users SET strava_athlete_id = $1, strava_access_token = $2,
       strava_refresh_token = $3, strava_token_expires_at = $4 WHERE id = $5`,
    [payload.athleteId, payload.accessToken, payload.refreshToken, payload.expiresAt, u.id]
  );

  // Respetar verificación de email — mismo gating que /auth/login.
  if (!u.email_verified) {
    return reply.status(403).send({ error: 'Email no verificado', pendingVerification: true });
  }

  const accessToken = await new SignJWT({ sub: u.id })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime(SESSION_TOKEN_TTL).sign(SECRET);
  return reply.send({
    accessToken,
    user: { id: u.id, username: u.display_name, email, city: u.city },
  });
});

/** Devuelve la URL de autorización de Strava para el usuario autenticado. */
app.get('/auth/strava', { preHandler: requireAuth }, async (req: any, reply) => {
  const state   = Buffer.from(req.userId).toString('base64url');
  const redirect = encodeURIComponent(`${RAILWAY_URL}/auth/strava/callback`);
  const url = `https://www.strava.com/oauth/authorize?client_id=${STRAVA_CLIENT_ID}&response_type=code` +
              `&redirect_uri=${redirect}&approval_prompt=auto&scope=activity:read_all&state=${state}`;
  return reply.send({ url });
});

/** Callback OAuth: importa las 5 últimas carreras como zonas conquistadas. */
app.get('/auth/strava/callback', async (req: any, reply) => {
  const { code, state, error } = req.query as any;

  if (error || !code) {
    return reply.type('text/html').send(htmlPage('❌ Conexión cancelada',
      'Cerraste la ventana sin conectar Strava. Vuelve a la app e inténtalo de nuevo.', '#FF3B30', true));
  }

  let userId: string;
  try { userId = Buffer.from(state, 'base64url').toString('utf8'); } catch {
    return reply.type('text/html').send(htmlPage('❌ Error', 'Estado inválido.', '#FF3B30', true));
  }

  // 1. Intercambiar code → access_token
  const tokenRes  = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: STRAVA_CLIENT_ID, client_secret: STRAVA_CLIENT_SECRET,
                           code, grant_type: 'authorization_code' }),
  });
  const tokenData = await tokenRes.json() as any;
  if (!tokenData.access_token) {
    return reply.type('text/html').send(htmlPage('❌ Error al conectar',
      `Strava dijo: ${tokenData.message ?? 'token inválido'}`, '#FF3B30', true));
  }

  // 1b. Guardar tokens de Strava en el usuario
  await db.query(
    `UPDATE users SET strava_athlete_id = $1, strava_access_token = $2, strava_refresh_token = $3, strava_token_expires_at = $4 WHERE id = $5`,
    [tokenData.athlete?.id, tokenData.access_token, tokenData.refresh_token, tokenData.expires_at, userId]
  );

  // 2. Obtener últimas actividades
  const actsRes  = await fetch('https://www.strava.com/api/v3/athlete/activities?per_page=10', {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });
  const allActs  = await actsRes.json() as any[];
  const runs     = allActs.filter((a: any) => a.type === 'Run' && a.map?.summary_polyline).slice(0, 5);

  if (runs.length === 0) {
    return reply.type('text/html').send(htmlPage('😕 Sin carreras',
      'No encontramos carreras recientes con ruta GPS en tu cuenta de Strava.', '#FF9500', true));
  }

  // 3. Guardar zonas en BD
  const client = await db.connect();
  let created = 0;
  try {
    await client.query('BEGIN');
    for (const act of runs) {
      const coords = decodePolyline(act.map.summary_polyline);
      if (coords.length < 3) continue;
      const centerLat = coords.reduce((s: number, c: Coord) => s + c.latitude,  0) / coords.length;
      const centerLng = coords.reduce((s: number, c: Coord) => s + c.longitude, 0) / coords.length;
      const distKm    = (act.distance ?? 0) / 1000;
      const durSecs   = act.moving_time ?? act.elapsed_time ?? 0;
      const pts       = Math.max(10, Math.round(distKm * 15));

      // Crear run
      const { rows: runRows } = await client.query(
        `INSERT INTO runs (user_id, distance_km, duration_secs, points, zones_count, created_at)
         VALUES ($1,$2,$3,$4,1,$5) RETURNING id`,
        [userId, distKm, durSecs, pts, act.start_date ?? new Date().toISOString()]
      );
      const runId = runRows[0].id;

      // Crear zona vinculada al run
      await client.query(
        `INSERT INTO zones (owner_id, run_id, polygon, area_km2, points, center_lat, center_lng)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [userId, runId, JSON.stringify(coords), distKm * 0.05, pts, centerLat, centerLng]
      );
      await client.query(
        `UPDATE user_stats SET total_zones = total_zones + 1, total_points = total_points + $2, total_km = total_km + $3, total_runs = total_runs + 1 WHERE user_id = $1`,
        [userId, pts, distKm]
      );
      created++;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    return reply.type('text/html').send(htmlPage('❌ Error al importar',
      `Error interno: ${String(err)}`, '#FF3B30', true));
  } finally { client.release(); }

  return reply.type('text/html').send(htmlPage('✅ ¡Zonas importadas!',
    `Se han conquistado <strong>${created} zona${created !== 1 ? 's' : ''}</strong> a partir de tus últimas carreras en Strava.`,
    '#FF6600', true));
});

// ── Strava Webhook ────────────────────────────────────────────────────────────

const STRAVA_VERIFY_TOKEN = process.env.STRAVA_VERIFY_TOKEN || 'corrr-strava-webhook-2024';

/** Refresca el access_token de Strava si ha expirado. */
async function refreshStravaToken(userId: string): Promise<string | null> {
  const { rows } = await db.query(
    'SELECT strava_access_token, strava_refresh_token, strava_token_expires_at FROM users WHERE id = $1',
    [userId]
  );
  if (!rows[0]?.strava_refresh_token) return null;

  const now = Math.floor(Date.now() / 1000);
  // Token aún válido
  if (rows[0].strava_token_expires_at > now + 60) {
    return rows[0].strava_access_token;
  }

  // Refrescar
  const res = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: STRAVA_CLIENT_ID,
      client_secret: STRAVA_CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: rows[0].strava_refresh_token,
    }),
  });
  const data = await res.json() as any;
  if (!data.access_token) return null;

  await db.query(
    'UPDATE users SET strava_access_token = $1, strava_refresh_token = $2, strava_token_expires_at = $3 WHERE id = $4',
    [data.access_token, data.refresh_token, data.expires_at, userId]
  );
  return data.access_token;
}

/** Importa una actividad de Strava como run + zona. */
/** Strava v2 (v1.9): importa una actividad de Strava como carrera CORRR con el
 *  modelo grid. Pasos:
 *   - Decodifica la polyline → coords
 *   - Mapea cada coord a su celda (5m → 10m grid) y "puente" con cellLine
 *   - Si el rastro forma un loop (inicio cerca del final), flood fill rellena
 *     el interior — mismas reglas que las carreras nativas
 *   - Detecta robos: celdas de rivales que pisas se transfieren
 *   - Computa puntos con economía v1.7 (10 pts/km + 1 nueva + 2 robada + bonus loop)
 *   - Envía push al usuario con el resumen (engagement loop)
 */
async function importStravaActivity(userId: string, activityId: number, accessToken: string) {
  // Idempotencia: si ya importamos esta actividad antes, saltamos. Strava
  // reenvía webhooks ante 5xx (hasta 3 reintentos) y un admin podría re-disparar
  // imports a mano — sin este guard, los runs y stats se contaban x2 / x3.
  const { rows: existing } = await db.query(
    'SELECT id FROM runs WHERE strava_activity_id = $1 LIMIT 1',
    [activityId]
  );
  if (existing.length > 0) {
    console.log(`[Strava] Actividad ${activityId} ya importada (run ${existing[0].id}), skip`);
    return;
  }

  // Detalle de la actividad
  const actRes = await fetch(`https://www.strava.com/api/v3/activities/${activityId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const act = await actRes.json() as any;
  if (act.type !== 'Run' || !act.map?.summary_polyline) {
    console.log(`[Strava] Actividad ${activityId} ignorada (tipo: ${act.type}, sin polyline)`);
    return;
  }
  const coords = decodePolyline(act.map.summary_polyline);
  if (coords.length < 3) return;

  const distKm = (act.distance ?? 0) / 1000;
  const durSecs = act.moving_time ?? act.elapsed_time ?? 0;

  // 1) Coords → celdas con puente continuo (line bridge). Igual que mobile.
  const cellSet = new Set<string>();
  let prevCell: { x: number; y: number } | null = null;
  for (const c of coords) {
    const cell = coordToCell(c.latitude, c.longitude);
    if (!prevCell) {
      cellSet.add(`${cell.x},${cell.y}`);
    } else {
      for (const bc of cellLine(prevCell.x, prevCell.y, cell.x, cell.y)) {
        cellSet.add(`${bc.x},${bc.y}`);
      }
    }
    prevCell = cell;
  }

  // 2) Si el recorrido es un loop (inicio cerca del final, <50m), flood fill
  //    los interiores. Bridge implícito + flood fill da el mismo resultado que
  //    una carrera nativa en CORRR.
  const start = coords[0], end = coords[coords.length - 1];
  const dx = (end.latitude - start.latitude) * 111000;
  const dy = (end.longitude - start.longitude) * 111000 * Math.cos(start.latitude * Math.PI / 180);
  const isLoop = Math.sqrt(dx * dx + dy * dy) < 50;
  const finalCells = isLoop ? fillEnclosedCells(cellSet) : cellSet;

  const claimedCells = Array.from(finalCells).map(k => {
    const [xs, ys] = k.split(',');
    return { x: parseInt(xs, 10), y: parseInt(ys, 10) };
  });

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // 3) Insertar run placeholder; puntos se actualizan al final.
    //    strava_activity_id es la clave de idempotencia: el UNIQUE index
    //    rechaza inserts duplicados si la actividad ya se procesó.
    const { rows: runRows } = await client.query(
      `INSERT INTO runs (user_id, distance_km, duration_secs, points, zones_count, created_at, strava_activity_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (strava_activity_id) WHERE strava_activity_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [userId, distKm, durSecs, 0, isLoop ? 1 : 0, act.start_date ?? new Date().toISOString(), activityId]
    );
    // Si ON CONFLICT disparó, runRows está vacío → otra ejecución concurrente
    // lo metió primero. Salimos sin tocar nada.
    if (runRows.length === 0) {
      console.log(`[Strava] Actividad ${activityId} insertada por otro proceso, skip`);
      await client.query('ROLLBACK');
      return;
    }
    const runId = runRows[0].id;

    // 4) Procesar celdas — detectar new vs robos (mismo patrón que POST /runs)
    let newCellCount = 0;
    const stolenCells: { x: number; y: number; prevOwnerId: string }[] = [];
    let casillasImportadas: Casilla[] = [];
    if (claimedCells.length > 0) {
      const xs = claimedCells.map(c => c.x);
      const ys = claimedCells.map(c => c.y);
      const minX = Math.min(...xs), maxX = Math.max(...xs);
      const minY = Math.min(...ys), maxY = Math.max(...ys);
      const { rows: existing } = await client.query(
        `SELECT cell_x, cell_y, owner_id FROM cells
         WHERE cell_x BETWEEN $1 AND $2 AND cell_y BETWEEN $3 AND $4`,
        [minX, maxX, minY, maxY]
      );
      const existingMap = new Map<string, string>();
      for (const e of existing) existingMap.set(`${e.cell_x},${e.cell_y}`, e.owner_id);

      const robosByPrev = new Map<string, { x: number; y: number }[]>();
      for (const c of claimedCells) {
        const prev = existingMap.get(`${c.x},${c.y}`);
        if (!prev) newCellCount++;
        else if (prev !== userId) {
          const list = robosByPrev.get(prev) ?? [];
          list.push({ x: c.x, y: c.y });
          robosByPrev.set(prev, list);
          stolenCells.push({ x: c.x, y: c.y, prevOwnerId: prev });
        }
      }

      // Upsert batch
      await client.query(
        `INSERT INTO cells (cell_x, cell_y, owner_id, run_id)
         SELECT x, y, $3::uuid, $4::uuid FROM unnest($1::int[], $2::int[]) AS t(x, y)
         ON CONFLICT (cell_x, cell_y) DO UPDATE
         SET owner_id = EXCLUDED.owner_id, run_id = EXCLUDED.run_id, claimed_at = NOW()`,
        [xs, ys, userId, runId]
      );
      invalidateViewportCache(xs.map((x: number, i: number) => ({ x, y: ys[i] })));
      casillasImportadas = casillasDe(claimedCells);

      // Robos: decrement victim total_cells + push notification
      const thiefName = (await client.query('SELECT display_name FROM users WHERE id = $1', [userId])).rows[0]?.display_name ?? 'Alguien';
      for (const [prevOwnerId, robosList] of robosByPrev.entries()) {
        await client.query(
          `UPDATE user_stats SET total_cells = GREATEST(0, total_cells - $2), total_points = GREATEST(0, total_points - $2) WHERE user_id = $1`,
          [prevOwnerId, robosList.length]
        );
        const { rows: prev } = await client.query(`SELECT push_token FROM users WHERE id = $1`, [prevOwnerId]);
        await client.query(
          `INSERT INTO taunts (from_user_id, to_user_id, mode, run_id) VALUES ($1, $2, 'robo_notif', $3)`,
          [userId, prevOwnerId, runId]
        );
        if (prev[0]?.push_token) {
          sendPushNotification(
            prev[0].push_token,
            '😱 ¡Te han robado territorio!',
            `${thiefName} (vía Strava) te ha quitado ${robosList.length} ${robosList.length === 1 ? 'celda' : 'celdas'} y ${robosList.length} ${robosList.length === 1 ? 'punto' : 'puntos'}. ¡Sal a recuperarlas!`
          );
        }
      }
    }

    // 5) Puntos con economía v1.7
    const kmPoints = Math.round(distKm * 10);
    const cellPoints = newCellCount + stolenCells.length * 2;
    const loopBonus = isLoop ? (distKm >= 3 ? 50 : 25) : 0;
    const totalPoints = kmPoints + cellPoints + loopBonus;

    // Actualizar run + user_stats
    await client.query(`UPDATE runs SET points = $1 WHERE id = $2`, [totalPoints, runId]);
    await client.query(
      `UPDATE user_stats
       SET total_zones  = total_zones  + $2,
           total_points = total_points + $3,
           total_km     = total_km     + $4,
           total_runs   = total_runs   + 1,
           total_steals = COALESCE(total_steals, 0) + $5,
           total_cells  = COALESCE(total_cells,  0) + $6
       WHERE user_id = $1`,
      [userId, isLoop ? 1 : 0, totalPoints, distKm, stolenCells.length, newCellCount]
    );

    await checkAchievements(client, userId);
    await recalcularCasillasConRed(client, casillasImportadas, app.log);
    await client.query('COMMIT');
    invalidarCasillas(casillasImportadas);

    console.log(`[Strava v2] ${activityId} → ${userId}: ${distKm.toFixed(1)}km, +${totalPoints}pts (${newCellCount} celdas nuevas, ${stolenCells.length} robadas, loop=${isLoop})`);

    // 6) Push al importador (el ANZUELO de engagement)
    const { rows: ur } = await db.query('SELECT push_token FROM users WHERE id = $1', [userId]);
    if (ur[0]?.push_token) {
      const parts: string[] = [];
      if (newCellCount > 0) parts.push(`+${newCellCount} celdas`);
      if (stolenCells.length > 0) parts.push(`${stolenCells.length} robadas 🔥`);
      if (isLoop) parts.push('loop cerrado');
      const summary = parts.length > 0 ? parts.join(' · ') : `${distKm.toFixed(1)} km`;
      sendPushNotification(
        ur[0].push_token,
        '🏃 Carrera de Strava importada',
        `+${totalPoints} pts · ${summary}. ¡Abre CORRR para ver tu territorio!`
      );
    }
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(`[Strava] Error importando actividad ${activityId}:`, err);
  } finally {
    client.release();
  }
}

/** Webhook de validación (Strava envía GET para verificar). */
app.get('/strava/webhook', async (req: any, reply) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === STRAVA_VERIFY_TOKEN) {
    console.log('[Strava] Webhook verificado');
    return reply.send({ 'hub.challenge': challenge });
  }
  return reply.status(403).send({ error: 'Token inválido' });
});

/** Webhook de eventos (Strava envía POST cuando hay nueva actividad). */
app.post('/strava/webhook', async (req: any, reply) => {
  const { object_type, aspect_type, object_id, owner_id } = req.body;

  // Solo nos interesan actividades nuevas
  if (object_type !== 'activity' || aspect_type !== 'create') {
    return reply.send({ ok: true });
  }

  console.log(`[Strava] Nueva actividad ${object_id} del atleta ${owner_id}`);

  // Buscar usuario por strava_athlete_id
  const { rows } = await db.query('SELECT id FROM users WHERE strava_athlete_id = $1', [owner_id]);
  if (rows.length === 0) {
    console.log(`[Strava] Atleta ${owner_id} no encontrado en CORRR`);
    return reply.send({ ok: true });
  }

  const userId = rows[0].id;
  const accessToken = await refreshStravaToken(userId);
  if (!accessToken) {
    console.log(`[Strava] No se pudo refrescar token para usuario ${userId}`);
    return reply.send({ ok: true });
  }

  // Importar en background (Strava espera respuesta rápida < 2s)
  setImmediate(() => importStravaActivity(userId, object_id, accessToken));

  return reply.send({ ok: true });
});

// ── App version check ────────────────────────────────────────────────────────
//
// El cliente lo consulta al arrancar; si latestVersion > CURRENT_VERSION del
// cliente, muestra el alert "¡Nueva versión disponible!" con link a Play.
//
// Configurable vía env vars en Railway (LATEST_APP_VERSION / LATEST_APP_VC /
// MIN_APP_VERSION) para no tener que hacer redeploy del backend en cada
// release. Si las env vars no están, se usan los fallbacks hardcodeados —
// que SÍ hay que mantener sincronizados manualmente con cada subida a Play.
const LATEST_APP_VERSION = process.env.LATEST_APP_VERSION ?? '1.11.22';
const LATEST_APP_VC = parseInt(process.env.LATEST_APP_VC ?? '101', 10);
const MIN_APP_VERSION = process.env.MIN_APP_VERSION ?? '1.0.0';

// iOS va por su cuenta: sube a App Store cuando Apple aprueba, no cuando
// subimos a Play. Antes había UNA sola versión y UNA sola URL, las de
// Android, y eso rompía a los usuarios de iPhone por partida doble: se les
// anunciaba una versión que en su tienda no existe, y el botón "Actualizar"
// les abría Google Play, que en un iPhone no lleva a ninguna parte.
const LATEST_IOS_VERSION = process.env.LATEST_IOS_VERSION ?? '1.11.22';
const LATEST_IOS_BUILD = parseInt(process.env.LATEST_IOS_BUILD ?? '47', 10);
const ANDROID_UPDATE_URL = 'https://play.google.com/store/apps/details?id=app.corrr';
// ID asignado por App Store Connect al publicarse (consultable sin claves en
// https://itunes.apple.com/lookup?bundleId=app.corrr). Configurable por
// variable de entorno por si algún día cambia.
const IOS_UPDATE_URL = process.env.IOS_UPDATE_URL
  ?? 'https://apps.apple.com/es/app/corrr-conquista-tu-ciudad/id6805088892';

/** Averigua desde qué plataforma se pregunta.
 *
 *  Lo ideal es que el cliente lo diga (?platform=ios), y las versiones nuevas
 *  lo hacen. Pero las que ya están publicadas —incluida la que Apple tiene en
 *  revisión— no mandan nada, y a esas no las podemos actualizar. Por eso
 *  miramos también el User-Agent, que sí distingue: en iOS las peticiones
 *  salen por NSURLSession y llevan "CFNetwork"/"Darwin"; en Android salen por
 *  okhttp. Así el arreglo alcanza a los clientes que ya existen. */
// User-Agent real medido en un iPhone 15 con la app de TestFlight:
//   CORRR/1 CFNetwork/3860.700.1 Darwin/25.6.0
// La app de React Native no manda cabecera propia; sale la de NSURLSession.
// Comprobado con tráfico real, no con una cadena inventada.
function detectPlatform(req: any): 'ios' | 'android' {
  const explicit = String((req.query as any)?.platform ?? '').toLowerCase();
  if (explicit === 'ios' || explicit === 'android') return explicit;
  const ua = String(req.headers['user-agent'] ?? '');
  if (/CFNetwork|Darwin|iPhone|iPad|iOS/i.test(ua)) return 'ios';
  return 'android';
}

app.get('/app/version', async (req: any, reply) => {
  const platform = detectPlatform(req);
  const isIos = platform === 'ios';

  reply.send({
    platform,
    latestVersion: isIos ? LATEST_IOS_VERSION : LATEST_APP_VERSION,
    latestVersionCode: isIos ? LATEST_IOS_BUILD : LATEST_APP_VC,
    minVersion: MIN_APP_VERSION,       // below this → force update
    // En iOS se omite mientras no haya App Store: mejor sin botón que con un
    // botón que lleva a la tienda equivocada.
    ...(isIos
      ? (IOS_UPDATE_URL ? { updateUrl: IOS_UPDATE_URL } : {})
      : { updateUrl: ANDROID_UPDATE_URL }),
  });
});

// ── Arreglar una carrera a la que le faltó el interior ──────────────────────

/** Tope de seguridad, el mismo que el de las carreras (MAX_CELDAS_CERCO):
 *  10 km². Por encima de eso no es un circuito, es un error. */
const MAX_CELDAS_RELLENO = 100_000;

/** Dar a una carrera el interior que le tocaba y no se llevó.
 *
 *  Existe porque la app descartaba en silencio los circuitos de más de 2×2 km
 *  (arreglado el 29-sep, pero las carreras ya guardadas se quedaron sin lo
 *  suyo). Solo toca celdas LIBRES: no le quita territorio a nadie, aunque el
 *  circuito pase por encima. Y avisa al corredor dentro de la app. */
app.post('/admin/carreras/:id/rellenar', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { id } = req.params as any;
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) return reply.status(400).send({ error: 'id de carrera no válido' });

  const { rows: carrera } = await db.query(
    `SELECT r.id, r.user_id, r.distance_km, u.display_name
       FROM runs r JOIN users u ON u.id = r.user_id WHERE r.id = $1`, [id],
  );
  if (carrera.length === 0) return reply.status(404).send({ error: 'No existe esa carrera' });
  const { user_id: userId, display_name: nombre } = carrera[0];

  const { rows: suyas } = await db.query(
    `SELECT cell_x, cell_y FROM cells WHERE run_id = $1`, [id],
  );
  if (suyas.length === 0) return reply.status(400).send({ error: 'Esa carrera ya no conserva ninguna celda' });

  const interior = celdasEncerradas(suyas.map((c: any) => ({ x: c.cell_x, y: c.cell_y })));
  if (interior.length === 0) return reply.send({ ok: true, nuevas: 0, mensaje: 'No hay ningún interior encerrado en esa carrera.' });
  if (interior.length > MAX_CELDAS_RELLENO) {
    return reply.status(400).send({ error: `Saldrían ${interior.length} celdas: demasiadas, míralo a mano antes.` });
  }

  // Misma regla que un cerco normal: lo de dentro es suyo, también lo que
  // fuera de otro (a ese se le resta 1 punto por celda y se le avisa).
  const cerco = await ocuparCercadas(db, userId, interior, id);
  const nuevas = cerco.total;
  const puntos = (cerco.total - cerco.robadas) + cerco.robadas * 2;

  if (nuevas > 0) {
    await db.query(
      `UPDATE user_stats SET total_cells = COALESCE(total_cells, 0) + $2,
                             total_points = total_points + $3
        WHERE user_id = $1`, [userId, nuevas, puntos],
    );
    await db.query(`UPDATE runs SET points = points + $2 WHERE id = $1`, [id, puntos]);
    invalidateViewportCache(interior);
    await recalcularCasillasAparte(casillasDe(interior), req.log);
    await avisarCercados(db, cerco.victimas, nombre);

    // Y se le cuenta, que si no aparece territorio de la nada y no se entiende.
    await db.query(
      `INSERT INTO avisos (titulo, texto, boton, etiqueta, sello, nota, publico, corredor, automatico)
       VALUES ($1, $2, $3, $4, $5, $6, 'corredor', $7, TRUE)`,
      [
        'Territorio devuelto',
        `Cerraste el círculo y CORRR no te dio lo de dentro: un fallo nuestro con las vueltas grandes. Ya está arreglado y *te hemos devuelto ${nuevas.toLocaleString('es-ES')} celdas*. Perdona el lío.`,
        'A seguir',
        'Se nos escapó',
        'Arreglado',
        `+${nuevas.toLocaleString('es-ES')}\nCELDAS`,
        nombre,
      ],
    ).catch((e: any) => req.log.warn({ err: String(e) }, 'no se pudo crear el aviso del relleno'));
  }

  return reply.send({
    ok: true, corredor: nombre, interior: interior.length, nuevas,
    robadas: cerco.robadas, puntos,
  });
});

/** Quedarse las celdas cercadas, incluidas las que sean de otro.
 *
 *  Rodear una zona y dejar dentro islas de otro no se entiende mirando el
 *  mapa: si el cerco es tuyo, lo de dentro es tuyo. Y como quitarle territorio
 *  a alguien es robar, puntúa igual que robar pisando: +2 por celda para
 *  quien cerca, −1 para el cercado. El terreno LIBRE que rodeas da +1, igual
 *  que si lo hubieras pisado: rodear cuesta tanto como pasar por encima.
 *
 *  Devuelve cuántas celdas cambian de manos y a quién se las quita, para
 *  poder avisarle. */
async function ocuparCercadas(
  cliente: { query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }> },
  userId: string,
  celdas: Celda[],
  runId: string | null,
): Promise<{ total: number; libres: number; robadas: number; victimas: Map<string, number> }> {
  if (celdas.length === 0) return { total: 0, libres: 0, robadas: 0, victimas: new Map() };
  const xs = celdas.map(c => c.x), ys = celdas.map(c => c.y);

  // Quién tenía lo de dentro ANTES de tocarlo: después ya no se sabría.
  const { rows: antes } = await cliente.query(
    `SELECT c.owner_id, COUNT(*)::int AS n
       FROM cells c JOIN unnest($1::int[], $2::int[]) AS t(x, y)
         ON c.cell_x = t.x AND c.cell_y = t.y
      WHERE c.owner_id <> $3 GROUP BY c.owner_id`,
    [xs, ys, userId],
  );
  const victimas = new Map<string, number>(antes.map((r: any) => [r.owner_id, r.n]));
  const robadas = [...victimas.values()].reduce((a, b) => a + b, 0);

  const { rows: puestas } = await cliente.query(
    `INSERT INTO cells (cell_x, cell_y, owner_id, run_id, claimed_at)
     SELECT x, y, $3::uuid, $4::uuid, NOW()
       FROM unnest($1::int[], $2::int[]) AS t(x, y)
     ON CONFLICT (cell_x, cell_y) DO UPDATE
        SET owner_id = EXCLUDED.owner_id, run_id = EXCLUDED.run_id, claimed_at = NOW()
      WHERE cells.owner_id <> EXCLUDED.owner_id
     RETURNING cell_x, cell_y`,
    [xs, ys, userId, runId],
  );
  const total = puestas.length;

  // Al cercado se le resta 1 punto por celda, lo mismo que cuando le roban
  // pisando. El territorio perdido ya es el castigo gordo.
  for (const [victima, n] of victimas) {
    await cliente.query(
      `UPDATE user_stats
          SET total_cells  = GREATEST(0, COALESCE(total_cells, 0) - $2),
              total_points = GREATEST(0, total_points - $2)
        WHERE user_id = $1`,
      [victima, n],
    );
  }
  return { total, libres: total - robadas, robadas, victimas };
}

/** Avisa a quien ha cerrado un cerco más grande de lo que el juego reparte de
 *  una vez (MAX_CELDAS_CERCO). Sin esto cierra la vuelta y no pasa nada: ni
 *  territorio ni explicación.
 *
 *  Solo se manda uno a la vez. Mientras el cerco siga ahí sin resolver, cada
 *  carrera suya volvería a entrar por aquí y le llenaría la app de carteles
 *  repetidos. */
async function avisarCercoEnorme(
  cliente: { query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }> },
  userId: string,
  celdas: number,
): Promise<void> {
  const { rows } = await cliente.query('SELECT display_name FROM users WHERE id = $1', [userId]);
  const nombre = rows[0]?.display_name;
  if (!nombre) return;
  const { rows: yaHay } = await cliente.query(
    `SELECT 1 FROM avisos WHERE corredor = $1 AND titulo = $2 AND activo LIMIT 1`,
    [nombre, 'Cerco demasiado grande'],
  );
  if (yaHay.length > 0) return;
  const km2 = (celdas / 10_000).toFixed(1); // 10.000 celdas de 10×10 m = 1 km²
  await cliente.query(
    `INSERT INTO avisos (titulo, texto, boton, etiqueta, sello, nota, publico, corredor, automatico)
     VALUES ($1, $2, $3, $4, $5, $6, 'corredor', $7, TRUE)`,
    [
      'Cerco demasiado grande',
      `Has rodeado *${celdas.toLocaleString('es-ES')} celdas* (unos *${km2} km²*): más de lo que CORRR `
        + 'reparte de una vez. Todavía no se te ha dado, pero no se ha perdido: lo estamos mirando.',
      'Vale',
      'Territorio',
      'Pendiente',
      `${km2}\nKM²`,
      nombre,
    ],
  );
}

/** Avisa dentro de la app a quien se ha quedado sin territorio por un cerco. */
async function avisarCercados(
  cliente: { query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }> },
  victimas: Map<string, number>,
  quienCerca: string,
): Promise<void> {
  for (const [victima, n] of victimas) {
    const { rows } = await cliente.query('SELECT display_name FROM users WHERE id = $1', [victima]);
    const nombre = rows[0]?.display_name;
    if (!nombre) continue;
    await cliente.query(
      `INSERT INTO avisos (titulo, texto, boton, etiqueta, sello, nota, publico, corredor, automatico, quien)
       VALUES ($1, $2, $3, $4, $5, $6, 'corredor', $7, TRUE, $8)`,
      [
        'Te han cercado',
        `${quienCerca} ha rodeado tu zona y se ha quedado *${n.toLocaleString('es-ES')} celdas* tuyas. Lo que queda dentro de un cerco cambia de dueño: ve a recuperarlo.`,
        'A por ello',
        'Mal asunto',
        'Cercado',
        `−${n.toLocaleString('es-ES')}\nCELDAS`,
        nombre,
        quienCerca,
      ],
    ).catch(() => {});
  }
}

/** Cobrar los cercos que un corredor ya tiene cerrados.
 *
 *  La regla nueva (lo que rodeas es tuyo) se aplica al guardar una carrera,
 *  así que quien cerró su cerco DÍAS ATRÁS no lo cobra hasta que vuelva a
 *  correr por allí. Esto se lo da ya, sin esperar. Como el resto: solo celdas
 *  libres, territorio y no puntos, y se le avisa dentro de la app. */
app.post('/admin/corredores/cercos', { preHandler: requireAdmin }, async (req: any, reply) => {
  const quien = String(req.body?.quien ?? '').trim();
  if (!quien) return reply.status(400).send({ error: 'Falta el nombre o el email' });
  const { rows: usuarios } = await db.query(
    `SELECT id, display_name FROM users
      WHERE LOWER(email) = LOWER($1) OR LOWER(display_name) = LOWER($1)`, [quien],
  );
  if (usuarios.length === 0) return reply.status(404).send({ error: `No hay nadie con nombre o email "${quien}"` });
  if (usuarios.length > 1) return reply.status(400).send({ error: 'Ese nombre lo tienen varios; usa el email' });
  const { id: userId, display_name: nombre } = usuarios[0];

  const { rows: suyas } = await db.query(
    `SELECT cell_x, cell_y FROM cells WHERE owner_id = $1`, [userId],
  );
  if (suyas.length === 0) return reply.status(400).send({ error: `${nombre} no tiene territorio todavía` });

  const propias: Celda[] = suyas.map((c: any) => ({ x: c.cell_x, y: c.cell_y }));

  // Zona por zona, no todo el territorio de golpe. Quien ha corrido en
  // Barcelona y un fin de semana fuera tiene una caja con cientos de km de
  // vacío en medio: antes eso era un "demasiado para calcularlo" y a esa
  // persona no se le podía mirar el cerco nunca.
  const encerradas: Celda[] = [];
  let zonasSinMirar = 0;
  for (const zona of gruposDeCeldas(propias)) {
    const caja = cajaDe(zona);
    const ancho = caja.x1 - caja.x0 + 1, alto = caja.y1 - caja.y0 + 1;
    if (ancho * alto > MAX_CAJA_CERCO) { zonasSinMirar++; continue; }
    // Sin spread: con decenas de miles de celdas, push(...) revienta la pila.
    for (const c of celdasEncerradas(zona, caja)) encerradas.push(c);
  }
  if (encerradas.length === 0 && zonasSinMirar > 0) {
    return reply.status(400).send({
      error: `${nombre} tiene ${zonasSinMirar} zona(s) que abarcan más de 10 × 10 km: demasiado para calcularlo.`,
    });
  }
  if (encerradas.length === 0) return reply.send({ ok: true, corredor: nombre, nuevas: 0, mensaje: `${nombre} no tiene ningún cerco cerrado.` });
  if (encerradas.length > MAX_CELDAS_RELLENO) {
    return reply.status(400).send({ error: `Saldrían ${encerradas.length} celdas: demasiadas, míralo a mano antes.` });
  }

  const cerco = await ocuparCercadas(db, userId, encerradas, null);
  const puntos = (cerco.total - cerco.robadas) + cerco.robadas * 2;

  if (cerco.total > 0) {
    // Una celda vale lo mismo pisada que rodeada: +1 la libre, +2 la que le
    // quitas a alguien (y a ese se le resta 1, dentro de ocuparCercadas).
    await db.query(
      `UPDATE user_stats SET total_cells = COALESCE(total_cells, 0) + $2,
                             total_points = total_points + $3
        WHERE user_id = $1`,
      [userId, cerco.total, puntos],
    );
    invalidateViewportCache(encerradas);
    await recalcularCasillasAparte(casillasDe(encerradas), req.log);
    await avisarCercados(db, cerco.victimas, nombre);
    await db.query(
      `INSERT INTO avisos (titulo, texto, boton, etiqueta, sello, nota, publico, corredor, automatico)
       VALUES ($1, $2, $3, $4, $5, $6, 'corredor', $7, TRUE)`,
      [
        'Cerco cobrado',
        `Ya vale cerrar una zona *entre varios días*: lo que rodea tu territorio es tuyo. Acabas de cobrar *${cerco.total.toLocaleString('es-ES')} celdas* y *${puntos.toLocaleString('es-ES')} puntos*.`,
        'Ver el mapa',
        'Regla nueva',
        'Territorio',
        `+${cerco.total.toLocaleString('es-ES')}\nCELDAS`,
        nombre,
      ],
    ).catch((e: any) => req.log.warn({ err: String(e) }, 'no se pudo crear el aviso del cerco'));
  }

  return reply.send({
    ok: true, corredor: nombre, encerradas: encerradas.length,
    nuevas: cerco.total, robadas: cerco.robadas, puntos,
  });
});

// ── Resumen para el administrador ───────────────────────────────────────────

/** Solo para quien tenga la marca de administrador (users.es_admin), que se
 *  pone desde el panel. No basta con estar autenticado. */
const requireAdminApp = async (req: any, reply: any) => {
  const { rows } = await db.query('SELECT es_admin FROM users WHERE id = $1', [req.userId]);
  if (!rows[0]?.es_admin) return reply.status(403).send({ error: 'Solo para administración' });
};

/** Lo que Ibanto ve en su perfil y nadie más: cómo va la cosa hoy, quién sigue
 *  vivo y quién se está descolgando. Números agregados y nombres, nunca
 *  emails ni por dónde corre nadie. */
app.get('/admin/resumen', { preHandler: [requireAuth, requireAdminApp] }, async (_req: any, reply) => {
  const [hoy, semana, gente, avisos, correos, marcadas] = await Promise.all([
    db.query(`SELECT
       (SELECT COUNT(*)::int FROM runs WHERE (created_at AT TIME ZONE 'Europe/Madrid')::date = (NOW() AT TIME ZONE 'Europe/Madrid')::date) AS carreras,
       (SELECT COUNT(DISTINCT user_id)::int FROM runs WHERE (created_at AT TIME ZONE 'Europe/Madrid')::date = (NOW() AT TIME ZONE 'Europe/Madrid')::date) AS corredores,
       (SELECT COUNT(*)::int FROM users WHERE (ultimo_acceso_at AT TIME ZONE 'Europe/Madrid')::date = (NOW() AT TIME ZONE 'Europe/Madrid')::date) AS han_abierto,
       (SELECT COUNT(*)::int FROM users WHERE (created_at AT TIME ZONE 'Europe/Madrid')::date = (NOW() AT TIME ZONE 'Europe/Madrid')::date) AS altas`),
    db.query(`SELECT
       (SELECT COUNT(*)::int FROM users WHERE created_at >= NOW() - INTERVAL '7 days') AS altas,
       (SELECT COUNT(*)::int FROM runs WHERE created_at >= NOW() - INTERVAL '7 days') AS carreras,
       (SELECT COALESCE(ROUND(SUM(distance_km)::numeric, 1), 0) FROM runs WHERE created_at >= NOW() - INTERVAL '7 days') AS km,
       (SELECT COUNT(*)::int FROM cells WHERE claimed_at >= NOW() - INTERVAL '7 days') AS celdas`),
    // Estos contadores cuentan PERSONAS, así que el ejército queda fuera: si no,
    // el panel diría que hay cinco corredores más de los que hay y cinco
    // "sin estrenar" que no van a estrenarse nunca.
    db.query(`SELECT
       (SELECT COUNT(*)::int FROM users WHERE NOT es_bot AND email NOT ILIKE '%@corrr.es' AND email NOT ILIKE '%+googletest@%') AS total,
       (SELECT COUNT(*)::int FROM users u WHERE NOT u.es_bot AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.user_id = u.id)
          AND u.email NOT ILIKE '%@corrr.es' AND u.email NOT ILIKE '%+googletest@%') AS sin_estrenar,
       (SELECT COUNT(*)::int FROM users u WHERE NOT u.es_bot AND EXISTS (SELECT 1 FROM runs r WHERE r.user_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.user_id = u.id AND r.created_at >= NOW() - INTERVAL '14 days')) AS dormidos,
       (SELECT COUNT(*)::int FROM users WHERE NOT es_bot AND ultimo_acceso_at >= NOW() - INTERVAL '7 days') AS activos_semana`),
    db.query(`SELECT COUNT(*)::int AS activos FROM avisos WHERE activo AND (hasta IS NULL OR hasta > NOW())`),
    db.query(`SELECT campana, COUNT(*)::int AS enviados,
                     COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM runs r WHERE r.user_id = e.user_id AND r.created_at > e.enviado_at))::int AS salieron
                FROM email_envios e GROUP BY campana ORDER BY MAX(enviado_at) DESC LIMIT 3`),
    db.query(`SELECT COUNT(*)::int AS n FROM runs WHERE flagged_reason IS NOT NULL AND created_at >= NOW() - INTERVAL '30 days'`),
  ]);

  // Los números de arriba dicen CUÁNTOS, y eso no sirve para hacer nada. Con
  // el nombre sí: se le puede escribir, picar o simplemente saber quién está
  // jugando hoy. El ejército y las cuentas de prueba quedan fuera, igual que
  // en los contadores: aquí se mira a la gente.
  const NO_PRUEBA = `NOT u.es_bot AND u.email NOT ILIKE '%@corrr.es' AND u.email NOT ILIKE '%+googletest@%'`;

  const [corrieron, robos, altasHoy, abrieron, dias] = await Promise.all([
    db.query(
      `SELECT u.display_name AS nombre, COUNT(*)::int AS carreras,
              COALESCE(ROUND(SUM(r.distance_km)::numeric, 1), 0) AS km
         FROM runs r JOIN users u ON u.id = r.user_id
        WHERE (r.created_at AT TIME ZONE 'Europe/Madrid')::date = (NOW() AT TIME ZONE 'Europe/Madrid')::date
          AND ${NO_PRUEBA}
        GROUP BY u.display_name
        ORDER BY SUM(r.distance_km) DESC NULLS LAST
        LIMIT 20`),
    // Un robo es una fila de 'robo_notif': ladrón, víctima y la carrera en la
    // que pasó. Se agrupa por pareja porque "KarolK le ha robado 3 veces a
    // Ibanto" se lee mejor que tres líneas iguales.
    //
    // Aquí NO se filtra el ejército, al revés que arriba: si algún día empieza
    // a robar, es precisamente lo que hay que ver.
    db.query(
      `SELECT l.display_name AS ladron, v.display_name AS victima, COUNT(*)::int AS veces
         FROM taunts t
         JOIN users l ON l.id = t.from_user_id
         JOIN users v ON v.id = t.to_user_id
        WHERE t.mode = 'robo_notif'
          AND (t.created_at AT TIME ZONE 'Europe/Madrid')::date = (NOW() AT TIME ZONE 'Europe/Madrid')::date
        GROUP BY 1, 2
        ORDER BY veces DESC
        LIMIT 20`),
    db.query(
      `SELECT u.display_name AS nombre, u.city AS ciudad
         FROM users u
        WHERE (u.created_at AT TIME ZONE 'Europe/Madrid')::date = (NOW() AT TIME ZONE 'Europe/Madrid')::date
          AND ${NO_PRUEBA}
        ORDER BY u.created_at DESC LIMIT 20`),
    db.query(
      `SELECT u.display_name AS nombre
         FROM users u
        WHERE (u.ultimo_acceso_at AT TIME ZONE 'Europe/Madrid')::date = (NOW() AT TIME ZONE 'Europe/Madrid')::date
          AND ${NO_PRUEBA}
        ORDER BY u.ultimo_acceso_at DESC LIMIT 30`),
    // Los últimos 7 días, para las barras. generate_series y no un GROUP BY a
    // secas: un día sin carreras TIENE que salir, con su barra a cero. Si se
    // cae de la lista, siete días flojos y siete días seguidos se dibujan
    // exactamente igual, que es justo lo que no puede pasar.
    db.query(
      `SELECT d::date AS dia,
              COUNT(r.id)::int AS carreras,
              COUNT(DISTINCT r.user_id)::int AS gente
         FROM generate_series(
                (NOW() AT TIME ZONE 'Europe/Madrid')::date - INTERVAL '6 days',
                (NOW() AT TIME ZONE 'Europe/Madrid')::date, INTERVAL '1 day') AS d
         LEFT JOIN runs r
           ON (r.created_at AT TIME ZONE 'Europe/Madrid')::date = d::date
        GROUP BY 1 ORDER BY 1`),
  ]);

  // Quién se está descolgando: entró pero lleva sin correr. Con nombre, para
  // poder escribirle o picarle; sin email ni ubicación.
  const { rows: flojos } = await db.query(
    `SELECT u.display_name AS nombre,
            (SELECT MAX(r.created_at) FROM runs r WHERE r.user_id = u.id) AS ultima_carrera,
            u.ultimo_acceso_at
       FROM users u
      WHERE u.email NOT ILIKE '%@corrr.es' AND u.email NOT ILIKE '%+googletest@%'
        -- Solo quien LLEGÓ A CORRER y ha dejado de hacerlo: los que no se han
        -- estrenado ya salen contados arriba, y repetirlos aquí solo tapaba a
        -- los que de verdad se están descolgando.
        AND EXISTS (SELECT 1 FROM runs r WHERE r.user_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.user_id = u.id AND r.created_at >= NOW() - INTERVAL '5 days')
      ORDER BY (SELECT MAX(r.created_at) FROM runs r WHERE r.user_id = u.id) ASC
      LIMIT 10`,
  );

  const { rows: versiones } = await db.query(
    `SELECT COALESCE(plataforma, 'sin saber') AS plataforma, COUNT(*)::int AS n
       FROM users WHERE ultimo_acceso_at >= NOW() - INTERVAL '30 days'
      GROUP BY 1 ORDER BY n DESC`,
  );

  const { rows: desdeCuando } = await db.query(
    `SELECT MIN(ultimo_acceso_at) AS desde FROM users WHERE ultimo_acceso_at IS NOT NULL`,
  );

  return reply.send({
    // Los accesos se empezaron a guardar el 29-sep-2026: hasta que pase una
    // semana, "cuántos entran" se queda corto y hay que decirlo.
    accesosDesde: desdeCuando[0]?.desde ? new Date(desdeCuando[0].desde).toISOString() : null,
    hoy: hoy.rows[0],
    // Los mismos datos de "hoy", pero con nombre y apellidos.
    quienes: {
      corrieron: corrieron.rows,
      robos: robos.rows,
      altas: altasHoy.rows,
      abrieron: abrieron.rows.map((r: any) => r.nombre),
    },
    dias: dias.rows.map((r: any) => ({
      dia: new Date(r.dia).toISOString().slice(0, 10),
      carreras: r.carreras,
      gente: r.gente,
    })),
    semana: semana.rows[0],
    gente: gente.rows[0],
    avisosActivos: avisos.rows[0].activos,
    correos: correos.rows,
    carrerasMarcadas: marcadas.rows[0].n,
    flojos: flojos.map((f: any) => ({
      nombre: f.nombre,
      ultimaCarrera: f.ultima_carrera ? new Date(f.ultima_carrera).toISOString() : null,
      ultimoAcceso: f.ultimo_acceso_at ? new Date(f.ultimo_acceso_at).toISOString() : null,
    })),
    porPlataforma: versiones,
  });
});

/** Dar (o quitar) la marca de administrador. Desde el panel. */
app.post('/admin/administrador', { preHandler: requireAdmin }, async (req: any, reply) => {
  const quien = String(req.body?.quien ?? '').trim();
  const dar = req.body?.dar !== false;
  if (!quien) return reply.status(400).send({ error: 'Falta el nombre o el email' });
  const { rows } = await db.query(
    `UPDATE users SET es_admin = $2
      WHERE LOWER(email) = LOWER($1) OR LOWER(display_name) = LOWER($1)
      RETURNING display_name`,
    [quien, dar],
  );
  if (rows.length === 0) return reply.status(404).send({ error: `No hay nadie con nombre o email "${quien}"` });
  return reply.send({ ok: true, quienes: rows.map((r: any) => r.display_name), dar });
});

/** La cuenta con la que entra quien revisa la app en Apple.
 *
 *  Apple EXIGE una cuenta que funcione con cada envío, y en el de octubre de
 *  2026 tumbaron la versión por esto (directriz 2.1): las notas de revisión
 *  decían que `applereview@corrr.es` estaba "creada y verificada" y **nunca se
 *  llegó a crear**. Nadie lo notó porque es la única cuenta de CORRR que no usa
 *  ninguna persona: solo se entera Apple, y se entera rechazando.
 *
 *  Por eso se crea desde aquí y no a mano en la base de datos: así se puede
 *  rehacer en un minuto cada vez que haga falta, y comprobar que sigue viva
 *  antes de enviar. La contraseña se escribe en el panel y no está en el
 *  código — este repositorio es público.
 *
 *  Nace VERIFICADA porque no hay buzón detrás de ese correo: el `@corrr.es` es
 *  solo un nombre, y el correo de verificación no llegaría a ninguna parte.
 *  Y nace normal y corriente, SIN la marca de administrador: quien revisa tiene
 *  que ver exactamente la misma app que cualquiera.
 *
 *  No ensucia nada: los contadores del resumen y las campañas de correo ya
 *  dejan fuera cualquier dirección `@corrr.es`. */
app.post('/admin/cuenta-revision', { preHandler: requireAdmin }, async (req: any, reply) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const password = String(req.body?.password ?? '');
  const nombre = String(req.body?.nombre ?? 'AppleReview').trim();
  const ciudad = String(req.body?.ciudad ?? 'Bilbao').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return reply.status(400).send({ error: 'Ese correo no vale' });
  }
  if (password.length < 8) {
    return reply.status(400).send({ error: 'La contraseña tiene que tener 8 letras o más' });
  }
  const ph = await hash(password);

  const { rows: ya } = await db.query('SELECT id FROM users WHERE LOWER(email) = $1', [email]);
  if (ya.length) {
    // Ya estaba: se le pone la contraseña nueva y se deja verificada. Sirve
    // igual para arreglarla si alguien la tocó, sin tener que borrarla.
    await db.query(
      `UPDATE users SET password_hash = $2, email_verified = TRUE, verify_token = NULL,
                        es_admin = FALSE
        WHERE id = $1`, [ya[0].id, ph]);
    return reply.send({ ok: true, creada: false, email, nombre: null });
  }

  // El nombre visible es único en toda la app, así que si estuviera cogido se
  // dice en vez de reventar con un error de base de datos.
  const { rows: choca } = await db.query(
    'SELECT id FROM users WHERE LOWER(display_name) = LOWER($1)', [nombre]);
  if (choca.length) {
    return reply.status(400).send({ error: `El nombre "${nombre}" ya lo tiene otro corredor` });
  }

  const { rows } = await db.query(
    `INSERT INTO users (email, password_hash, display_name, city, email_verified, age_confirmed_at)
     VALUES ($1,$2,$3,$4,TRUE,NOW()) RETURNING id`,
    [email, ph, nombre, ciudad]);
  await db.query('INSERT INTO user_stats (user_id) VALUES ($1)', [rows[0].id]).catch(() => {});
  return reply.send({ ok: true, creada: true, email, nombre });
});

/** ¿Está viva la cuenta de revisión? Se mira ANTES de enviar a Apple. No
 *  devuelve la contraseña —no se puede, se guarda cifrada— pero sí lo que hace
 *  que el acceso falle: que no exista, que no tenga contraseña o que esté sin
 *  verificar. */
app.get('/admin/cuenta-revision', { preHandler: requireAdmin }, async (req: any, reply) => {
  const email = String((req.query as any)?.email ?? '').trim().toLowerCase();
  if (!email) return reply.status(400).send({ error: 'Falta el correo' });
  const { rows } = await db.query(
    `SELECT display_name, city, email_verified, password_hash IS NOT NULL AS tiene_clave,
            es_admin, created_at
       FROM users WHERE LOWER(email) = $1`, [email]);
  if (!rows.length) return reply.send({ existe: false });
  const u = rows[0];
  return reply.send({
    existe: true, nombre: u.display_name, ciudad: u.city,
    verificada: u.email_verified, tieneClave: u.tiene_clave, esAdmin: u.es_admin,
    desde: u.created_at,
    puedeEntrar: u.email_verified === true && u.tiene_clave === true,
  });
});

// ── Objetos del mapa (calabazas de Halloween y lo que venga) ────────────────

/** Los objetos libres que hay a la vista. La app los pinta como pinta el
 *  territorio; cogerlos es pasar por encima corriendo, y de eso se encarga el
 *  servidor al guardar la carrera. */
/** Siembra automática: EL EVENTO VA A DONDE ESTÁ LA GENTE.
 *
 *  El problema que resuelve, medido el 16-oct-2026: la siembra del panel se
 *  cuelga del TERRITORIO —siembra alrededor de cada corredor que tenga celdas—
 *  y de 54 personas, **33 no habían corrido nunca**. Eran **25 ciudades con 27
 *  personas dentro** (Bilbao, Sevilla, Málaga, Zaragoza, Burgos, Jaén, Cádiz,
 *  Albacete, Plasencia, Terrassa…) donde el evento sencillamente NO HABRÍA
 *  EXISTIDO. La mitad de la gente. Y lo mismo para quien se diera de alta
 *  durante los diez días: el mapa, sembrado el día 22, no les alcanzaba.
 *
 *  Sembrar antes "por si acaso" no vale: una calabaza mide 10×10 m y hay que
 *  pisar ese cuadrado, así que repartirlas por España las deja en el campo.
 *  Hace falta saber DÓNDE está cada uno, y el servidor lo sabe exactamente en
 *  un momento: cuando la app le pide el mapa.
 *
 *  Así que si alguien mira su zona durante el evento y ahí no hay NADA, se
 *  siembra en ese momento y le salen en esa misma respuesta. No tiene que
 *  correr antes, ni esperar a que lo haga otro, ni que nadie pulse nada.
 *
 *  Cinco frenos, porque esto escribe en la base de datos desde una consulta
 *  que se llama cada vez que el mapa se mueve:
 *
 *    1. Solo con un evento VIVO, y heredando su fecha de fin y sus puntos
 *       (así el contador por evento sigue cuadrando, §9-bis).
 *    2. Solo a quien le toque Halloween, igual que al recoger.
 *    3. Solo si el encuadre es pequeño: alguien mirando su barrio, no alguien
 *       paseando el mapa por España.
 *    4. Solo si no hay NI UNA libre en varios kilómetros a la redonda — no
 *       basta con que el encuadre esté vacío, o bastaría con mirar al hueco de
 *       al lado para que salieran más.
 *    5. Una vez cada seis horas por persona, y un techo global. La marca se
 *       pone AUNQUE no se haya podido sembrar (sitio sin calles ni celdas), que
 *       si no se reintentaría lo caro en cada movimiento del mapa.
 */
const SIEMBRA_AUTO_CUANTAS = 25;
/** Radio, en celdas de 10 m: 150 = 1,5 km alrededor de donde mira. */
const SIEMBRA_AUTO_RADIO = 150;
/** Y a cuánto hay que mirar para decidir que "no hay nada": 5 km. */
const SIEMBRA_AUTO_MIRAR = 500;
/** Si se sembró de verdad, no hace falta volver a mirar en un buen rato. */
const SIEMBRA_AUTO_ESPERA_HORAS = 6;
/** Pero si NO se pudo poner nada, la espera tiene que ser corta.
 *
 *  Probándolo el 16-oct salió así: Iban miró Burgos —donde no hay ni una calle
 *  descargada ni nadie que haya corrido— y no se pudo sembrar. Eso le marcó
 *  las seis horas, y cuando miró Zaragoza, **donde sí había sitio**, el freno
 *  lo paró y no salió nada. Un intento fallido no puede cerrar la puerta en
 *  los sitios donde sí funcionaría: lo único que hay que evitar es repetir el
 *  trabajo caro en cada movimiento del dedo, y para eso sobran 20 minutos. */
const SIEMBRA_AUTO_ESPERA_FALLO_MIN = 20;
/** Encuadre máximo en celdas (1.200 = 12 km): más que eso no es "su zona". */
const SIEMBRA_AUTO_MAX_CAJA = 1200;
/** Red de seguridad: objetos libres en toda España. */
const SIEMBRA_AUTO_TECHO = 20_000;

async function sembrarDondeMira(
  userId: string,
  caja: { x0: number; x1: number; y0: number; y1: number },
): Promise<boolean> {
  // (3) ¿Está mirando su zona o paseando el mapa?
  if (caja.x1 - caja.x0 > SIEMBRA_AUTO_MAX_CAJA) return false;
  if (caja.y1 - caja.y0 > SIEMBRA_AUTO_MAX_CAJA) return false;

  // (1) ¿Hay evento vivo? De aquí salen las fechas y los puntos.
  const { rows: ev } = await db.query(
    `SELECT hasta, MIN(desde) AS empieza, MAX(puntos)::int AS puntos FROM objetos
      WHERE tipo = 'calabaza'
        AND hasta IS NOT DISTINCT FROM (SELECT MAX(hasta) FROM objetos WHERE tipo = 'calabaza')
      GROUP BY hasta`);
  const hasta = ev[0]?.hasta ? new Date(ev[0].hasta) : null;
  if (!hasta || hasta <= new Date()) return false;
  // Las que nacen aquí empiezan CUANDO EMPIEZA EL EVENTO, no cuando alguien
  // mira el mapa. El día 22 por la noche se siembra con fecha de arranque el
  // 23, y sin esto quien viva en una ciudad sin territorio —que es justo a
  // quien esto va dirigido— habría podido cogerlas un día antes que el resto.
  const empieza = ev[0]?.empieza ? new Date(ev[0].empieza) : new Date();
  const desde = empieza > new Date() ? empieza : new Date();

  // (2) y (5): a quién le toca, y cuándo se le sembró por última vez.
  const { rows: yo } = await db.query(
    'SELECT display_name, objetos_sembrados_at, objetos_sembrados_ok FROM users WHERE id = $1', [userId]);
  if (!yo.length) return false;
  if (!ajusteLeToca(await valorAjuste('halloween'), yo[0].display_name)) return false;
  const ultima = yo[0].objetos_sembrados_at ? new Date(yo[0].objetos_sembrados_at).getTime() : 0;
  const espera = yo[0].objetos_sembrados_ok
    ? SIEMBRA_AUTO_ESPERA_HORAS * 3600 * 1000
    : SIEMBRA_AUTO_ESPERA_FALLO_MIN * 60 * 1000;
  if (Date.now() - ultima < espera) return false;

  const cx = Math.round((caja.x0 + caja.x1) / 2);
  const cy = Math.round((caja.y0 + caja.y1) / 2);

  // (4) ¿De verdad no hay nada cerca?
  const { rows: cerca } = await db.query(
    `SELECT 1 FROM objetos
      WHERE tomado_por IS NULL AND (hasta IS NULL OR hasta > NOW())
        AND cell_x BETWEEN $1 AND $2 AND cell_y BETWEEN $3 AND $4 LIMIT 1`,
    [cx - SIEMBRA_AUTO_MIRAR, cx + SIEMBRA_AUTO_MIRAR,
     cy - SIEMBRA_AUTO_MIRAR, cy + SIEMBRA_AUTO_MIRAR]);
  if (cerca.length > 0) return false;

  // (5) El techo global.
  const { rows: cuantos } = await db.query(
    `SELECT COUNT(*)::int n FROM objetos WHERE tomado_por IS NULL AND (hasta IS NULL OR hasta > NOW())`);
  if ((cuantos[0]?.n ?? 0) >= SIEMBRA_AUTO_TECHO) {
    console.warn('[Objetos] techo alcanzado, no se siembra automáticamente');
    return false;
  }

  // La marca se pone ANTES de sembrar, para que dos peticiones a la vez no
  // siembren dos veces. De momento como FALLIDA: si todo sale bien se cambia
  // abajo. Así, si la siembra revienta a mitad, la espera es la corta.
  await db.query(
    'UPDATE users SET objetos_sembrados_at = NOW(), objetos_sembrados_ok = FALSE WHERE id = $1',
    [userId]);

  const nuevas = await sembrar(db, {
    cuantos: SIEMBRA_AUTO_CUANTAS, tipo: 'calabaza', puntos: ev[0].puntos || 200,
    desde, hasta,
    caja: { x0: cx - SIEMBRA_AUTO_RADIO, x1: cx + SIEMBRA_AUTO_RADIO,
            y0: cy - SIEMBRA_AUTO_RADIO, y1: cy + SIEMBRA_AUTO_RADIO },
  }).catch(() => [] as { x: number; y: number }[]);
  if (nuevas.length === 0) {
    // Sin calles descargadas y sin celdas corridas no hay dónde ponerlas. Se
    // queda marcado como fallo, así que se reintenta en veinte minutos y no
    // le estropea la siembra en el siguiente sitio que mire.
    console.warn(`[Objetos] ${yo[0].display_name} mira una zona vacía y no hay dónde sembrar (ni calles ni celdas en ${cx},${cy})`);
    return false;
  }
  const fantasmas = await sembrarFantasmas(db, {
    calabazas: nuevas, desde, hasta, premios: PREMIOS_FANTASMA,
  }).catch(() => 0);
  await db.query('UPDATE users SET objetos_sembrados_ok = TRUE WHERE id = $1', [userId]);
  console.log(`[Objetos] sembradas ${nuevas.length} calabazas y ${fantasmas} fantasmas para ${yo[0].display_name} (${cx},${cy})`);
  return true;
}

app.get('/objetos/viewport', { preHandler: requireAuth }, async (req: any, reply) => {
  const { north, south, east, west } = req.query as any;
  const n = parseFloat(north), s2 = parseFloat(south);
  const e = parseFloat(east), w = parseFloat(west);
  if (![n, s2, e, w].every(Number.isFinite)) {
    return reply.status(400).send({ error: 'north, south, east, west requeridos (float)' });
  }
  const sw = coordToCell(s2, w);
  const ne = coordToCell(n, e);
  const caja = { x0: sw.x, x1: ne.x, y0: sw.y, y1: ne.y };
  const mirar = () => db.query(
    `SELECT id, cell_x, cell_y, puntos, tipo, doble FROM objetos
      WHERE tomado_por IS NULL AND desde <= NOW() AND (hasta IS NULL OR hasta > NOW())
        AND cell_x BETWEEN $1 AND $2 AND cell_y BETWEEN $3 AND $4
        AND (tipo IN ('calabaza', 'fantasma', 'zombi') OR ${LOGO_ES_SUYO('objetos.', '$5')})
      LIMIT 500`,
    [caja.x0, caja.x1, caja.y0, caja.y1, req.userId]);
  let { rows } = await mirar();
  // Si aquí no hay nada, puede que sea la primera persona que mira este trozo
  // de mapa. Se siembra y se vuelve a mirar, para que le salgan YA.
  if (rows.length === 0 && await sembrarDondeMira(req.userId, caja).catch(() => false)) {
    ({ rows } = await mirar());
  }
  // El dibujo y el cartel de los logos de los retos, si hay alguno a la
  // vista. Va con los objetos y no en otra petición: así nunca llega un logo
  // sin saber cómo pintarlo. Las apps viejas ignoran el campo.
  const tipos: Record<string, { imagen: string; cartel: string; nombre: string }> = {};
  const deMarca = [...new Set(rows.map((r: any) => r.tipo as string))]
    .filter(t => !['calabaza', 'fantasma', 'zombi'].includes(t));
  if (deMarca.length > 0) {
    const { rows: suyas } = await db.query('SELECT datos FROM campanas WHERE tipo = ANY($1)', [deMarca]);
    for (const { datos: c } of suyas) {
      tipos[c.tipo] = { imagen: c.imagen, cartel: c.cartel, nombre: c.nombre };
      // Los dobles se dibujan distinto SIN versión nueva de la app: ella pinta
      // y habla según el `tipo` que le llega, así que a un doble se le da un
      // tipo propio («tienda-pepe#x2») con su dibujo y su cartel. Es solo un
      // nombre para la respuesta: en la base de datos sigue siendo del reto.
      // Sin dibujo propio, el mismo del logo normal: así la 1.11.20 puede
      // sonar distinto (el tipo acaba en «#x2») aunque se vea igual.
      if (rows.some((r: any) => r.doble && r.tipo === c.tipo)) {
        tipos[tipoDoble(c.tipo)] = {
          imagen: c.dobles?.imagen || c.imagen, cartel: c.dobles?.cartel || CARTEL_DOBLE, nombre: c.nombre,
        };
      }
    }
  }
  return reply.send({
    objetos: rows.map((r: any) => ({
      id: r.id, x: r.cell_x, y: r.cell_y, puntos: r.puntos,
      tipo: r.doble && tipos[tipoDoble(r.tipo)] ? tipoDoble(r.tipo) : r.tipo,
    })),
    tipos,
  });
});

/** Marcador del evento: quién lleva más. Lo usa el cartel del ganador y, si
 *  algún día queremos, una pantalla dentro de la app. */
/** Interruptores del juego que se encienden sin sacar versión.
 *
 *  Existe porque la build de Halloween se sube semanas antes del 29 de
 *  octubre: la app lleva las calabazas y los mensajes dentro, pero apagados,
 *  y se encienden desde el panel el día que toca. Sin esto habría que acertar
 *  con la fecha de publicación de dos tiendas, una de ellas Apple. */
/** Tres estados, no dos: 'no', 'si' o 'prueba:<nombre>'.
 *
 *  El de prueba existe porque esto es la primera vez que se monta un evento y
 *  hay que verlo funcionando antes de soltarlo: se enciende para UNA persona,
 *  que sale a correr y comprueba que la calabaza se ve, se recoge, suma y
 *  desbloquea el mensaje. El resto de la gente no se entera de nada. */
async function valorAjuste(clave: string): Promise<string> {
  const { rows } = await db.query('SELECT valor FROM ajustes_juego WHERE clave = $1', [clave]);
  return rows[0]?.valor ?? 'no';
}

/** ¿Le toca a ESTE corredor? */
function ajusteLeToca(valor: string, nombre: string | null, grupos: string[] = []): boolean {
  if (valor === 'si') return true;
  if (!valor.startsWith('prueba:')) return false;
  // Puede ser una lista separada por comas: las campañas se prueban entre
  // varios (Iban y el cliente). El alta no prohíbe una coma en el nombre;
  // quien la llevara no podría entrar en una prueba, y ya está.
  const soloPara = valor.slice('prueba:'.length).split(',').map(s => s.trim().toLowerCase());
  if (nombre && soloPara.includes(nombre.trim().toLowerCase())) return true;
  // Y grupos (`grupo:Probadores`, 19-nov-2026): se mira quién está en el grupo
  // AHORA, así que meter a alguien en el grupo basta para que entre.
  return grupos.some(g => soloPara.includes('grupo:' + g.trim().toLowerCase()));
}

/** «prueba:Ibanto,grupo:Probadores» → «Ibanto, grupo Probadores»: como se lee
 *  en el panel y como se puede volver a escribir en «Quién la prueba». */
function quienesPrueban(modo: string): string {
  if (!modo.startsWith('prueba:')) return '';
  return modo.slice('prueba:'.length).split(',')
    .map(s => (s.startsWith('grupo:') ? 'grupo ' + s.slice('grupo:'.length) : s)).join(', ');
}

app.get('/app/ajustes', { preHandler: requireAuth }, async (req: any, reply) => {
  const valor = await valorAjuste('halloween');
  // El nombre solo se pide si hace falta decidir una prueba.
  let nombre: string | null = null;
  if (valor.startsWith('prueba:')) {
    const { rows } = await db.query('SELECT display_name FROM users WHERE id = $1', [req.userId]);
    nombre = rows[0]?.display_name ?? null;
  }
  return reply.send({ halloween: ajusteLeToca(valor, nombre) });
});

app.get('/admin/ajustes', { preHandler: requireAdmin }, async (_req, reply) => {
  const valor = await valorAjuste('halloween');
  return reply.send({
    halloween: valor === 'si',
    modo: valor === 'si' ? 'todos' : (valor.startsWith('prueba:') ? 'prueba' : 'apagado'),
    corredor: valor.startsWith('prueba:') ? valor.slice('prueba:'.length) : '',
  });
});

app.post('/admin/ajustes', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { clave, modo, corredor } = req.body ?? {};
  if (clave !== 'halloween') return reply.status(400).send({ error: 'Ajuste desconocido' });

  let valor = 'no';
  if (modo === 'todos') valor = 'si';
  else if (modo === 'prueba') {
    const quien = String(corredor ?? '').trim();
    if (!quien) return reply.status(400).send({ error: 'Para probarlo hace falta el nombre del corredor' });
    const { rows } = await db.query(
      'SELECT display_name FROM users WHERE LOWER(display_name) = LOWER($1)', [quien],
    );
    if (rows.length === 0) return reply.status(400).send({ error: `No hay ningún corredor que se llame "${quien}"` });
    valor = `prueba:${rows[0].display_name}`;
  }

  await db.query(
    `INSERT INTO ajustes_juego (clave, valor) VALUES ($1, $2)
     ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, cambiado_at = NOW()`,
    [clave, valor],
  );
  return reply.send({
    ok: true, clave,
    modo: valor === 'si' ? 'todos' : (valor === 'no' ? 'apagado' : 'prueba'),
    corredor: valor.startsWith('prueba:') ? valor.slice('prueba:'.length) : '',
  });
});

/** Campaña de marca: el logo que se esconde por la calle, sin sacar versión.
 *
 *  Halloween llevaba la calabaza, el fantasma y el cartel de Retos escritos
 *  DENTRO de la app, y cada evento nuevo habría pedido pasar por las dos
 *  tiendas. Desde la 1.11.13 la app pide aquí el dibujo de cada objeto (una
 *  dirección https, como la imagen de los avisos), lo que dice el cartel al
 *  pisarlo y la pantalla de Retos entera. Si algo falla, pinta la calabaza.
 *
 *  Puede haber varias a la vez (Iban, 2-nov): cada una es una fila de `campanas`
 *  con su interruptor (`modo`: no / si / prueba:<nombre>), y en la app salen como
 *  una lista de retos. Sus logos solo los ve y los coge quien se apunta
 *  (`campana_apuntados`, LOGO_ES_SUYO). */
const ADMIN_CORREDOR = 'Ibanto';

type Campana = {
  tipo: string;        // lo que va en objetos.tipo, p. ej. 'tienda-pepe'
  nombre: string;      // 'el logo de Tienda Pepe'
  imagen: string;      // https://… PNG con fondo transparente, cuadrado
  cartel: string;      // al pisarlo: '¡TIENDA PEPE! +{puntos}'
  fechas: string;      // Retos: 'DEL 10 AL 16 DE NOVIEMBRE'
  titulo: string;      // Retos: 'CAZA EL LOGO DE TIENDA PEPE'
  texto: string;       // Retos: cómo va
  premio: string;      // Retos: qué se gana y dónde se recoge
  foto?: string;       // Retos: https de la foto del premio (/campana/foto/<tipo>.jpg)
  normas?: string;     // Retos: las normas, una por línea
  ciudad: string;      // sus ciudades, separadas por comas: "Barcelona, Badalona"
  lugar: string;       // cómo las ha entendido OpenStreetMap: "Sevilla, Andalucía, España"
  /** Los límites de la PRIMERA ciudad (las campañas de antes solo tenían una). */
  limites: { sur: number; norte: number; oeste: number; este: number } | null;
  /** Una por ciudad (Iban, 6-nov: «poder poner varias ciudades y no solo una»).
   *  Las campañas guardadas antes no la llevan: valen `ciudad` y `limites`. */
  zonas?: { ciudad: string; lugar: string; limites: NonNullable<Campana['limites']>;
    /** La línea del término municipal ([lng, lat], una o más piezas), de
     *  Nominatim. Sin ella, la zona es el rectángulo `limites` (5-dic-2026). */
    poligono?: [number, number][][] }[];
  /** Cuántos ganan cuando el reto termina: los primeros de la clasificación
   *  (Iban, 12-nov: «lo elijo en cada reto»). Las de antes no lo llevan: 3. */
  ganan?: number;
  /** Logos que están siempre en el mismo sitio, p. ej. delante de la tienda
   *  (Iban, 18-nov-2026). `lat`/`lon`, el punto de la dirección; `x`/`y`, su
   *  casilla. Se cogen como cualquier logo (sin tope por persona: Iban, 18-nov,
   *  «cada persona puede coger tantos logos como quiera al día»); solo cambia
   *  dónde renacen, ver renacerLogoFijo. */
  fijos?: { direccion: string; lugar: string; lat: number; lon: number; x: number; y: number }[];
  /** Los logos dobles (Iban, 27-nov-2026): al sembrar, un `porcentaje` al azar
   *  vale el doble. Con `imagen` (https) se dibujan distintos y con `cartel` dicen
   *  otra cosa al pisarlos; sin ella se ven como los demás. Sin esta ficha, el
   *  10 % y nada distinto. Se edita en la pestaña Dobles del panel. */
  dobles?: { porcentaje: number; imagen: string; cartel: string };
};

const PORCENTAJE_DOBLES = 10;
const CARTEL_DOBLE = '¡DOBLE! +{puntos}';
/** El tipo con el que ve la app a un logo doble (solo en lo que se le manda). */
const tipoDoble = (tipo: string) => `${tipo}#x2`;

const MAX_LOGOS_FIJOS = 20; // 10 hasta el 22-nov-2026: Desseo tiene 15 tiendas

/** ¿Es la casilla de uno de los logos fijos de la campaña? */
function esLogoFijo(c: Campana | null, x: number, y: number): boolean {
  return !!c?.fijos?.some(f => f.x === x && f.y === y);
}

/** Planta los logos fijos de una campaña en sus casillas. Al sembrar
 *  (`reemplazar`), el que estuviera libre se cambia por uno con las fechas y
 *  los puntos de la tanda nueva: el ranking del reto solo cuenta la tanda de
 *  fin más alta (DE_ESTE_EVENTO), y uno con otra fecha no contaría. Al guardar
 *  la campaña solo se pone el que falte. Devuelve cuántos ha puesto. */
async function plantarFijos(
  client: { query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }> },
  tipo: string, fijos: NonNullable<Campana['fijos']>,
  desde: Date, hasta: Date, puntos: number, reemplazar: boolean,
): Promise<number> {
  let puestos = 0;
  for (const f of fijos) {
    if (reemplazar) {
      await client.query(
        'DELETE FROM objetos WHERE tipo = $1 AND cell_x = $2 AND cell_y = $3 AND tomado_por IS NULL', [tipo, f.x, f.y]);
    }
    const { rows } = await client.query(
      `INSERT INTO objetos (tipo, cell_x, cell_y, puntos, desde, hasta)
       SELECT $1, $2, $3, $4, $5, $6
        WHERE NOT EXISTS (SELECT 1 FROM objetos WHERE tipo = $1 AND cell_x = $2 AND cell_y = $3
                             AND tomado_por IS NULL AND (hasta IS NULL OR hasta > NOW()))
       RETURNING id`,
      [tipo, f.x, f.y, puntos, desde.toISOString(), hasta.toISOString()],
    );
    puestos += rows.length;
  }
  return puestos;
}

/** Cuando alguien coge un logo fijo, vuelve a salir en SU casilla a los
 *  `esperaMs` (5 min, como los demás logos), con sus puntos y su fecha de fin.
 *  Mientras tanto no lo ve nadie. */
async function renacerLogoFijo(
  client: { query: (sql: string, params?: any[]) => Promise<any> },
  o: { tipo: string; x: number; y: number; puntos: number }, hasta: Date, esperaMs: number,
): Promise<void> {
  await client.query(
    `INSERT INTO objetos (tipo, cell_x, cell_y, puntos, desde, hasta) VALUES ($1, $2, $3, $4, $5, $6)`,
    [o.tipo, o.x, o.y, o.puntos, new Date(Date.now() + esperaMs).toISOString(), hasta.toISOString()],
  );
}

/** Un reto con tres premios tiene tres ganadores y uno con un desayuno, uno:
 *  se escribe en el panel. Sin nada escrito, el podio. */
function cuantosGanan(c: { ganan?: unknown } | null | undefined): number {
  const n = Math.floor(Number(c?.ganan));
  return n >= 1 ? Math.min(n, 20) : 3;
}
type Caja = { x0: number; x1: number; y0: number; y1: number };

/** Las zonas de la campaña en celdas, una por ciudad: el municipio entero
 *  (Iban: «si la tienda está en Sevilla se planta en toda Sevilla»). Ahí se
 *  siembran los logos y ahí renacen. Se siembra sobre el mapa de calles, que va
 *  por longitud de calle, así que la mayoría cae en el casco y pocos en las
 *  pedanías. OJO: es el RECTÁNGULO que da OpenStreetMap, no la línea del
 *  término municipal; el de Barcelona mete también L'Hospitalet y Sant Adrià. */
function cajasDeCampana(c: Campana | null): { ciudad: string; caja: Caja; poligono?: [number, number][][] }[] {
  if (!c) return [];
  const zonas = c.zonas?.length ? c.zonas
    : (c.limites ? [{ ciudad: c.ciudad, lugar: c.lugar, limites: c.limites }] : []);
  return zonas.map(z => {
    const sw = coordToCell(z.limites.sur, z.limites.oeste);
    const ne = coordToCell(z.limites.norte, z.limites.este);
    return { ciudad: z.ciudad, caja: { x0: sw.x, x1: ne.x, y0: sw.y, y1: ne.y },
      poligono: (z as any).poligono as [number, number][][] | undefined };
  });
}

/** ¿Cae la celda dentro de la línea del término? Sin línea, sí (vale el
 *  rectángulo, como hasta el 5-dic-2026). Rayo hacia el este, pieza a pieza. */
function dentroDePoligono(piezas: [number, number][][] | undefined, x: number, y: number): boolean {
  if (!Array.isArray(piezas) || piezas.length === 0) return true;
  const { lat, lng } = cellToCoord(x + 0.5, y + 0.5);
  for (const anillo of piezas) {
    if (!Array.isArray(anillo) || anillo.length < 3) continue;
    let dentro = false;
    for (let i = 0, j = anillo.length - 1; i < anillo.length; j = i++) {
      const [xi, yi] = anillo[i], [xj, yj] = anillo[j];
      if ((yi > lat) !== (yj > lat) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) dentro = !dentro;
    }
    if (dentro) return true;
  }
  return false;
}

/** El filtro para `sembrar` de una zona: solo si tiene línea del término. */
function filtroDeZona(zona: { poligono?: [number, number][][] } | null | undefined) {
  const p = zona?.poligono;
  return p?.length ? (x: number, y: number) => dentroDePoligono(p, x, y) : undefined;
}

/** Dónde renace un logo cogido: en la ciudad donde estaba, para que a fuerza
 *  de cogerlos no se muden todos a la primera de la lista. */
function cajaDeCampana(c: Campana | null, x: number, y: number): Caja | null {
  const cajas = cajasDeCampana(c).map(z => z.caja);
  return cajas.find(k => x >= k.x0 && x <= k.x1 && y >= k.y0 && y <= k.y1) ?? cajas[0] ?? null;
}
/** Lo mismo, con la línea del término de esa ciudad si la tiene. */
function zonaDeCampana(c: Campana | null, x: number, y: number) {
  const zonas = cajasDeCampana(c);
  return zonas.find(({ caja: k }) => x >= k.x0 && x <= k.x1 && y >= k.y0 && y <= k.y1) ?? zonas[0] ?? null;
}

/** Los límites de una ciudad de España, de Nominatim (OpenStreetMap, gratis).
 *  Solo se llama al guardar la campaña desde el panel, nunca desde la app:
 *  Nominatim pide no pasar de una petición por segundo. */
async function limitesDeCiudad(ciudad: string): Promise<{ lugar: string; limites: Campana['limites']; poligono?: [number, number][][] } | null> {
  // polygon_threshold simplifica la línea a ~30 m: sobra para decidir dónde
  // cae un logo y deja la ficha en unos pocos KB.
  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(ciudad)}`
    + '&countrycodes=es&format=jsonv2&limit=1&featureType=city&polygon_geojson=1&polygon_threshold=0.0003';
  const res = await fetch(url, { headers: { 'User-Agent': 'CORRR/1.0 (hola@corrr.es)' } });
  if (!res.ok) return null;
  const [r] = await res.json() as any[];
  if (!r?.boundingbox) return null;
  const [sur, norte, oeste, este] = r.boundingbox.map(Number);
  // Solo el contorno de fuera de cada pieza (los agujeros, si los hay, cuentan
  // como dentro). Si no viene línea, la zona sigue siendo el rectángulo.
  const g = r.geojson;
  const piezas: [number, number][][] = g?.type === 'Polygon' ? [g.coordinates[0]]
    : g?.type === 'MultiPolygon' ? g.coordinates.map((p: any) => p[0]) : [];
  const poligono = piezas.filter(a => Array.isArray(a) && a.length >= 3);
  return { lugar: r.display_name, limites: { sur, norte, oeste, este }, ...(poligono.length ? { poligono } : {}) };
}

/** Dónde está una dirección (para los logos fijos). Vale también el punto de
 *  Google Maps tal cual se copia («41.39169, 2.16478»): es lo más exacto para
 *  ponerlo justo en la acera de la tienda, porque OpenStreetMap a veces da el
 *  centro del edificio. Las coordenadas no se le preguntan a nadie. */
async function sitioDeDireccion(texto: string): Promise<{ lugar: string; lat: number; lon: number; impreciso?: boolean } | null> {
  const m = texto.match(/^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
  if (m) {
    const lat = Number(m[1]), lon = Number(m[2]);
    // España con Canarias, con margen. Al revés (lon, lat) caería fuera.
    if (lat < 27 || lat > 44.5 || lon < -19 || lon > 5) return null;
    return { lugar: `${lat}, ${lon}`, lat, lon };
  }
  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(texto)}`
    + '&countrycodes=es&format=jsonv2&addressdetails=1&limit=1';
  const res = await fetch(url, { headers: { 'User-Agent': 'CORRR/1.0 (hola@corrr.es)' } });
  if (!res.ok) return null;
  const [r] = await res.json() as any[];
  const lat = Number(r?.lat), lon = Number(r?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  // Si OpenStreetMap no tiene ESE portal, no avisa: devuelve la calle entera
  // (su punto medio) o el barrio. Medido el 18-nov: «Rambla del Celler 50, Sant
  // Cugat» daba el centro de una rambla de más de un kilómetro. Solo vale un
  // portal con número o un sitio concreto (una tienda, un bar, un edificio).
  const impreciso = !r.address?.house_number && ['highway', 'place', 'boundary', 'landuse'].includes(r.category);
  return { lugar: r.display_name, lat, lon, impreciso };
}

/** El logo subido desde el panel. Se guarda en la base de datos (son unos
 *  pocos KB) y se sirve con caché larga: cada versión lleva su `?v=` en la
 *  dirección, así que al cambiarlo nadie se queda con el viejo. */
const logosEnMemoria = new Map<string, Buffer>();

async function campanaDe(tipo: string): Promise<Campana | null> {
  const { rows } = await db.query('SELECT datos FROM campanas WHERE tipo = $1', [tipo]);
  return rows[0]?.datos ?? null;
}

/** Los retos que ESTE corredor ve en la app: TODOS los encendidos, sean de la
 *  ciudad que sean, y los que está probando. Hasta el 12-nov-2026 solo veía los
 *  de la ciudad de su perfil; Iban: «todo el mundo puede ver los retos de todas
 *  las ciudades y se pueden apuntar a cualquier reto de cualquier ciudad» (el
 *  de Navidad es para quien CORRA en Sant Cugat, viva donde viva). Las ciudades
 *  del reto ya solo dicen dónde se plantan los logos; `deAqui` dice si alguna
 *  es la suya, para ponerle esos retos los primeros. La comparación va por
 *  corrr_ciudad, como toda comparación de ciudad (§9, Valencia partida).
 *  `conGanadores` añade a los terminados su lista de ganadores. Un reto
 *  terminado sale en «Finalizados» 7 días y luego desaparece de la app (Iban,
 *  18-nov-2026); en el panel sigue, y quien tenga la ficha abierta ya no puede
 *  apuntarse (no está en la lista → 404). */
async function retosPara(userId: string, conGanadores = false) {
  const { rows: yo } = await db.query('SELECT display_name, city FROM users WHERE id = $1', [userId]);
  const { rows } = await db.query(
    `SELECT c.datos, c.modo,
            -- Una campaña puede ir a varias ciudades: vale cualquiera de ellas.
            EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(c.datos->'zonas',
                      jsonb_build_array(jsonb_build_object('ciudad', c.datos->>'ciudad')))) z
                     WHERE corrr_ciudad(z->>'ciudad') = corrr_ciudad($2)) AS de_aqui,
            EXISTS (SELECT 1 FROM campana_apuntados a WHERE a.tipo = c.tipo AND a.user_id = $1) AS apuntado,
            (SELECT COUNT(*)::int FROM campana_apuntados a WHERE a.tipo = c.tipo) AS apuntados,
            -- Cuándo acaba: la fecha de fin de sus logos (el «Hasta» de la
            -- siembra), la más alta, igual que DE_ESTE_EVENTO. Sin logos
            -- sembrados no hay fecha y el reto no ha terminado.
            (SELECT MAX(o.hasta) FROM objetos o WHERE o.tipo = c.tipo) AS fin,
            COALESCE((SELECT MAX(o.hasta) FROM objetos o WHERE o.tipo = c.tipo) <= NOW(), FALSE) AS finalizado
       FROM campanas c WHERE c.modo <> 'no'
        -- A los 7 días de terminar deja de salir (Iban, 18-nov-2026). Sin logos
        -- sembrados no ha terminado, así que sigue saliendo.
        AND COALESCE((SELECT MAX(o.hasta) FROM objetos o WHERE o.tipo = c.tipo) > NOW() - INTERVAL '7 days', TRUE)
      ORDER BY c.creada_at DESC`,
    [userId, yo[0]?.city ?? null],
  );
  // Sus grupos, para los retos de prueba abiertos a un grupo.
  const { rows: misGrupos } = await db.query('SELECT grupo FROM grupos_corredores WHERE user_id = $1', [userId]);
  const grupos = misGrupos.map((g: any) => String(g.grupo));
  const retos: any[] = rows
    .filter((r: any) => ajusteLeToca(r.modo, yo[0]?.display_name ?? null, grupos))
    .map((r: any) => {
      const { limites: _limites, lugar: _lugar, zonas: _zonas, ...c } = r.datos;
      return {
        ...c, apuntado: r.apuntado, apuntados: r.apuntados,
        deAqui: r.de_aqui === true,
        finalizado: r.finalizado === true,
        hasta: r.fin ? new Date(r.fin).toISOString() : null,
        ganan: cuantosGanan(r.datos),
      };
    });
  // Los que siguen en marcha, delante, y los terminados al final de la lista;
  // dentro de cada grupo, primero los de su ciudad.
  retos.sort((a, b) => (Number(a.finalizado) - Number(b.finalizado)) || (Number(b.deAqui) - Number(a.deAqui)));
  if (conGanadores) {
    for (const r of retos) {
      if (!r.finalizado) continue;
      r.ganadores = (await clasificacionDe(r.tipo, r.ganan)).map((g: any) => ({
        userId: g.id, name: g.display_name, cuantos: g.cuantos, puntos: g.puntos, mine: g.id === userId,
      }));
    }
  }
  return retos;
}

/** UN RETO TERMINADO SE VE TERMINADO (Iban, 12-nov-2026).
 *
 *  «Cuando un reto ha finalizado, debe aparecer como finalizado y que salgan
 *  los que han ganado en una lista. Ahora veo que ha finalizado, pero parece
 *  que sigue activo, el de prueba.» El servidor no sabía que un reto se acaba:
 *  lo mandaba igual que uno en marcha, con su ME APUNTO y su «QUIÉN VA
 *  GANANDO», hasta que alguien lo apagaba en el panel.
 *
 *  Un reto termina cuando caducan sus logos (`fin`, arriba). Entonces:
 *   - ganan los `ganan` primeros de la clasificación (panel: «Cuántos ganan»),
 *   - nadie se apunta ni se borra ya: la clasificación final no se mueve,
 *   - y sigue saliendo en Retos, en «Finalizados», durante 7 días (o hasta que
 *     se apague o se elimine en el panel); luego deja de salir. Si se siembran más logos con otra fecha de fin,
 *     vuelve a estar en marcha y empieza de cero (DE_ESTE_EVENTO). */
async function retoTerminado(tipo: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT COALESCE(MAX(o.hasta) <= NOW(), FALSE) AS terminado
       FROM objetos o WHERE o.tipo = $1 AND EXISTS (SELECT 1 FROM campanas c WHERE c.tipo = o.tipo)`,
    [tipo],
  );
  return rows[0]?.terminado === true;
}

/** Las apps de hasta la 1.11.16 no saben qué es un reto terminado: pintan lo
 *  que se les mande con su botón y su tabla. Para ellas el «FINALIZADO» y los
 *  ganadores van DENTRO de los textos que sí pintan (las fechas y el «cómo
 *  va»), y así lo ve todo el mundo sin pasar por las tiendas. Las que ya saben
 *  piden `/app/retos?v=2` y reciben el reto tal cual, con `finalizado` y
 *  `ganadores` aparte. */
function retoParaAppDeAntes(r: any) {
  // Tampoco pintan la ciudad, y desde el 12-nov ven los retos de todas: al que
  // no es de ahí se le dice dónde es, delante de las fechas.
  const donde = [r.deAqui ? '' : String(r.ciudad ?? '').toUpperCase(), r.fechas].filter(Boolean).join(' · ');
  if (!r.finalizado) return donde === (r.fechas ?? '') ? r : { ...r, fechas: donde };
  const lista: string[] = (r.ganadores ?? []).map((g: any, i: number) =>
    `${i + 1}.º ${g.name} · ${g.cuantos} ${g.cuantos === 1 ? 'punto' : 'puntos'}`);
  return {
    ...r,
    fechas: ['FINALIZADO', donde].filter(Boolean).join(' · '),
    texto: lista.length > 0
      ? `Este reto ha terminado. Ya no se puede apuntar nadie.\n\n${lista.length === 1 ? 'GANADOR' : 'GANADORES'}\n${lista.join('\n')}`
      : 'Este reto ha terminado sin ganadores: nadie cogió ningún logo.',
  };
}

app.get('/campana/logo/:archivo', async (req: any, reply) => {
  const tipo = String(req.params.archivo).replace(/\.png$/, '');
  let png = logosEnMemoria.get(tipo);
  if (!png) {
    const { rows } = await db.query('SELECT png FROM campana_logos WHERE tipo = $1', [tipo]);
    if (!rows[0]) return reply.status(404).send({ error: 'No hay logo' });
    png = rows[0].png as Buffer;
    logosEnMemoria.set(tipo, png);
  }
  return reply
    .header('Content-Type', 'image/png')
    .header('Cache-Control', 'public, max-age=31536000, immutable')
    .send(png);
});

app.post('/admin/campana/logo', { preHandler: requireAdmin }, async (req: any, reply) => {
  const tipo = String(req.body?.tipo ?? '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const dataUri = String(req.body?.imagen ?? '');
  if (!tipo) return reply.status(400).send({ error: 'Pon primero el identificador' });
  const coma = dataUri.indexOf(',');
  if (coma < 0) return reply.status(400).send({ error: 'No llega ninguna imagen' });
  let png: Buffer;
  try {
    // Cuadrado de 256 px con el fondo transparente alrededor: en el mapa se
    // pinta a 44 px, y uno rectangular se deformaría o quedaría cortado.
    png = await sharp(Buffer.from(dataUri.slice(coma + 1), 'base64'), { failOn: 'none' })
      .ensureAlpha()
      .resize(256, 256, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
  } catch {
    return reply.status(400).send({ error: 'Esa imagen no se puede leer. Prueba con un PNG o un JPG' });
  }
  await db.query(
    `INSERT INTO campana_logos (tipo, png) VALUES ($1, $2)
     ON CONFLICT (tipo) DO UPDATE SET png = EXCLUDED.png, subido_at = NOW()`,
    [tipo, png],
  );
  logosEnMemoria.set(tipo, png);
  const version = createHash('sha1').update(png).digest('hex').slice(0, 10);
  const url = `https://${req.headers.host}/campana/logo/${tipo}.png?v=${version}`;
  return reply.send({ ok: true, url, kb: Math.round(png.length / 1024) });
});

app.get('/campana/foto/:archivo', async (req: any, reply) => {
  const tipo = String(req.params.archivo).replace(/\.jpg$/, '');
  const { rows } = await db.query('SELECT jpg FROM campana_fotos WHERE tipo = $1', [tipo]);
  if (!rows[0]) return reply.status(404).send({ error: 'No hay foto' });
  return reply
    .header('Content-Type', 'image/jpeg')
    .header('Cache-Control', 'public, max-age=31536000, immutable')
    .send(rows[0].jpg as Buffer);
});

/** La foto del premio de un reto: se guarda a 1200 px de ancho como mucho. */
app.post('/admin/campana/foto', { preHandler: requireAdmin }, async (req: any, reply) => {
  const tipo = String(req.body?.tipo ?? '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const dataUri = String(req.body?.imagen ?? '');
  if (!tipo) return reply.status(400).send({ error: 'Pon primero el identificador' });
  const coma = dataUri.indexOf(',');
  if (coma < 0) return reply.status(400).send({ error: 'No llega ninguna imagen' });
  let jpg: Buffer;
  try {
    jpg = await sharp(Buffer.from(dataUri.slice(coma + 1), 'base64'), { failOn: 'none' })
      .rotate()
      .resize({ width: 1200, withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 82 })
      .toBuffer();
  } catch {
    return reply.status(400).send({ error: 'Esa imagen no se puede leer. Prueba con un PNG o un JPG' });
  }
  await db.query(
    `INSERT INTO campana_fotos (tipo, jpg) VALUES ($1, $2)
     ON CONFLICT (tipo) DO UPDATE SET jpg = EXCLUDED.jpg, subido_at = NOW()`,
    [tipo, jpg],
  );
  const version = createHash('sha1').update(jpg).digest('hex').slice(0, 10);
  const url = `https://${req.headers.host}/campana/foto/${tipo}.jpg?v=${version}`;
  return reply.send({ ok: true, url, kb: Math.round(jpg.length / 1024) });
});

/** GIF de los avisos: se sube desde el panel y la app lo pinta como la imagen de siempre
 *  (el pop-up no lleva reproductor de vídeo, así que un GIF es lo que se puede animar sin
 *  versión nueva). Se guarda tal cual, sin recomprimir: sharp lo aplanaría a un fotograma. */
app.get('/aviso/gif/:archivo', async (req: any, reply) => {
  const id = parseInt(String(req.params.archivo).replace(/\.gif$/, ''), 10);
  if (!Number.isInteger(id)) return reply.status(404).send({ error: 'No hay gif' });
  const { rows } = await db.query('SELECT gif FROM aviso_gifs WHERE id = $1', [id]);
  if (!rows[0]) return reply.status(404).send({ error: 'No hay gif' });
  return reply
    .header('Content-Type', 'image/gif')
    .header('Cache-Control', 'public, max-age=31536000, immutable')
    .send(rows[0].gif as Buffer);
});

app.get('/retos/como-apuntarse.gif', async (_req: any, reply) => {
  const { rows } = await db.query('SELECT gif FROM retos_gif WHERE id = 1');
  if (!rows[0]) return reply.status(404).send({ error: 'No hay gif' });
  return reply
    .header('Content-Type', 'image/gif')
    .header('Cache-Control', 'public, max-age=31536000, immutable')
    .send(rows[0].gif as Buffer);
});

app.post('/admin/retos/gif', { preHandler: requireAdmin }, async (req: any, reply) => {
  const dataUri = String(req.body?.imagen ?? '');
  const coma = dataUri.indexOf(',');
  if (coma < 0) return reply.status(400).send({ error: 'No llega ningún archivo' });
  const gif = Buffer.from(dataUri.slice(coma + 1), 'base64');
  if (gif.length < 10 || gif.subarray(0, 4).toString('latin1') !== 'GIF8') {
    return reply.status(400).send({ error: 'Eso no es un GIF' });
  }
  if (gif.length > 5 * 1024 * 1024) {
    return reply.status(400).send({ error: 'Pesa más de 5 MB: en el móvil tardaría en salir' });
  }
  await db.query(
    `INSERT INTO retos_gif (id, gif) VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE SET gif = EXCLUDED.gif, subido_at = NOW()`, [gif]);
  return reply.send({ ok: true, kb: Math.round(gif.length / 1024) });
});

app.delete('/admin/retos/gif', { preHandler: requireAdmin }, async (_req: any, reply) => {
  await db.query('DELETE FROM retos_gif WHERE id = 1');
  return reply.send({ ok: true });
});

app.post('/admin/aviso/gif', { preHandler: requireAdmin }, async (req: any, reply) => {
  const dataUri = String(req.body?.imagen ?? '');
  const coma = dataUri.indexOf(',');
  if (coma < 0) return reply.status(400).send({ error: 'No llega ningún archivo' });
  const gif = Buffer.from(dataUri.slice(coma + 1), 'base64');
  if (gif.length < 10 || gif.subarray(0, 4).toString('latin1') !== 'GIF8') {
    return reply.status(400).send({ error: 'Eso no es un GIF' });
  }
  if (gif.length > 5 * 1024 * 1024) {
    return reply.status(400).send({ error: 'Pesa más de 5 MB: en el móvil tardaría en salir. Hazlo más corto o más pequeño' });
  }
  const { rows } = await db.query('INSERT INTO aviso_gifs (gif) VALUES ($1) RETURNING id', [gif]);
  const url = `https://${req.headers.host}/aviso/gif/${rows[0].id}.gif`;
  return reply.send({ ok: true, url, kb: Math.round(gif.length / 1024) });
});

/** Lo que anuncia Retos cuando no hay campaña (app 1.11.13 en adelante). Va
 *  AQUÍ y no en la app: el cartel de Halloween iba escrito dentro de la app y,
 *  pasado el 1 de noviembre, solo podía decir cosas viejas hasta sacar versión.
 *  Para cambiarlo basta con esto y un push. `null` = el «Próximamente» de
 *  siempre, sin anuncio. */
const PROXIMAMENTE: { titulo: string; destacado: string; texto: string } | null = {
  titulo: 'GRAN RETO\nDE NAVIDAD',
  destacado: '¡CON PREMIO!',
  texto: 'Muy pronto, aquí. Ve calentando.',
};

/** Las apps con la campaña única, sin botón de apuntarse. Como hay que apuntarse
 *  para ver los logos, para ellas no hay campaña; sí el anuncio. */
app.get('/app/evento', { preHandler: requireAuth }, async (_req: any, reply) => {
  return reply.send({ evento: null, proximamente: PROXIMAMENTE });
});

app.get('/app/retos', { preHandler: requireAuth }, async (req: any, reply) => {
  const retos = await retosPara(req.userId, true);
  const sabeDeTerminados = Number(req.query?.v) >= 2;
  // El GIF de «cómo apuntarse», si se ha subido (la versión va en la URL para que no se quede el viejo).
  const { rows: gif } = await db.query('SELECT EXTRACT(EPOCH FROM subido_at)::bigint AS v FROM retos_gif WHERE id = 1');
  return reply.send({
    retos: sabeDeTerminados ? retos : retos.map(retoParaAppDeAntes),
    proximamente: PROXIMAMENTE,
    comoApuntarse: gif[0] ? `https://${req.headers.host}/retos/como-apuntarse.gif?v=${gif[0].v}` : null,
  });
});

app.post('/app/retos/:tipo/apuntarme', { preHandler: requireAuth }, async (req: any, reply) => {
  const tipo = String(req.params.tipo);
  // Solo a lo que le sale en la lista: una dirección a mano no apunta a nadie a
  // un reto apagado o de otra ciudad.
  const reto = (await retosPara(req.userId)).find((r: any) => r.tipo === tipo);
  if (!reto) return reply.status(404).send({ error: 'Ese reto no está disponible' });
  if (reto.finalizado) return reply.status(409).send({ error: 'Ese reto ya ha terminado' });
  await db.query(
    'INSERT INTO campana_apuntados (tipo, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [tipo, req.userId],
  );
  return reply.send({ ok: true });
});

/** Lo cogido se queda en `objetos`: quien vuelve a apuntarse lo recupera.
 *  De un reto terminado ya no se borra nadie: en la clasificación solo salen
 *  los apuntados, y un ganador que se borrara desaparecería de la lista. */
app.delete('/app/retos/:tipo/apuntarme', { preHandler: requireAuth }, async (req: any, reply) => {
  const tipo = String(req.params.tipo);
  if (await retoTerminado(tipo)) return reply.status(409).send({ error: 'Ese reto ya ha terminado' });
  await db.query('DELETE FROM campana_apuntados WHERE tipo = $1 AND user_id = $2', [tipo, req.userId]);
  return reply.send({ ok: true });
});

// ── Grupos de corredores (pestaña Gente del panel, Iban 19-nov-2026) ─────────
// Se marcan corredores en la lista y se meten en un grupo. Un reto de prueba se
// abre a un grupo escribiendo su nombre en «Quién la prueba», y como
// ajusteLeToca mira quién está en el grupo cada vez, meter a alguien basta para
// que vea el reto, aunque ya esté empezado.

/** Sin comas ni punto y coma: el modo de una prueba es una lista separada por comas. */
function nombreDeGrupo(v: any): string {
  return String(v ?? '').replace(/[,;:\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}
const ES_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

app.get('/admin/grupos', { preHandler: requireAdmin }, async (_req, reply) => {
  const { rows } = await db.query(
    `SELECT g.grupo, u.id, u.display_name FROM grupos_corredores g JOIN users u ON u.id = g.user_id
      ORDER BY LOWER(g.grupo), LOWER(u.display_name)`);
  const grupos: { grupo: string; miembros: { id: string; nombre: string }[] }[] = [];
  for (const r of rows as any[]) {
    let g = grupos.find(x => x.grupo === r.grupo);
    if (!g) grupos.push(g = { grupo: r.grupo, miembros: [] });
    g.miembros.push({ id: r.id, nombre: r.display_name });
  }
  return reply.send({ grupos });
});

app.post('/admin/grupos/meter', { preHandler: requireAdmin }, async (req: any, reply) => {
  let grupo = nombreDeGrupo(req.body?.grupo);
  if (!grupo) return reply.status(400).send({ error: 'Pon el nombre del grupo' });
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : [])
    .map((s: any) => String(s)).filter((s: string) => ES_UUID.test(s)).slice(0, 1000);
  if (ids.length === 0) return reply.status(400).send({ error: 'Marca antes a alguien en la lista' });
  // «probadores» y «Probadores» son el mismo grupo: se queda como se escribió la primera vez.
  const { rows: ya } = await db.query(
    'SELECT grupo FROM grupos_corredores WHERE LOWER(grupo) = LOWER($1) LIMIT 1', [grupo]);
  if (ya[0]) grupo = ya[0].grupo;
  const { rows } = await db.query(
    `INSERT INTO grupos_corredores (grupo, user_id)
     SELECT $1, u.id FROM users u WHERE u.id = ANY($2::uuid[])
     ON CONFLICT DO NOTHING RETURNING user_id`, [grupo, ids]);
  return reply.send({ ok: true, grupo, metidos: rows.length });
});

app.post('/admin/grupos/sacar', { preHandler: requireAdmin }, async (req: any, reply) => {
  const grupo = String(req.body?.grupo ?? '');
  const id = String(req.body?.id ?? '');
  if (!grupo || !ES_UUID.test(id)) return reply.status(400).send({ error: 'Falta el grupo o quién' });
  const { rows } = await db.query(
    'DELETE FROM grupos_corredores WHERE grupo = $1 AND user_id = $2 RETURNING user_id', [grupo, id]);
  return reply.send({ ok: true, sacados: rows.length });
});

app.get('/admin/campanas', { preHandler: requireAdmin }, async (_req, reply) => {
  const { rows } = await db.query(
    `SELECT c.datos, c.modo,
            (SELECT COUNT(*)::int FROM campana_apuntados a WHERE a.tipo = c.tipo) AS apuntados,
            (SELECT COUNT(*)::int FROM objetos o WHERE o.tipo = c.tipo AND o.tomado_por IS NULL
               AND (o.hasta IS NULL OR o.hasta > NOW())) AS libres,
            (SELECT COUNT(*)::int FROM objetos o WHERE o.tipo = c.tipo AND o.tomado_por IS NOT NULL) AS cogidos,
            -- El «Hasta» de los logos que ya están puestos. El panel lo propone
            -- al sembrar más: el ranking del reto solo cuenta los de la fecha de
            -- fin más alta (DE_ESTE_EVENTO), y una tanda con otra fecha dejaba
            -- fuera todo lo cogido antes.
            (SELECT MAX(o.hasta) FROM objetos o WHERE o.tipo = c.tipo AND o.tomado_por IS NULL
               AND o.hasta > NOW()) AS hasta,
            -- Cuándo acaba el reto y si ya ha acabado, como en retosPara.
            (SELECT MAX(o.hasta) FROM objetos o WHERE o.tipo = c.tipo) AS fin,
            COALESCE((SELECT MAX(o.hasta) FROM objetos o WHERE o.tipo = c.tipo) <= NOW(), FALSE) AS finalizado
       FROM campanas c ORDER BY c.creada_at DESC`,
  );
  const retos = [];
  for (const r of rows as any[]) {
    retos.push({
      campana: r.datos,
      modo: r.modo === 'si' ? 'todos' : (r.modo.startsWith('prueba:') ? 'prueba' : 'apagado'),
      corredor: quienesPrueban(r.modo),
      apuntados: r.apuntados, libres: r.libres, cogidos: r.cogidos, hasta: r.hasta,
      fin: r.fin, finalizado: r.finalizado === true, ganan: cuantosGanan(r.datos),
      // Los mismos que ve la gente en la app, para copiarlos a redes o al cliente.
      ganadores: r.finalizado === true
        ? (await clasificacionDe(r.datos.tipo, cuantosGanan(r.datos))).map((g: any) => ({ name: g.display_name, cuantos: g.cuantos }))
        : [],
    });
  }
  return reply.send({ retos });
});

/** Borra el reto, sus apuntados y los logos sin coger. Los cogidos se quedan,
 *  como en cualquier evento: son puntos que ya se han contado. */
app.delete('/admin/campana', { preHandler: requireAdmin }, async (req: any, reply) => {
  const tipo = String(req.query?.tipo ?? '');
  await db.query('DELETE FROM objetos WHERE tipo = $1 AND tomado_por IS NULL', [tipo]);
  await db.query('DELETE FROM campana_logos WHERE tipo = $1', [tipo]);
  await db.query('DELETE FROM campana_fotos WHERE tipo = $1', [tipo]);
  logosEnMemoria.delete(tipo);
  const { rowCount } = await db.query('DELETE FROM campanas WHERE tipo = $1', [tipo]);
  return reply.send({ ok: true, borrados: rowCount ?? 0 });
});

app.post('/admin/campana', { preHandler: requireAdmin }, async (req: any, reply) => {
  const b = req.body ?? {};
  const txt = (v: any, max: number) => String(v ?? '').trim().slice(0, max);
  const c: Campana = {
    // Solo letras, números y guiones: va a la base de datos y a las URL.
    tipo: txt(b.tipo, 40).toLowerCase().replace(/[^a-z0-9-]/g, '-'),
    nombre: txt(b.nombre, 80), imagen: txt(b.imagen, 500), cartel: txt(b.cartel, 60),
    fechas: txt(b.fechas, 60), titulo: txt(b.titulo, 80), texto: txt(b.texto, 600),
    premio: txt(b.premio, 300), ciudad: '', lugar: '', limites: null,
    ganan: cuantosGanan(b),
  };
  const foto = txt(b.foto, 500);
  if (foto) {
    if (!/^https:\/\//.test(foto)) return reply.status(400).send({ error: 'La foto tiene que ser una dirección https' });
    c.foto = foto;
  }
  const normas = String(b.normas ?? '').split('\n').map(l => l.trim()).filter(Boolean).join('\n').slice(0, 1500);
  if (normas) c.normas = normas;
  if (!c.tipo || !c.nombre) return reply.status(400).send({ error: 'Faltan el identificador y el nombre' });

  // Una o varias ciudades, separadas por comas. Las que ya estaban guardadas no
  // se le vuelven a preguntar a OpenStreetMap: el panel guarda también antes de
  // cada siembra, y Nominatim pide no pasar de una petición por segundo.
  const pedidas = [...new Map(String(b.ciudad ?? '').split(/[,;\n]/)
    .map(s => s.trim().slice(0, 80)).filter(Boolean)
    .map(s => [s.toLowerCase(), s] as const)).values()];
  if (pedidas.length === 0) return reply.status(400).send({ error: 'Falta la ciudad de la tienda' });
  // 16 y no 10 (Iban, 18-nov-2026): el reto de Navidad para toda España lleva
  // las ciudades donde ya corre alguien más las grandes. Cada ciudad nueva es
  // una pregunta a Nominatim con 1,1 s de espera: 16 nuevas, unos 20 s al guardar.
  if (pedidas.length > MAX_CIUDADES_CAMPANA) {
    return reply.status(400).send({ error: `Como mucho ${MAX_CIUDADES_CAMPANA} ciudades por campaña` });
  }
  const antes = await campanaDe(c.tipo).catch(() => null);
  // Esta ficha se construye de cero en cada guardado: los dobles tienen su
  // propia pestaña y hay que llevárselos puestos, o cada «Guardar» los borraría.
  if (antes?.dobles) c.dobles = antes.dobles;
  const sabidas = antes?.zonas?.length ? antes.zonas
    : (antes?.limites ? [{ ciudad: antes.ciudad, lugar: antes.lugar, limites: antes.limites }] : []);
  const zonas: NonNullable<Campana['zonas']> = [];
  let preguntadas = 0;
  for (const nombre of pedidas) {
    const ya = sabidas.find(z => z.ciudad.toLowerCase() === nombre.toLowerCase());
    if (ya) { zonas.push({ ...ya, ciudad: nombre }); continue; }
    if (preguntadas++ > 0) await new Promise(r => setTimeout(r, 1100));
    const sitio = await limitesDeCiudad(nombre).catch(() => null);
    if (!sitio?.limites) {
      return reply.status(400).send({ error: `No encuentro "${nombre}" en el mapa. Escríbela como sale en Google Maps` });
    }
    zonas.push({ ciudad: nombre, lugar: sitio.lugar, limites: sitio.limites, ...(sitio.poligono ? { poligono: sitio.poligono } : {}) });
  }
  c.zonas = zonas;
  c.ciudad = zonas.map(z => z.ciudad).join(', ');
  c.lugar = zonas[0].lugar;
  c.limites = zonas[0].limites;

  // Logos fijos: una dirección (o un punto de Google Maps) por línea. Las ya
  // guardadas no se vuelven a buscar, como las ciudades.
  const fijosPedidos = [...new Map(String(b.fijos ?? '').split('\n')
    .map(s => s.trim().slice(0, 160)).filter(Boolean)
    .map(s => [s.toLowerCase(), s] as const)).values()];
  if (fijosPedidos.length > MAX_LOGOS_FIJOS) {
    return reply.status(400).send({ error: `Como mucho ${MAX_LOGOS_FIJOS} logos fijos por campaña` });
  }
  const cajas = cajasDeCampana(c).map(z => z.caja);
  const fijos: NonNullable<Campana['fijos']> = [];
  for (const direccion of fijosPedidos) {
    const ya = antes?.fijos?.find(f => f.direccion.toLowerCase() === direccion.toLowerCase());
    if (ya) { fijos.push({ ...ya, direccion }); continue; }
    if (preguntadas++ > 0) await new Promise(r => setTimeout(r, 1100));
    const sitio = await sitioDeDireccion(direccion).catch(() => null);
    if (!sitio) {
      return reply.status(400).send({ error: `No encuentro "${direccion}" en el mapa. Pon calle, número y ciudad, o el punto de Google Maps (clic derecho en la acera → copiar las coordenadas)` });
    }
    if (sitio.impreciso) {
      return reply.status(400).send({ error: `De "${direccion}" el mapa solo conoce la calle o la zona, no el portal: el logo podría caer lejos de la tienda. Pon el punto de Google Maps (clic derecho en la acera → copiar las coordenadas)` });
    }
    const { x, y } = coordToCell(sitio.lat, sitio.lon);
    // Si OpenStreetMap ha entendido otra calle de otra ciudad, se nota aquí.
    if (!cajas.some(k => x >= k.x0 && x <= k.x1 && y >= k.y0 && y <= k.y1)) {
      return reply.status(400).send({ error: `"${direccion}" sale en ${sitio.lugar}, fuera de las ciudades del reto. Añade la ciudad o pon el punto de Google Maps` });
    }
    fijos.push({ direccion, lugar: sitio.lugar, lat: sitio.lat, lon: sitio.lon, x, y });
  }
  if (fijos.length > 0) c.fijos = fijos;
  // Los tipos de Halloween tienen reglas propias (fantasmas, mensajes): una
  // campaña que se llamara así las heredaría sin querer.
  if (['calabaza', 'fantasma', 'zombi'].includes(c.tipo)) {
    return reply.status(400).send({ error: 'Ese identificador es de Halloween, pon otro' });
  }
  if (c.imagen && !/^https:\/\//.test(c.imagen)) {
    return reply.status(400).send({ error: 'La imagen tiene que ser una dirección https' });
  }

  let modo = 'no';
  if (b.modo === 'todos') modo = 'si';
  else if (b.modo === 'prueba') {
    // La prueban los corredores que se pongan, por su nombre en la app o su
    // correo (Iban, 6-nov: que el cliente pueda probarla antes de lanzarla).
    // Sin nadie escrito, el administrador. Y en cualquier ciudad: retosPara no
    // le mira la ciudad a quien prueba.
    const pedidos = [...new Set(String(b.corredores ?? '').split(/[,;\n]/)
      .map(s => s.trim()).filter(Boolean))];
    if (pedidos.length === 0) pedidos.push(ADMIN_CORREDOR);
    if (pedidos.length > 20) return reply.status(400).send({ error: 'Como mucho veinte corredores en la prueba' });
    const nombres: string[] = [];
    const faltan: string[] = [];
    for (const quien of pedidos) {
      // Un grupo de la pestaña Gente (19-nov-2026): «Probadores», «grupo
      // Probadores» o «grupo:Probadores». Se guarda el grupo, no sus nombres:
      // quien se meta después en el grupo entra sin tocar el reto.
      const prefijo = /^grupo[:\s]\s*/i.exec(quien);
      const comoGrupo = prefijo ? quien.slice(prefijo[0].length).trim() : quien;
      const { rows: grupo } = await db.query(
        `SELECT grupo FROM grupos_corredores WHERE LOWER(grupo) IN (LOWER($1), LOWER($2))
          ORDER BY LOWER(grupo) = LOWER($1) DESC LIMIT 1`, [quien, comoGrupo]);
      if (grupo[0]) {
        const ficha = 'grupo:' + grupo[0].grupo;
        if (!nombres.includes(ficha)) nombres.push(ficha);
        continue;
      }
      if (prefijo) { faltan.push(quien); continue; }
      const { rows } = await db.query(
        `SELECT display_name FROM users
          WHERE LOWER(display_name) = LOWER($1) OR LOWER(email) = LOWER($1) LIMIT 1`, [quien],
      );
      if (!rows[0]) faltan.push(quien);
      else if (!nombres.includes(rows[0].display_name)) nombres.push(rows[0].display_name);
    }
    if (faltan.length > 0) {
      return reply.status(400).send({ error: `No encuentro en la app a: ${faltan.join(', ')}. Pon su nombre de corredor, su correo o el nombre de un grupo (pestaña Gente)` });
    }
    modo = `prueba:${nombres.join(',')}`;
  }

  await db.query(
    `INSERT INTO campanas (tipo, datos, modo) VALUES ($1, $2, $3)
     ON CONFLICT (tipo) DO UPDATE SET datos = EXCLUDED.datos, modo = EXCLUDED.modo`,
    [c.tipo, JSON.stringify(c), modo],
  );
  // El logo fijo que se ha quitado de la lista, fuera del mapa (si está libre).
  for (const f of antes?.fijos ?? []) {
    if (!esLogoFijo(c, f.x, f.y)) {
      await db.query('DELETE FROM objetos WHERE tipo = $1 AND cell_x = $2 AND cell_y = $3 AND tomado_por IS NULL',
        [c.tipo, f.x, f.y]);
    }
  }
  // Y si el reto ya tiene logos en marcha, los fijos nuevos salen ya, con la
  // fecha de fin y los puntos de esa tanda. Si no, saldrán al sembrar.
  if (c.fijos?.length) {
    const { rows: tanda } = await db.query(
      `SELECT hasta, puntos FROM objetos WHERE tipo = $1 AND hasta > NOW() ORDER BY hasta DESC, id DESC LIMIT 1`, [c.tipo]);
    if (tanda[0]) await plantarFijos(db, c.tipo, c.fijos, new Date(), new Date(tanda[0].hasta), tanda[0].puntos, false);
  }
  return reply.send({
    ok: true, campana: c,
    modo: modo === 'si' ? 'todos' : (modo === 'no' ? 'apagado' : 'prueba'),
    corredor: quienesPrueban(modo),
  });
});

/** Los logos dobles de un reto (pestaña Dobles del panel): qué porcentaje de
 *  cada siembra vale el doble, con qué dibujo y qué cartel. Va aparte del
 *  guardado de la campaña para no tocar lo que ya está en marcha. Solo cambia
 *  lo que se siembre DESPUÉS; el dibujo y el cartel, en cambio, se aplican ya
 *  a los dobles que haya en el mapa. */
app.post('/admin/campana/dobles', { preHandler: requireAdmin }, async (req: any, reply) => {
  const tipo = String(req.body?.tipo ?? '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const c = await campanaDe(tipo);
  if (!c) return reply.status(404).send({ error: 'No hay ninguna campaña con ese identificador' });
  const porcentaje = Math.min(100, Math.max(0, Math.round(Number(req.body?.porcentaje))));
  if (!Number.isFinite(porcentaje)) return reply.status(400).send({ error: 'El porcentaje tiene que ser un número de 0 a 100' });
  const imagen = String(req.body?.imagen ?? '').trim().slice(0, 500);
  if (imagen && !/^https:\/\//.test(imagen)) return reply.status(400).send({ error: 'La imagen tiene que ser una dirección https' });
  const cartel = String(req.body?.cartel ?? '').trim().slice(0, 60) || CARTEL_DOBLE;
  c.dobles = { porcentaje, imagen, cartel };
  await db.query('UPDATE campanas SET datos = $2 WHERE tipo = $1', [tipo, JSON.stringify(c)]);
  const { rows } = await db.query(
    `SELECT COUNT(*) FILTER (WHERE tomado_por IS NULL AND (hasta IS NULL OR hasta > NOW()))::int AS libres,
            COUNT(*) FILTER (WHERE tomado_por IS NOT NULL)::int AS cogidos
       FROM objetos WHERE tipo = $1 AND doble`, [tipo]);
  return reply.send({ ok: true, dobles: c.dobles, enElMapa: rows[0]?.libres ?? 0, cogidos: rows[0]?.cogidos ?? 0 });
});

/** Lo cogido en ESTE evento y no en todos los que ha habido nunca.
 *
 *  El contador sale de contar filas de `objetos`, y esas filas no se borran
 *  jamás: las de las pruebas de octubre se quedan ahí para siempre. Sin este
 *  filtro, el ranking de Halloween arrancaba con las siete calabazas que se
 *  comió Ibanto probando y la que pilló fausrunner el 2 de octubre, y con los
 *  mensajes ya desbloqueados antes de empezar.
 *
 *  Un evento se reconoce por su FECHA DE FIN: todo lo que se siembra de una vez
 *  lleva la misma, y la que nace al comerse una la hereda (`objetoHasta`). Así
 *  que "este evento" es la fecha de fin más alta que haya, y en cuanto se
 *  siembre el 22 de octubre con fin el 1 de noviembre, todo lo anterior deja de
 *  contar solo. No hay nada que reiniciar a mano ni el año que viene tampoco.
 *
 *  `IS NOT DISTINCT FROM` en vez de `=` porque un objeto sin fecha de fin tiene
 *  `hasta` a NULL, y con `=` NULL no se iguala ni a sí mismo. */
const DE_ESTE_EVENTO = (alias: string) =>
  `${alias}hasta IS NOT DISTINCT FROM (SELECT MAX(hasta) FROM objetos WHERE tipo = $1)`;

/** La clasificación de un evento o de un reto: quién ha cogido más. Es la tabla
 *  de la ficha del reto mientras dura y, cuando termina, de aquí salen los
 *  ganadores (los primeros). A igualdad de cogidos y de puntos va delante quien
 *  llegó antes a esa cifra, que es lo que dicen las bases del reto de Navidad. */
async function clasificacionDe(tipo: string, cuantos: number) {
  // En un reto gana quien más PUNTOS tiene: un logo doble cuenta 2 (Iban,
  // 5-dic-2026; las bases dicen «gana quien tenga más puntos de logos»). Hasta
  // entonces se ordenaba por logos y el doble no servía para ganar. Y la cifra
  // que se enseña (`cuantos`) pasa a ser esos puntos; los logos van en `logos`.
  // Halloween sigue como estaba: por calabazas.
  const porPuntos = !['calabaza', 'fantasma', 'zombi'].includes(tipo);
  const { rows } = await db.query(
    `SELECT u.id, u.display_name, COUNT(*)::int AS cuantos, SUM(o.puntos)::int AS puntos
       FROM objetos o JOIN users u ON u.id = o.tomado_por
      WHERE o.tipo = $1 AND o.tomado_por IS NOT NULL AND ${DE_ESTE_EVENTO('o.')}
        -- En un reto solo compiten los apuntados; quien se borra sale de la tabla.
        AND (o.tipo IN ('calabaza', 'fantasma', 'zombi') OR EXISTS (
          SELECT 1 FROM campana_apuntados a WHERE a.tipo = o.tipo AND a.user_id = o.tomado_por))
      GROUP BY u.id, u.display_name
      ORDER BY ${porPuntos ? 'puntos DESC' : 'cuantos DESC, puntos DESC'}, MAX(o.tomado_at) ASC
      LIMIT $2`,
    [tipo, cuantos],
  );
  return (rows as { id: string; display_name: string; cuantos: number; puntos: number }[])
    .map(r => (porPuntos ? { ...r, logos: r.cuantos, cuantos: r.puntos } : { ...r, logos: r.cuantos }));
}

app.get('/objetos/ranking', { preHandler: requireAuth }, async (req: any, reply) => {
  const tipo = String(req.query?.tipo ?? 'calabaza');
  // En las apps de hasta la 1.11.16 esta tabla se titula «QUIÉN VA GANANDO»,
  // y en un reto terminado eso es justo lo que hacía que pareciera en marcha:
  // a ellas no se les manda (los ganadores ya les llegan en el texto del reto,
  // retoParaAppDeAntes). Las que saben pintarla como clasificación final la
  // piden con `v=2`.
  const sinTabla = !(Number(req.query?.v) >= 2) && await retoTerminado(tipo);
  const rows = sinTabla ? [] : await clasificacionDe(tipo, 20);
  // Las mías van aparte del ranking: el ranking son los 20 primeros, y quien
  // va el 25.º también necesita saber cuántas lleva — con ellas se desbloquean
  // los mensajes de Halloween.
  const { rows: mias } = await db.query(
    `SELECT COUNT(*)::int AS n FROM objetos
      WHERE tipo = $1 AND tomado_por = $2 AND ${DE_ESTE_EVENTO('')}`,
    [tipo, req.userId],
  );
  return reply.send({
    tipo,
    mias: mias[0]?.n ?? 0,
    ranking: rows.map((r: any) => ({
      userId: r.id, name: r.display_name, cuantos: r.cuantos, puntos: r.puntos,
      mine: r.id === req.userId,
    })),
  });
});

/** Estado del evento, para el panel. */
app.get('/admin/objetos', { preHandler: requireAdmin }, async (req: any, reply) => {
  const tipo = String(req.query?.tipo ?? 'calabaza');
  const { rows } = await db.query(
    `SELECT
       COUNT(*) FILTER (WHERE tomado_por IS NULL AND (hasta IS NULL OR hasta > NOW())
                          AND ${DE_ESTE_EVENTO('')})::int AS libres,
       COUNT(*) FILTER (WHERE tomado_por IS NOT NULL
                          AND ${DE_ESTE_EVENTO('')})::int AS comidas,
       COUNT(DISTINCT tomado_por) FILTER (WHERE ${DE_ESTE_EVENTO('')})::int AS corredores,
       COUNT(*) FILTER (WHERE tomado_por IS NOT NULL)::int AS comidas_siempre,
       MIN(desde) FILTER (WHERE ${DE_ESTE_EVENTO('')}) AS desde,
       MAX(hasta) AS hasta
     FROM objetos WHERE tipo = $1`,
    [tipo],
  );
  const { rows: top } = await db.query(
    `SELECT u.display_name, COUNT(*)::int AS cuantos
       FROM objetos o JOIN users u ON u.id = o.tomado_por
      WHERE o.tipo = $1 AND ${DE_ESTE_EVENTO('o.')}
      GROUP BY u.display_name ORDER BY cuantos DESC LIMIT 5`,
    [tipo],
  );
  return reply.send({ tipo, ...rows[0], top });
});

/** EL MARCADOR DEL EVENTO, de un vistazo.
 *
 *  Lo pidió Iban la noche de sembrar: quería ver cómo va la cosa sin tener que
 *  sumar a mano lo de dos apartados. Va todo del EVENTO ACTUAL (§9-bis), así
 *  que las calabazas de las pruebas de octubre no ensucian ningún número.
 *
 *  Lo interesante no es cuántas quedan, es **cuánto se está moviendo**: las que
 *  faltan por coger dicen si hay que sembrar más, el desglose de los fantasmas
 *  dice si la gente se está atreviendo, y las de las últimas 24 h dicen si el
 *  evento sigue vivo o se ha apagado. */
app.get('/admin/evento', { preHandler: requireAdmin }, async (_req, reply) => {
  const porTipo = async (tipo: string) => {
    const { rows } = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE tomado_por IS NULL)::int AS libres,
         COUNT(*) FILTER (WHERE tomado_por IS NOT NULL)::int AS cogidas,
         COUNT(*) FILTER (WHERE tomado_at >= NOW() - INTERVAL '24 hours')::int AS cogidas_hoy,
         COUNT(DISTINCT tomado_por)::int AS corredores,
         COALESCE(SUM(puntos) FILTER (WHERE tomado_por IS NOT NULL), 0)::int AS puntos,
         MIN(desde) AS empieza, MAX(hasta) AS acaba
       FROM objetos o
        WHERE tipo = $1 AND ${DE_ESTE_EVENTO('o.')}`, [tipo]);
    return rows[0];
  };
  const calabazas = await porTipo('calabaza');
  const fantasmas = await porTipo('fantasma');

  // Los fantasmas, por lo que llevaban dentro. Es lo que cuenta si la apuesta
  // está saliendo cara o barata.
  const { rows: premios } = await db.query(
    `SELECT puntos, COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE tomado_por IS NOT NULL)::int AS pisados
       FROM objetos o WHERE tipo = 'fantasma' AND ${DE_ESTE_EVENTO('o.')}
      GROUP BY puntos ORDER BY puntos DESC`, ['fantasma']);

  const { rows: ranking } = await db.query(
    `SELECT u.display_name, u.city,
            COUNT(*) FILTER (WHERE o.tipo = 'calabaza')::int AS calabazas,
            COUNT(*) FILTER (WHERE o.tipo = 'fantasma')::int AS fantasmas,
            SUM(o.puntos)::int AS puntos,
            MAX(o.tomado_at) AS ultima
       FROM objetos o JOIN users u ON u.id = o.tomado_por
      WHERE o.hasta IS NOT DISTINCT FROM (SELECT MAX(hasta) FROM objetos WHERE tipo = 'calabaza')
      GROUP BY u.display_name, u.city
      ORDER BY calabazas DESC, puntos DESC LIMIT 20`);

  // Dónde están las que nadie ha cogido todavía, por ciudad de quien vive
  // cerca. Sirve para ver si alguna zona se ha quedado sin nada.
  const { rows: ciudades } = await db.query(
    `SELECT u.city, COUNT(*)::int AS cuantas
       FROM objetos o
       JOIN LATERAL (
         SELECT c.owner_id FROM cells c
          WHERE c.cell_x BETWEEN o.cell_x - 300 AND o.cell_x + 300
            AND c.cell_y BETWEEN o.cell_y - 300 AND o.cell_y + 300
          LIMIT 1) cc ON TRUE
       JOIN users u ON u.id = cc.owner_id
      WHERE o.tipo = 'calabaza' AND o.tomado_por IS NULL
        AND o.hasta IS NOT DISTINCT FROM (SELECT MAX(hasta) FROM objetos WHERE tipo = 'calabaza')
        AND u.city IS NOT NULL AND u.city <> ''
      GROUP BY u.city ORDER BY cuantas DESC LIMIT 12`).catch(() => ({ rows: [] }));

  return reply.send({ calabazas, fantasmas, premios, ranking, ciudades });
});

/** Sembrar el evento: "pon 100 calabazas del 29 al 31". Se puede repetir para
 *  añadir más; nunca borra las que ya están. */
/** Cuántas calles hay cargadas. El panel lo enseña para que se vea si la
 *  descarga de OpenStreetMap se hizo o no antes de sembrar. */
app.get('/admin/calles', { preHandler: requireAdmin }, async (_req, reply) => {
  const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM calles');
  return reply.send({ celdas: rows[0]?.n ?? 0 });
});

/** Los FANTASMAS: truco o trato.
 *
 *  Sustituyen a los zombis, que solo restaban: un zombi lo esquivas y ya está.
 *  El fantasma te hace decidir, porque no sabes cuál te toca — y los tres se
 *  ven iguales en el mapa. Van pegados a las calabazas (ver `sembrarFantasmas`),
 *  que es lo que convierte cada calabaza en una apuesta.
 *
 *  Los tres premios pesan lo mismo: un tercio cada uno. */
const PREMIOS_FANTASMA = [0, -1000, 500];
/** Fantasmas por calabaza: lo decide `sembrarFantasmas`, entre 2 y 3. */

app.post('/admin/objetos', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { tipo, cuantos, puntos, desde, hasta, cerca, fuente, todos } = req.body ?? {};
  const n = Math.min(Math.max(1, Number(cuantos) || 0), 500);
  if (!n) return reply.status(400).send({ error: 'Falta cuántas' });
  const d = desde ? new Date(desde) : new Date();
  const h = hasta ? new Date(hasta) : new Date(Date.now() + 3 * 24 * 3600 * 1000);
  if (isNaN(d.getTime()) || isNaN(h.getTime()) || h <= d) {
    return reply.status(400).send({ error: 'Las fechas no cuadran' });
  }
  /** La caja donde corre una persona: su zona más grande (si ha corrido en dos
   *  ciudades, la de casa) con medio kilómetro de margen. */
  async function cajaDeCorredor(id: string) {
    const { rows: suyas } = await db.query(
      'SELECT cell_x AS x, cell_y AS y FROM cells WHERE owner_id = $1', [id],
    );
    if (suyas.length === 0) return null;
    return cajaDe(gruposDeCeldas(suyas)[0], 50);
  }

  const deDonde = fuente === 'pisadas' ? 'pisadas' : 'calles';
  const elTipo = String(tipo || 'calabaza');
  const losPuntos = Number(puntos) || 200;
  let doblesPuestos = 0;

  /** Siembra en una caja, y detrás los zombis que le tocan.
   *
   *  Los zombis son el 15% de las calabazas y restan 500. No se siembran por
   *  separado a propósito: así no puede pasar que haya un evento con zombis y
   *  sin calabazas, ni al revés, ni que el 15% se desajuste a base de siembras
   *  sueltas. Si lo que se siembra ya resta puntos, no se le añaden zombis:
   *  no tendría sentido. */
  // Los dobles solo van en los retos de marca (`enCampana`): lo de Halloween
  // y las siembras sueltas no se tocan.
  let pctDobles = 0;
  async function sembrarAqui(caja: any, dentro?: (x: number, y: number) => boolean) {
    const celdas = await sembrar(db, {
      cuantos: n, tipo: elTipo, puntos: losPuntos, desde: d, hasta: h, caja, fuente: deDonde,
      dobles: pctDobles, dentro,
    });
    doblesPuestos += celdas.filter(c => c.doble).length;
    // Los fantasmas van SIEMPRE con las calabazas, nunca sueltos: se siembran
    // en las calles de alrededor de cada una, dos o tres. No se pueden sembrar
    // aparte a propósito — un fantasma en mitad de la ciudad no significa nada.
    let fantasmas = 0;
    if (elTipo === 'calabaza' && losPuntos > 0 && celdas.length > 0) {
      fantasmas = await sembrarFantasmas(db, {
        calabazas: celdas, desde: d, hasta: h, premios: PREMIOS_FANTASMA, fuente: deDonde,
      });
    }
    return { puestas: celdas.length, fantasmas };
  }

  // "Cerca de" acota la siembra a la zona donde ESA persona corre. Sin esto,
  // para probar el evento habría que cruzar la ciudad a ver si aparece alguna.
  //
  // Y con `todos`, una vuelta por el barrio de CADA corredor que haya corrido
  // alguna vez. Hace falta porque sin caja la siembra se reparte por los 1.599
  // km² del mapa de calles: cien calabazas serían una cada 16 km² y no las
  // encontraría nadie. El evento se siembra ciudad por ciudad o no se siembra.
  if (todos === true) {
    const { rows: gente } = await db.query(
      `SELECT DISTINCT u.id, u.display_name FROM users u
         WHERE EXISTS (SELECT 1 FROM cells c WHERE c.owner_id = u.id)
         ORDER BY u.display_name`,
    );
    let puestas = 0, fantasmas = 0;
    const sitios: string[] = [];
    for (const g of gente) {
      const caja = await cajaDeCorredor(g.id);
      if (!caja) continue;
      const r = await sembrarAqui(caja);
      if (r.puestas > 0) { puestas += r.puestas; fantasmas += r.fantasmas; sitios.push(g.display_name); }
    }
    return reply.send({
      ok: true, puestas, fantasmas, pedidas: n * sitios.length, fuente: deDonde, puntos: losPuntos,
      donde: ` en ${sitios.length} ${sitios.length === 1 ? 'zona' : 'zonas'} (${sitios.join(', ')})`,
    });
  }

  let caja;
  let dentroDeLaZona: ((x: number, y: number) => boolean) | undefined;
  let donde = '';
  let fijosPuestos = 0;
  if (req.body?.enCampana === true) {
    // Por toda la ciudad del reto, y si tiene varias, `cuantos` en CADA una:
    // es lo que se entiende al leer el panel, y Barcelona y un pueblo de al
    // lado no se reparten bien por ninguna regla automática.
    const c = await campanaDe(elTipo);
    const zonas = cajasDeCampana(c);
    if (!c || zonas.length === 0) {
      return reply.status(400).send({ error: 'Guarda antes la campaña con su ciudad' });
    }
    // Los fijos, primero: así los demás guardan sus 300 m con ellos.
    if (c.fijos?.length) fijosPuestos = await plantarFijos(db, elTipo, c.fijos, d, h, losPuntos, true);
    pctDobles = c.dobles ? c.dobles.porcentaje : PORCENTAJE_DOBLES;
    if (zonas.length > 1) {
      let puestas = 0;
      const partes: string[] = [];
      const vacias: string[] = [];
      for (const z of zonas) {
        const r = await sembrarAqui(z.caja, filtroDeZona(z));
        puestas += r.puestas;
        partes.push(`${z.ciudad} ${r.puestas}`);
        if (r.puestas === 0) vacias.push(z.ciudad);
      }
      return reply.send({
        ok: true, puestas, fantasmas: 0, pedidas: n * zonas.length, fuente: deDonde, puntos: losPuntos,
        donde: ` (${partes.join(', ')})`, vacias, fijos: fijosPuestos, dobles: doblesPuestos,
      });
    }
    caja = zonas[0].caja;
    dentroDeLaZona = filtroDeZona(zonas[0]);
    donde = ` por toda ${c.ciudad}`;
  } else if (typeof cerca === 'string' && cerca.trim()) {
    const quien = cerca.trim();
    const { rows: usuarios } = await db.query(
      `SELECT id, display_name FROM users
        WHERE LOWER(email) = LOWER($1) OR LOWER(display_name) = LOWER($1)`, [quien],
    );
    if (usuarios.length === 0) return reply.status(400).send({ error: `No hay nadie que se llame "${quien}"` });
    caja = await cajaDeCorredor(usuarios[0].id);
    if (!caja) return reply.status(400).send({ error: `${usuarios[0].display_name} no tiene territorio todavía` });
    donde = ` cerca de ${usuarios[0].display_name}`;
  }

  const { puestas, fantasmas } = await sembrarAqui(caja, dentroDeLaZona);
  return reply.send({ ok: true, puestas, fantasmas, pedidas: n, donde, fuente: deDonde, puntos: losPuntos, fijos: fijosPuestos, dobles: doblesPuestos });
});

/** Quitar del mapa las que queden libres (para cerrar un evento a mano). */
app.delete('/admin/objetos', { preHandler: requireAdmin }, async (req: any, reply) => {
  const tipo = String(req.query?.tipo ?? 'calabaza');
  const { rowCount } = await db.query(
    `DELETE FROM objetos WHERE tipo = $1 AND tomado_por IS NULL`, [tipo],
  );
  return reply.send({ ok: true, quitadas: rowCount ?? 0 });
});

// ── Avisos en la app ─────────────────────────────────────────────────────────
// El pop-up que sale al abrir. Se escribe desde /admin y se cambia cuando
// haga falta: no necesita versión nueva de la app, que es justo para lo que
// existe (anunciar una novedad, lanzar un reto, avisar de una caída).
//
// Un aviso sale UNA vez por persona: el servidor apunta quién lo ha visto. Si
// quieres repetirlo, se crea otro.

/** A quién le toca cada tipo de aviso. Se calcula en el servidor para no
 *  mandarle a la app datos de nadie. */
const SQL_PUBLICO_AVISO = `(
     a.publico = 'todos'
  OR (a.publico = 'ciudad' AND a.ciudad IS NOT NULL AND corrr_ciudad(u.city) = corrr_ciudad(a.ciudad))
  OR (a.publico = 'sin-carreras' AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.user_id = u.id))
  OR (a.publico = 'ios' AND u.plataforma = 'ios')
  OR (a.publico = 'android' AND u.plataforma = 'android')
  OR (a.publico = 'corredor' AND a.corredor IS NOT NULL AND LOWER(u.display_name) = LOWER(a.corredor))
  OR (a.publico = 'pocos-puntos' AND COALESCE(
        (SELECT st.total_points FROM user_stats st WHERE st.user_id = u.id), 0) <= 100)
  OR (a.publico = 'dormidos' AND NOT EXISTS (
        SELECT 1 FROM runs r WHERE r.user_id = u.id AND r.created_at >= NOW() - INTERVAL '14 days'))
)`;

/** El aviso que toca ver a quien pregunta, o nada. */
app.get('/app/aviso', { preHandler: requireAuth }, async (req: any, reply) => {
  // De paso queda apuntado el teléfono: es lo único que permite luego mandar
  // un aviso solo a iPhone (Salud) o solo a Android.
  const plataforma = String(req.query?.plataforma ?? '');
  if (plataforma === 'ios' || plataforma === 'android') {
    await db.query(
      `UPDATE users SET plataforma = $2 WHERE id = $1 AND plataforma IS DISTINCT FROM $2`,
      [req.userId, plataforma],
    ).catch(() => {});
  }
  const { rows } = await db.query(
    `SELECT a.id, a.titulo, a.texto, a.imagen_url AS imagen, a.boton, a.enlace,
            a.etiqueta, a.sello, a.nota
       FROM avisos a, users u
      WHERE u.id = $1
        AND a.activo
        AND NOT a.automatico
        AND a.desde <= NOW()
        AND (a.hasta IS NULL OR a.hasta > NOW())
        AND ${SQL_PUBLICO_AVISO}
        AND NOT EXISTS (SELECT 1 FROM aviso_vistas v WHERE v.aviso_id = a.id AND v.user_id = u.id)
      ORDER BY a.creado_at DESC
      LIMIT 1`,
    [req.userId],
  );
  return reply.send({ aviso: rows[0] ?? null });
});

/** La bandeja de Perfil: lo que te ha pasado a ti.
 *
 *  Aquí van las notas que genera el juego —te han robado, te han cercado— que
 *  antes salían a pantalla completa. Interrumpir para contar un robo, que es
 *  cosa de todos los días, era machacón; y además tapaba los carteles de
 *  verdad, que son los que escribe Iban para todo el mundo. */
app.get('/app/notificaciones', { preHandler: requireAuth }, async (req: any, reply) => {
  const { rows } = await db.query(
    // `nota` es el sello grande del cartel ("−28\nCELDAS"): ya se guardaba y
    // la bandeja no lo pedía, así que cada nota era un párrafo y nada más.
    // Con el número delante se lee de un vistazo quién y cuánto.
    // Las notas de antes de que existiera la columna llevan el nombre dentro
    // del texto, que SIEMPRE empieza por "NOMBRE ha ...". Se saca de ahí, con
    // dos redes: si no aparece " ha ", split_part devuelve el texto entero y
    // NULLIF lo convierte en nada; y si lo que sale es largo, no es un nombre.
    `SELECT a.id, a.titulo, a.texto, a.creado_at, a.nota, a.sello,
            COALESCE(a.quien, NULLIF(
              CASE WHEN LENGTH(split_part(a.texto, ' ha ', 1)) <= 32
                   THEN split_part(a.texto, ' ha ', 1) END, a.texto)) AS quien,
            EXISTS (SELECT 1 FROM aviso_vistas v WHERE v.aviso_id = a.id AND v.user_id = $1) AS vista
       FROM avisos a, users u
      WHERE u.id = $1 AND a.automatico
        AND a.publico = 'corredor'
        AND LOWER(a.corredor) = LOWER(u.display_name)
      ORDER BY a.creado_at DESC
      LIMIT 50`,
    [req.userId],
  );
  return reply.send({
    notificaciones: rows,
    sinVer: rows.filter((r: any) => !r.vista).length,
  });
});

/** Todas por vistas de golpe, al abrir la bandeja. */
app.post('/app/notificaciones/vistas', { preHandler: requireAuth }, async (req: any, reply) => {
  await db.query(
    `INSERT INTO aviso_vistas (aviso_id, user_id)
     SELECT a.id, u.id FROM avisos a, users u
      WHERE u.id = $1 AND a.automatico AND a.publico = 'corredor'
        AND LOWER(a.corredor) = LOWER(u.display_name)
     ON CONFLICT DO NOTHING`,
    [req.userId],
  ).catch(() => {});
  return reply.send({ ok: true });
});

/** La app avisa de que ya lo ha enseñado, para no repetirlo. */
app.post('/app/aviso/:id/visto', { preHandler: requireAuth }, async (req: any, reply) => {
  const id = parseInt(String(req.params?.id ?? ''), 10);
  if (!Number.isInteger(id)) return reply.status(400).send({ error: 'id no válido' });
  await db.query(
    `INSERT INTO aviso_vistas (aviso_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [id, req.userId],
  ).catch(() => {});
  // Un aviso personal tiene UN destinatario: en cuanto lo ha visto, ya no
  // pinta nada encendido. Se apaga solo y se va de la lista de pendientes del
  // panel, que si no se llena de carteles automáticos («Cerco cobrado», «Te
  // han cercado») y hay que ir repasándolos a mano.
  //
  // Se exige que quien lo cierra sea su destinatario: si no, cualquiera
  // podría apagar el aviso de otro llamando aquí con su número.
  await db.query(
    `UPDATE avisos a SET activo = FALSE
       FROM users u
      WHERE a.id = $1 AND u.id = $2 AND a.activo
        AND a.publico = 'corredor'
        AND LOWER(a.corredor) = LOWER(u.display_name)`,
    [id, req.userId],
  ).catch(() => {});
  return reply.send({ ok: true });
});

const PUBLICOS_AVISO = ['todos', 'ciudad', 'sin-carreras', 'dormidos', 'pocos-puntos', 'corredor', 'ios', 'android'];

/** Lista de avisos con cuánta gente los ha visto y a cuánta le tocan. */
app.get('/admin/avisos', { preHandler: requireAdmin }, async (_req, reply) => {
  const { rows } = await db.query(
    `SELECT a.*,
            (SELECT COUNT(*)::int FROM aviso_vistas v WHERE v.aviso_id = a.id) AS vistas,
            (SELECT COUNT(*)::int FROM users u WHERE ${SQL_PUBLICO_AVISO}) AS publico_total
       FROM avisos a ORDER BY a.creado_at DESC LIMIT 50`,
  );
  return reply.send(rows);
});

app.post('/admin/avisos', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { titulo, texto, imagen, boton, enlace, publico, ciudad, hasta, etiqueta, sello, nota, corredor } = req.body ?? {};
  if (typeof titulo !== 'string' || !titulo.trim()) return reply.status(400).send({ error: 'Falta el título' });
  if (typeof texto !== 'string' || !texto.trim()) return reply.status(400).send({ error: 'Falta el texto' });
  const pub = PUBLICOS_AVISO.includes(publico) ? publico : 'todos';
  if (pub === 'ciudad' && (typeof ciudad !== 'string' || !ciudad.trim())) {
    return reply.status(400).send({ error: 'Para el público "ciudad" hace falta la ciudad' });
  }
  if (pub === 'corredor') {
    if (typeof corredor !== 'string' || !corredor.trim()) {
      return reply.status(400).send({ error: 'Falta el nombre del corredor' });
    }
    const { rows: existe } = await db.query(
      'SELECT 1 FROM users WHERE LOWER(display_name) = LOWER($1)', [corredor.trim()],
    );
    if (existe.length === 0) return reply.status(400).send({ error: `No hay ningún corredor que se llame "${corredor.trim()}"` });
  }
  const { rows } = await db.query(
    `INSERT INTO avisos (titulo, texto, imagen_url, boton, enlace, publico, ciudad, hasta, etiqueta, sello, nota, corredor)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
    [titulo.trim(), texto.trim(), imagen || null, boton || null, enlace || null,
     pub, pub === 'ciudad' ? ciudad.trim() : null, hasta || null,
     etiqueta || null, sello || null, nota || null,
     pub === 'corredor' ? corredor.trim() : null],
  );
  const aviso = rows[0];

  // La notificación al móvil es OPCIONAL y se pide aviso a aviso: el cartel
  // solo se ve al abrir CORRR, así que para lo que corre prisa hace falta
  // llamar a la puerta — pero hacerlo con todos los avisos quema a la gente.
  if (req.body?.push === true) {
    const { rows: destinos } = await db.query(
      `SELECT u.push_token FROM users u, avisos a
        WHERE a.id = $1 AND u.push_token IS NOT NULL AND ${SQL_PUBLICO_AVISO}`,
      [aviso.id],
    );
    // Sin asteriscos ni saltos: en la barra de notificaciones caben dos líneas.
    const cuerpo = String(aviso.texto).replace(/\*/g, '').replace(/\s+/g, ' ').trim().slice(0, 140);
    const enviadas = await enviarPushEnLote(
      destinos.map((d: any) => d.push_token), aviso.titulo, cuerpo,
    );
    await db.query('UPDATE avisos SET push_enviados = $2 WHERE id = $1', [aviso.id, enviadas]);
    aviso.push_enviados = enviadas;
    aviso.push_posibles = destinos.length;
  }
  return reply.status(201).send(aviso);
});

/** Encender, apagar o corregir un aviso ya creado. */
app.put('/admin/avisos/:id', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { titulo, texto, imagen, boton, enlace, activo, hasta } = req.body ?? {};
  const { rows } = await db.query(
    `UPDATE avisos SET
       titulo = COALESCE($1, titulo), texto = COALESCE($2, texto),
       imagen_url = COALESCE($3, imagen_url), boton = COALESCE($4, boton),
       enlace = COALESCE($5, enlace), activo = COALESCE($6, activo), hasta = COALESCE($7, hasta)
     WHERE id = $8 RETURNING *`,
    [titulo ?? null, texto ?? null, imagen ?? null, boton ?? null, enlace ?? null,
     typeof activo === 'boolean' ? activo : null, hasta ?? null, req.params.id],
  );
  if (rows.length === 0) return reply.status(404).send({ error: 'No existe ese aviso' });
  return reply.send(rows[0]);
});

app.delete('/admin/avisos/:id', { preHandler: requireAdmin }, async (req: any, reply) => {
  await db.query(`DELETE FROM avisos WHERE id = $1`, [req.params.id]);
  return reply.send({ ok: true });
});

// ── Emails sobre CORRR ───────────────────────────────────────────────────────
// De momento uno solo: "Una vuelta basta", para quien se registró y ha
// salido poco o nada. Nada se envía solo: se lanza a mano desde
// /admin/email/reactivacion, primero en prueba y luego por tandas.

/** Días de calendario (hora de España) que tienen que pasar desde el alta
 *  antes de escribirle: al que se registró ayer no hace falta recordarle
 *  nada. Con 4, el día 22 entran los registrados hasta el 18 incluido. */
const DIAS_DESDE_EL_ALTA = 4;
const SQL_ALTA_CON_MARGEN = `(u.created_at AT TIME ZONE 'Europe/Madrid')::date
        <= (NOW() AT TIME ZONE 'Europe/Madrid')::date - ${DIAS_DESDE_EL_ALTA}`;

/** A quien ha guardado una carrera en estos últimos días no se le empuja. */
const DIAS_SIN_CORRER = 7;

/** El plan gratis de Resend manda 100 al día, y cuentan también las
 *  verificaciones y los cambios de contraseña: se deja hueco para esos. */
const MAX_ENVIOS_POR_TANDA = 80;

/** Enlace de baja firmado: no hay que guardar tokens y nadie puede dar de baja
 *  a otro cambiando el id de la URL. Va firmado con el secreto de los JWT; si
 *  algún día se rota, los enlaces viejos dejan de valer y la página remite a
 *  hola@corrr.es, que también sirve para pedir la baja. */
function firmaBaja(userId: string): string {
  return createHmac('sha256', process.env.JWT_ACCESS_SECRET!)
    .update(`baja-email:${userId}`)
    .digest('base64url')
    .slice(0, 32);
}

function firmaBajaValida(userId: string, firma: string): boolean {
  const esperada = Buffer.from(firmaBaja(userId));
  const recibida = Buffer.from(firma);
  return esperada.length === recibida.length && timingSafeEqual(esperada, recibida);
}

function urlBajaEmail(userId: string): string {
  return `${RAILWAY_URL}/email/baja?u=${encodeURIComponent(userId)}&t=${firmaBaja(userId)}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Id de los envíos de prueba: su enlace de baja enseña la página de
 *  confirmación sin tocar la base de datos. */
const USUARIO_PRUEBA = 'prueba';

/** Hasta cuántos puntos se considera que alguien ha salido "poco". A 10
 *  puntos por km más las celdas, 100 son unos pocos km en total. Cuentan
 *  todos los puntos, también los 50 de completar el perfil. */
const MAX_PUNTOS_REACTIVACION = 100;

const FROM_REACTIVACION = `users u LEFT JOIN user_stats s ON s.user_id = u.id`;

/** Quién recibe "Una vuelta basta". Un solo sitio para el recuento y el envío.
 *  - Email verificado, o cuenta de Google (Google ya lo verificó y
 *    /auth/google no marca email_verified). Sin verificar puede ser una
 *    dirección mal escrita, de otra persona.
 *  - 100 puntos o menos, contando carreras de cualquier origen.
 *  - Registrado hace al menos DIAS_DESDE_EL_ALTA días de calendario.
 *  - Nada de carreras en la última semana: a quien acaba de salir no hace
 *    falta empujarle.
 *  - Fuera las cuentas de revisión de Apple (@corrr.es) y de Google (+googletest). */
const SQL_PENDIENTES_REACTIVACION = `
      (u.email_verified OR u.google_id IS NOT NULL)
      AND NOT u.es_bot
      AND u.email_baja_at IS NULL
      AND ${SQL_ALTA_CON_MARGEN}
      AND u.email NOT ILIKE '%@corrr.es'
      AND u.email NOT ILIKE '%+googletest@%'
      AND COALESCE(s.total_points, 0) <= ${MAX_PUNTOS_REACTIVACION}
      AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.user_id = u.id
                        AND r.created_at >= NOW() - make_interval(days => ${DIAS_SIN_CORRER}))
      AND NOT EXISTS (SELECT 1 FROM email_envios e WHERE e.user_id = u.id AND e.campana = $1)`;

/** Público del segundo aviso (el del x2): los que siguen SIN estrenarse. A
 *  quien ya salió no se le repite; y quien pidió la baja queda fuera, como en
 *  todas. */
const SQL_PENDIENTES_DOBLE = `
      (u.email_verified OR u.google_id IS NOT NULL)
      AND NOT u.es_bot
      AND u.email_baja_at IS NULL
      AND ${SQL_ALTA_CON_MARGEN}
      AND u.email NOT ILIKE '%@corrr.es'
      AND u.email NOT ILIKE '%+googletest@%'
      AND COALESCE(s.total_points, 0) <= ${MAX_PUNTOS_REACTIVACION}
      AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM email_envios e WHERE e.user_id = u.id AND e.campana = $1)`;

/** Público de HALLOWEEN: **todo el mundo**, y esta es la diferencia con las
 *  otras dos campañas, que persiguen a quien no corre.
 *
 *  Aquí no hay filtro de puntos, ni de carreras, ni de días desde el alta: el
 *  evento es para toda la comunidad y quien más corre es justo a quien más le
 *  interesa. Lo único que se respeta, que es lo que manda:
 *
 *   · quien pidió la BAJA no recibe nada (`email_baja_at`), y eso no se toca
 *     ni para un evento ni para nada — es la LSSI y es lo correcto;
 *   · hace falta correo verificado (o cuenta de Google, que ya lo verificó):
 *     escribir a una dirección sin verificar es pedir un rebote;
 *   · fuera los bots del ejército y las cuentas de revisión de Apple y Google;
 *   · y nadie lo recibe dos veces (`email_envios`). */
const SQL_PENDIENTES_HALLOWEEN = `
      (u.email_verified OR u.google_id IS NOT NULL)
      AND NOT u.es_bot
      AND u.email_baja_at IS NULL
      AND u.email NOT ILIKE '%@corrr.es'
      AND u.email NOT ILIKE '%+googletest@%'
      AND NOT EXISTS (SELECT 1 FROM email_envios e WHERE e.user_id = u.id AND e.campana = $1)`;

/** Qué versión del email le toca: 'poco' si tiene alguna carrera, 'nada' si no. */
const SQL_VARIANTE_REACTIVACION =
  `CASE WHEN EXISTS (SELECT 1 FROM runs r WHERE r.user_id = u.id) THEN 'poco' ELSE 'nada' END`;

/** Público del EMPUJE DEL RETO: solo quien está apuntado al reto de Invisible
 *  Training. No es una campaña de reactivación —no mira puntos, ni carreras,
 *  ni días desde el alta—: es un recordatorio a gente que se apuntó a algo y
 *  tiene premio esperando. Lo que sí se respeta, como en todas: la baja
 *  (`email_baja_at`), el correo verificado, fuera bots y cuentas de revisión,
 *  y nadie lo recibe dos veces (`email_envios`). */
const TIPO_RETO_NAVIDAD = 'invisibletraining';
const pendientesDelReto = (): string => `
      (u.email_verified OR u.google_id IS NOT NULL)
      AND NOT u.es_bot
      AND u.email_baja_at IS NULL
      AND u.email NOT ILIKE '%@corrr.es'
      AND u.email NOT ILIKE '%+googletest@%'
      AND EXISTS (SELECT 1 FROM campana_apuntados ca
                   WHERE ca.user_id = u.id AND ca.tipo = '${TIPO_RETO_NAVIDAD}')
      AND NOT EXISTS (SELECT 1 FROM email_envios e WHERE e.user_id = u.id AND e.campana = $1)`;

/** Las campañas que se pueden lanzar, cada una con su público y su versión del
 *  texto. Añadir una es añadir una entrada aquí. */
const CAMPANAS: Record<string, { asunto: string; pendientes: string; variante: string; titulo: string }> = {
  [CAMPANA_REACTIVACION]: {
    asunto: ASUNTO_REACTIVACION,
    pendientes: SQL_PENDIENTES_REACTIVACION,
    variante: SQL_VARIANTE_REACTIVACION,
    titulo: 'Una vuelta basta — a quien ha salido poco o nada',
  },
  [CAMPANA_DOBLE]: {
    asunto: ASUNTO_DOBLE,
    pendientes: SQL_PENDIENTES_DOBLE,
    variante: `'doble'`,
    titulo: 'Cuenta doble — a quien no se ha estrenado',
  },
  [CAMPANA_HALLOWEEN]: {
    asunto: ASUNTO_HALLOWEEN,
    pendientes: SQL_PENDIENTES_HALLOWEEN,
    variante: `'halloween'`,
    titulo: 'Halloween — a TODO el mundo (menos quien se dio de baja)',
  },
  [CAMPANA_RETO]: {
    asunto: ASUNTO_RETO,
    pendientes: pendientesDelReto(),
    variante: `'reto'`,
    titulo: 'Reto de Navidad — a los apuntados, a mitad del reto',
  },
  [CAMPANA_RETO_FINAL]: {
    asunto: ASUNTO_RETO_FINAL,
    pendientes: pendientesDelReto(),
    variante: `'reto-final'`,
    titulo: 'Reto de Navidad — a los apuntados, la recta final',
  },
};

function enviarReactivacion(
  para: string, nombre: string, urlBaja: string, variante: Variante, asunto = ASUNTO_REACTIVACION,
) {
  const datos = { nombre, urlAbrir: `${RAILWAY_URL}/app/abrir`, urlBaja, variante };
  return resend.emails.send({
    from: 'CORRR <hola@corrr.es>',
    to: para,
    subject: asunto,
    html: htmlReactivacion(datos),
    text: textoReactivacion(datos),
    // Gmail y Apple Mail enseñan un botón de baja con esto. El POST de un clic
    // (RFC 8058) llega a /email/baja; el mailto es la alternativa.
    headers: {
      'List-Unsubscribe': `<${urlBaja}>, <mailto:hola@corrr.es?subject=Baja>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  });
}

/** Botón de los emails: lleva a la ficha de CORRR en la tienda del móvil, que
 *  con la app instalada ofrece "Abrir". Un enlace corrr:// no sirve aquí:
 *  Gmail y la mayoría de clientes solo abren enlaces web. */
app.get('/app/abrir', async (req: any, reply) => {
  const ua = String(req.headers['user-agent'] ?? '');
  const destino = /iPhone|iPad|iPod/i.test(ua) ? IOS_UPDATE_URL
    : /Android/i.test(ua) ? ANDROID_UPDATE_URL
    : 'https://corrr.es';
  return reply.redirect(destino);
});

function paginaBaja(titulo: string, texto: string): string {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="robots" content="noindex">
  <title>CORRR · Emails</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:#000;color:#fff;font-family:-apple-system,'Segoe UI',Roboto,sans-serif;
         display:flex;flex-direction:column;align-items:center;justify-content:center;
         min-height:100vh;padding:32px 16px;text-align:center}
    img{width:160px;margin-bottom:28px}
    h1{font-size:24px;font-weight:800;text-transform:uppercase;letter-spacing:.5px;margin-bottom:12px;color:#FF5500}
    p{font-size:15px;color:#aaa;line-height:1.6;max-width:420px}
    a{color:#fff}
  </style></head><body>
  <img src="https://ibanto.github.io/corrr/logo.png" alt="CORRR">
  <h1>${titulo}</h1>
  <p>${texto}</p>
  </body></html>`;
}

async function darDeBajaEmail(req: any): Promise<boolean> {
  const id = String(req.query?.u ?? '');
  const firma = String(req.query?.t ?? '');
  if (id !== USUARIO_PRUEBA && !UUID_RE.test(id)) return false;
  if (!firmaBajaValida(id, firma)) return false;
  if (id === USUARIO_PRUEBA) return true;
  // COALESCE: si ya estaba de baja se conserva la fecha en que la pidió.
  await db.query('UPDATE users SET email_baja_at = COALESCE(email_baja_at, NOW()) WHERE id = $1', [id]);
  return true;
}

app.register(async (scope) => {
  // El botón de baja de Gmail y Apple Mail hace un POST a esta URL con el
  // cuerpo "List-Unsubscribe=One-Click" en form-urlencoded, que Fastify no
  // sabe leer y rechazaría con un 415. Solo cuentan u y t de la URL, así que
  // en estas dos rutas se acepta cualquier cuerpo y se descarta.
  scope.addContentTypeParser('*', { parseAs: 'string' }, (_req, _body, done) => done(null, undefined));

  // Un solo clic, sin botón de confirmar: la ley pide un procedimiento
  // sencillo. Si un antivirus de correo abre el enlace por su cuenta, lo peor
  // que pasa es que esa persona deja de recibir estos emails.
  scope.get('/email/baja', async (req: any, reply) => {
    try {
      const ok = await darDeBajaEmail(req);
      reply.type('text/html; charset=utf-8');
      return ok
        ? paginaBaja('Hecho',
            'No te mandaremos más emails sobre CORRR. Los de tu cuenta (verificación y contraseña) te seguirán llegando. '
            + 'Si ha sido sin querer, escríbenos a <a href="mailto:hola@corrr.es">hola@corrr.es</a>.')
        : paginaBaja('Enlace no válido',
            'No hemos podido darte de baja con este enlace. Escríbenos a '
            + '<a href="mailto:hola@corrr.es?subject=Baja">hola@corrr.es</a> y lo hacemos a mano.');
    } catch (err) {
      console.error('[Email] Error en la baja:', err);
      return reply.status(500).type('text/html; charset=utf-8').send(paginaBaja('Algo ha fallado',
        'Vuelve a intentarlo en un rato o escríbenos a <a href="mailto:hola@corrr.es?subject=Baja">hola@corrr.es</a>.'));
    }
  });

  scope.post('/email/baja', async (req: any, reply) => {
    try {
      const ok = await darDeBajaEmail(req);
      return reply.status(ok ? 200 : 400).send({ ok });
    } catch (err) {
      console.error('[Email] Error en la baja (un clic):', err);
      return reply.status(500).send({ ok: false });
    }
  });
});

/** GET: cuántos lo recibirían, sin enviar nada. */
/** Baja del correo apuntada a mano.
 *
 *  Hace falta porque la cabecera List-Unsubscribe ofrece dos caminos y solo
 *  uno pasa por nosotros: Gmail llama al enlace (y queda apuntado), pero Mail
 *  de Apple manda un CORREO a hola@corrr.es con asunto "Baja" — que es
 *  perfectamente válido para quien lo pide, pero no toca la base de datos. Sin
 *  esto, esa persona seguiría recibiendo campañas: la baja hay que respetarla
 *  llegue por donde llegue. (Javier, 23-sep-2026.) */
app.post('/admin/email/baja', { preHandler: requireAdmin }, async (req: any, reply) => {
  const quien = String(req.body?.quien ?? '').trim();
  if (!quien) return reply.status(400).send({ error: 'Falta el nombre o el email' });
  const { rows } = await db.query(
    `UPDATE users SET email_baja_at = COALESCE(email_baja_at, NOW())
      WHERE LOWER(email) = LOWER($1) OR LOWER(display_name) = LOWER($1)
      RETURNING display_name, email, email_baja_at`,
    [quien],
  );
  if (rows.length === 0) return reply.status(404).send({ error: `No hay nadie con nombre o email "${quien}"` });
  if (rows.length > 1) {
    req.log.warn({ quien, n: rows.length }, '[baja] el nombre coincidía con varias personas');
  }
  return reply.send({ ok: true, dados_de_baja: rows.map((r: any) => r.display_name) });
});

/** Estado de cada campaña: a cuántos les toca, a cuántos se les mandó y a
 *  cuántos de esos les hizo salir a correr. Es lo que se ve en el panel. */
app.get('/admin/email/campanas', { preHandler: requireAdmin }, async (_req, reply) => {
  const salida = [];
  for (const [campana, conf] of Object.entries(CAMPANAS)) {
    const { rows } = await db.query(
      `SELECT
         (SELECT COUNT(*)::int FROM ${FROM_REACTIVACION} WHERE ${conf.pendientes}) AS pendientes,
         (SELECT COUNT(*)::int FROM email_envios e WHERE e.campana = $1) AS enviados,
         (SELECT COUNT(*)::int FROM email_envios e WHERE e.campana = $1
            AND EXISTS (SELECT 1 FROM runs r WHERE r.user_id = e.user_id AND r.created_at > e.enviado_at)) AS salieron_despues,
         (SELECT COUNT(*)::int FROM email_envios e JOIN users b ON b.id = e.user_id
            WHERE e.campana = $1 AND b.email_baja_at IS NOT NULL) AS bajas`,
      [campana],
    );
    salida.push({ campana, titulo: conf.titulo, asunto: conf.asunto, ...rows[0] });
  }
  return reply.send(salida);
});

app.get('/admin/email/reactivacion', { preHandler: requireAdmin }, async (_req: any, reply) => {
  const pocos = `COALESCE(s.total_points, 0) <= ${MAX_PUNTOS_REACTIVACION}`;
  const { rows } = await db.query(`
    SELECT
      COUNT(*)::int AS usuarios,
      COUNT(*) FILTER (WHERE ${pocos})::int AS con_pocos_puntos,
      COUNT(*) FILTER (WHERE ${pocos} AND NOT (u.email_verified OR u.google_id IS NOT NULL))::int AS fuera_sin_verificar,
      COUNT(*) FILTER (WHERE ${pocos}
                         AND NOT (${SQL_ALTA_CON_MARGEN}))::int AS fuera_alta_reciente,
      COUNT(*) FILTER (WHERE ${pocos} AND EXISTS (SELECT 1 FROM runs r WHERE r.user_id = u.id
                         AND r.created_at >= NOW() - make_interval(days => ${DIAS_SIN_CORRER})))::int AS fuera_salio_esta_semana,
      COUNT(*) FILTER (WHERE u.email_baja_at IS NOT NULL)::int AS de_baja,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM email_envios e
                                     WHERE e.user_id = u.id AND e.campana = $1))::int AS ya_enviados,
      COUNT(*) FILTER (WHERE ${SQL_PENDIENTES_REACTIVACION} AND ${SQL_VARIANTE_REACTIVACION} = 'nada')::int AS pendientes_sin_carreras,
      COUNT(*) FILTER (WHERE ${SQL_PENDIENTES_REACTIVACION} AND ${SQL_VARIANTE_REACTIVACION} = 'poco')::int AS pendientes_con_poco,
      -- Efecto del email: de los que lo recibieron, cuántos han guardado una
      -- carrera después (de cualquier origen) y cuántos se han dado de baja.
      (SELECT COUNT(*)::int FROM email_envios e
        WHERE e.campana = $1
          AND EXISTS (SELECT 1 FROM runs r WHERE r.user_id = e.user_id AND r.created_at > e.enviado_at)
      ) AS enviados_que_han_salido,
      (SELECT COUNT(*)::int FROM email_envios e JOIN users b ON b.id = e.user_id
        WHERE e.campana = $1 AND b.email_baja_at IS NOT NULL
      ) AS enviados_de_baja
    FROM ${FROM_REACTIVACION}`, [CAMPANA_REACTIVACION]);
  return reply.send({
    campana: CAMPANA_REACTIVACION,
    asunto: ASUNTO_REACTIVACION,
    maxPuntos: MAX_PUNTOS_REACTIVACION,
    diasDesdeElAlta: DIAS_DESDE_EL_ALTA,
    diasSinCorrer: DIAS_SIN_CORRER,
    maxPorTanda: MAX_ENVIOS_POR_TANDA,
    ...rows[0],
  });
});

/** POST { modo: 'prueba', para: 'tu@email', variante?: 'nada'|'poco' } → un envío de prueba, sin apuntar nada.
 *  POST { modo: 'enviar', max?: 80 }        → una tanda a los pendientes. */
app.post('/admin/email/reactivacion', { preHandler: requireAdmin }, async (req: any, reply) => {
  const { modo, para, max, variante } = req.body ?? {};
  // `|| ` y no `?? `: el panel puede mandar cadena vacía si su lista de
  // campañas aún no ha cargado, y eso no es "otra campaña", es ninguna.
  const campana = String(req.body?.campana || CAMPANA_REACTIVACION);
  const conf = CAMPANAS[campana];
  if (!conf) return reply.status(400).send({ error: `No existe la campaña "${campana}"` });

  if (modo === 'prueba') {
    if (typeof para !== 'string' || !para.includes('@')) return reply.status(400).send({ error: 'Falta "para"' });
    const { rows } = await db.query('SELECT display_name FROM users WHERE email = $1', [para]);
    const cual: Variante = campana === CAMPANA_HALLOWEEN ? 'halloween'
      : campana === CAMPANA_RETO ? 'reto'
      : campana === CAMPANA_RETO_FINAL ? 'reto-final'
      : campana === CAMPANA_DOBLE ? 'doble'
      : (variante === 'poco' ? 'poco' : 'nada');
    const { data, error } = await enviarReactivacion(
      para, rows[0]?.display_name ?? 'Corredor', urlBajaEmail(USUARIO_PRUEBA),
      cual, `[PRUEBA] ${conf.asunto}`,
    );
    if (error) return reply.status(502).send({ error: `Resend no lo aceptó: ${error.message}` });
    return reply.send({ ok: true, id: data?.id, para, campana });
  }

  if (modo !== 'enviar') return reply.status(400).send({ error: 'modo tiene que ser "prueba" o "enviar"' });

  const limite = Math.min(Math.max(1, Number(max) || MAX_ENVIOS_POR_TANDA), MAX_ENVIOS_POR_TANDA);
  const { rows } = await db.query(
    `SELECT u.id, u.email, u.display_name, ${conf.variante} AS variante
       FROM ${FROM_REACTIVACION}
      WHERE ${conf.pendientes}
      ORDER BY u.created_at LIMIT $2`,
    [campana, limite],
  );

  let enviados = 0;
  let fallosSeguidos = 0;
  const fallos: { userId: string; error: string }[] = [];
  for (const u of rows) {
    // Se apunta ANTES de enviar: si se lanzan dos tandas a la vez, la segunda
    // choca con la clave primaria y no manda el mismo email dos veces.
    const hueco = await db.query(
      `INSERT INTO email_envios (user_id, campana) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING user_id`,
      [u.id, campana],
    );
    if (!hueco.rowCount) continue;

    let error: string | null = null;
    try {
      const r = await enviarReactivacion(
        u.email, u.display_name ?? 'Corredor', urlBajaEmail(u.id), u.variante, conf.asunto,
      );
      if (r.error) error = r.error.message;
    } catch (err) {
      error = String(err);
    }

    if (error) {
      // No salió: se quita la marca para que entre en la próxima tanda.
      await db.query('DELETE FROM email_envios WHERE user_id = $1 AND campana = $2', [u.id, campana]);
      fallos.push({ userId: u.id, error });
      // Tres seguidos suele ser la cuota del día o la clave: el resto fallaría igual.
      if (++fallosSeguidos >= 3) break;
    } else {
      enviados++;
      fallosSeguidos = 0;
    }
    // Resend admite unas 2 peticiones por segundo.
    await new Promise((r) => setTimeout(r, 600));
  }

  const quedan = await db.query(
    `SELECT COUNT(*)::int AS n FROM ${FROM_REACTIVACION} WHERE ${conf.pendientes}`, [campana],
  );
  return reply.send({ campana, enviados, fallos, quedan: quedan.rows[0].n });
});

// ─────────────────────────────────────────────────────────────────────────────

function htmlPage(title: string, body: string, accent: string, showBackBtn = false): string {
  const backBtn = showBackBtn
    ? `<a href="corrr://" style="display:inline-block;margin-top:24px;background:${accent};color:#fff;padding:14px 32px;border-radius:50px;text-decoration:none;font-weight:bold;font-size:16px;">Volver a CORRR</a>`
    : '';
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>CORRR × Strava</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:#0A0A0A;color:#fff;font-family:-apple-system,sans-serif;
         display:flex;flex-direction:column;align-items:center;justify-content:center;
         min-height:100vh;padding:32px;text-align:center}
    img.logo{width:160px;margin-bottom:24px}
    h2{font-size:22px;font-weight:800;margin-bottom:12px}
    p{font-size:15px;color:#aaa;line-height:1.6}
    strong{color:#fff}
  </style></head><body>
  <img class="logo" src="https://ibanto.github.io/corrr/logo.png" alt="CORRR">
  <h2>${title}</h2>
  <p>${body}</p>
  ${backBtn}
  </body></html>`;
}

// ─────────────────────────────────────────────────────────────────────────────

initDB().catch(console.error);

app.listen({ port: 3000, host: '0.0.0.0' }, (err) => {
  if (err) { app.log.error(err); process.exit(1); }
  console.log('[API] Servidor escuchando en :3000');
});
