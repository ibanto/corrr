/**
 * Objetos en el mapa: cosas que se recogen pisándolas al correr.
 *
 * Empieza con las calabazas de Halloween (29 al 31 de octubre de 2026), pero
 * está hecho para que sirva para lo que venga: el tipo es un texto y los
 * puntos van en cada objeto, así que montar otro juego es sembrar objetos de
 * otro tipo, sin tocar nada más.
 *
 * Tres decisiones que lo hacen simple y difícil de romper:
 *
 *   · SE SIEMBRAN SOBRE CALLES DE VERDAD, no al azar por el mapa. España son
 *     506.000 km² y las calles por las que se puede correr son una porción
 *     mínima: tirándolas al azar, prácticamente todas caerían en un campo, en
 *     el monte o en el mar, y una calabaza mide 10×10 m — hay que pisar ese
 *     cuadrado exacto. Las calles salen de OpenStreetMap (tabla `calles`,
 *     ver scripts/bajar-calles.mjs), que es libre y gratis. También se puede
 *     sembrar solo sobre calles YA pisadas (`fuente: 'pisadas'`).
 *
 *   · LAS RECOGE EL SERVIDOR, no la app. Al guardar la carrera se mira qué
 *     objetos libres caen en las celdas que esa carrera reclama. La app no
 *     puede decir "me he comido diez calabazas": solo puede correr por ellas.
 *
 *   · AL COMERSE UNA, NACE OTRA en otro sitio. Así el número se mantiene
 *     durante todo el evento y el mapa no se queda pelado el primer día.
 */

/** Distancia mínima entre dos objetos, en celdas (10 m cada una). 30 celdas =
 *  300 m: lo bastante cerca para cruzarte varias en una carrera, lo bastante
 *  lejos para que no salgan de dos en dos en la misma esquina. */
const SEPARACION_CELDAS = 30;
/** A cuántos cuadrados (de 10 m) se coge un logo de campaña al pasar. */
const RADIO_LOGO = 2;

export type Objeto = { id: number; x: number; y: number; puntos: number; tipo: string;
  /** Logo doble (dorado). Sus `puntos` ya vienen doblados. */
  doble: boolean;
  /** Fin del evento al que pertenece; lo hereda el que nace en su lugar. */
  hasta: string | null };

/** Siembra `cuantos` objetos en celdas ya pisadas dentro de la caja indicada.
 *  Devuelve cuántos se pudieron colocar: si la zona es pequeña o ya está llena
 *  de objetos, pueden ser menos de los pedidos, y eso no es un error. */
export async function sembrar(
  db: { query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }> },
  opciones: {
    cuantos: number;
    tipo: string;
    puntos: number;
    desde: Date;
    hasta: Date;
    /** Caja en celdas. Sin ella, cualquier celda del mapa. */
    caja?: { x0: number; x1: number; y0: number; y1: number };
    /** De dónde salen las candidatas:
     *   · 'calles'  — CUALQUIER calle de OpenStreetMap, la haya pisado alguien
     *                 o no. Es lo que hace que salgan por sitios nuevos.
     *   · 'pisadas' — solo calles por las que ya ha corrido alguien.
     *  Las dos garantizan que la calabaza cae sobre asfalto y se puede coger:
     *  soltarlas al azar por España dejaría el 99,99% en mitad de un campo. */
    fuente?: 'calles' | 'pisadas';
    /** A cuánto hay que quedarse de un objeto de OTRO tipo, en celdas.
     *
     *  Por defecto, lo mismo que de los del propio tipo. Los zombis usan mucho
     *  menos a propósito: un zombi pegado a una calabaza es el cebo, lo mejor
     *  que puede pasarte en una esquina. Y hace falta además por pura
     *  aritmética — el 4-oct se sembraron 65 calabazas en el barrio de Iban y
     *  NO cupo ni un zombi: con 300 m contra todo, las calabazas habían llenado
     *  la zona y los zombis, que van detrás, se quedaron sin sitio. Cero. */
    separacionAjena?: number;
    /** Qué porcentaje (0-100) de los sembrados vale el doble de puntos y queda
     *  marcado como `doble`. Se eligen al azar entre los que caben; con un
     *  porcentaje mayor que cero sale como mínimo uno si caben dos o más. */
    dobles?: number;
    /** Para el que nace en lugar de un doble: lleva la marca, y `puntos` son
     *  ya los suyos, así que NO se vuelven a doblar. Hasta el 24-dic-2026 se
     *  perdía la marca: valía 2, pero la app lo pintaba como uno normal. */
    heredaDoble?: boolean;
    /** Si se da, solo valen las celdas para las que diga que sí: la línea del
     *  término municipal de un reto (5-dic-2026). La caja es el RECTÁNGULO de
     *  OpenStreetMap, y el de Sant Cugat metía Rubí, Cerdanyola y Collserola. */
    dentro?: (x: number, y: number) => boolean;
  },
): Promise<{ x: number; y: number; doble: boolean }[]> {
  const { cuantos, tipo, puntos, desde, hasta, caja, fuente = 'calles' } = opciones;
  const pctDobles = Math.min(100, Math.max(0, Number(opciones.dobles) || 0));
  const sepAjena = opciones.separacionAjena ?? SEPARACION_CELDAS;
  if (cuantos <= 0) return [];

  // Candidatas en orden aleatorio. Se piden de más porque muchas se
  // descartarán por caer demasiado cerca de otro objeto.
  const filtro = caja
    ? `WHERE cell_x BETWEEN ${caja.x0} AND ${caja.x1} AND cell_y BETWEEN ${caja.y0} AND ${caja.y1}`
    : '';
  const pedir = (tabla: string) => db.query(
    `SELECT cell_x, cell_y FROM ${tabla} ${filtro} ORDER BY random() LIMIT $1`,
    // Con la línea del término se descartan las de fuera, así que se piden
    // más: en el rectángulo de Sant Cugat, 6 de cada 10 calles caen fuera.
    [cuantos * (opciones.dentro ? 100 : 25)],
  );
  // El respaldo va POR CAJA, no por tabla entera. Antes solo se miraba si la
  // tabla `calles` estaba vacía del todo, y eso dejaba fuera a quien corre en
  // una ciudad que no se descargó de OpenStreetMap: la consulta devolvía cero
  // candidatas y se sembraban CERO calabazas, en silencio.
  //
  // Medido el 16-oct-2026 antes de Halloween: de 26 zonas, DOS no tenían ni
  // una calle —Alcázar de San Juan (21raulnicolas, 28.042 celdas corridas) y
  // Girona (Clara)—, así que esas dos personas se habrían quedado sin evento
  // sin que nadie se enterara. Lo bueno es que quien corre por ahí ya ha
  // dejado sus propias celdas, y sobre esas sí se puede sembrar.
  let candidatas: any[] = [];
  let deDondeSalieron = fuente === 'pisadas' ? 'cells' : 'calles';
  const valen = (filas: any[]) => opciones.dentro
    ? filas.filter(c => opciones.dentro!(c.cell_x, c.cell_y)) : filas;
  candidatas = valen((await pedir(deDondeSalieron)).rows);
  if (candidatas.length === 0 && deDondeSalieron === 'calles') {
    deDondeSalieron = 'cells';
    candidatas = valen((await pedir('cells')).rows);
  }

  // Los que ya están puestos y siguen libres, para respetar la separación.
  // Separados por tipo: a los del propio tipo se les guarda la distancia
  // entera; a los de otro tipo, la que diga `separacionAjena`.
  const { rows: puestos } = await db.query(
    `SELECT cell_x, cell_y, tipo FROM objetos WHERE tomado_por IS NULL AND (hasta IS NULL OR hasta > NOW())`,
  );
  const mismos = puestos.filter((o: any) => o.tipo === tipo).map((o: any) => ({ x: o.cell_x, y: o.cell_y }));
  const ajenos = puestos.filter((o: any) => o.tipo !== tipo).map((o: any) => ({ x: o.cell_x, y: o.cell_y }));

  const nuevas: { x: number; y: number }[] = [];
  for (const c of candidatas) {
    if (nuevas.length >= cuantos) break;
    const x = c.cell_x, y = c.cell_y;
    const lejosDe = (sep: number) => (p: { x: number; y: number }) =>
      Math.abs(p.x - x) > sep || Math.abs(p.y - y) > sep;
    if (!mismos.every(lejosDe(SEPARACION_CELDAS))) continue;
    if (!ajenos.every(lejosDe(sepAjena))) continue;
    if (!nuevas.every(lejosDe(SEPARACION_CELDAS))) continue;
    nuevas.push({ x, y });
  }
  if (nuevas.length === 0) return [];

  // Los dobles, al azar entre los que han cabido (barajado de Fisher-Yates
  // sobre los índices, no un sort con random, que sale sesgado).
  const cuantosDobles = pctDobles > 0 && nuevas.length >= 2
    ? Math.max(1, Math.round(nuevas.length * pctDobles / 100)) : 0;
  const indices = nuevas.map((_, i) => i);
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  const sonDobles = new Set(indices.slice(0, cuantosDobles));
  const heredaDoble = opciones.heredaDoble === true;
  const conMarca = nuevas.map((n, i) => ({ ...n, doble: heredaDoble || sonDobles.has(i) }));

  await db.query(
    `INSERT INTO objetos (tipo, cell_x, cell_y, puntos, doble, desde, hasta)
     SELECT $1, x, y, CASE WHEN d AND NOT $8::bool THEN $2::int * 2 ELSE $2::int END, d, $3, $4
       FROM unnest($5::int[], $6::int[], $7::bool[]) AS t(x, y, d)`,
    [tipo, puntos, desde.toISOString(), hasta.toISOString(),
     conMarca.map(n => n.x), conMarca.map(n => n.y), conMarca.map(n => n.doble), heredaDoble],
  );
  return conMarca;
}

/** Un logo solo existe para quien se ha apuntado a su reto, y mientras el reto
 *  siga encendido. Vale para verlo en el mapa y para cogerlo: quien no se ha
 *  apuntado pasa por encima y no pasa nada. */
export const LOGO_ES_SUYO = (alias: string, usuario: string) =>
  `EXISTS (SELECT 1 FROM campana_apuntados a JOIN campanas c ON c.tipo = a.tipo
            WHERE a.tipo = ${alias}tipo AND a.user_id = ${usuario} AND c.modo <> 'no')`;

/** Los objetos libres que caen dentro de las celdas de una carrera, marcados
 *  como recogidos por ese corredor. Devuelve los que se ha llevado.
 *
 *  El `UPDATE ... WHERE tomado_por IS NULL` es lo que impide que dos carreras
 *  guardadas a la vez se lleven la misma calabaza: la segunda no encuentra
 *  nada que actualizar. */
export async function recoger(
  client: { query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }> },
  userId: string,
  /** Las celdas que ha PISADO. De aquí se coge todo, bueno y malo. */
  pisadas: { x: number; y: number }[],
  cuando: Date,
  /** Las que han quedado DENTRO de un cerco. De aquí solo se cogen CALABAZAS.
   *
   *  LA REGLA: el cerco te da las calabazas; los fantasmas hay que pisarlos.
   *
   *  Si rodeas una manzana, la calabaza de dentro es tuya: te has ganado el
   *  barrio. Pero los fantasmas no, y da igual lo que lleven dentro. Si los
   *  buenos entraran por el cerco y los malos no, cerrar un círculo grande
   *  sería recoger premios sin riesgo y se acabaría el truco o trato — que es
   *  justo de lo que va el juego: no sabes cuál te toca hasta que lo pisas. */
  cercadas: { x: number; y: number }[] = [],
  /** Si a este corredor le toca Halloween (calabazas, fantasmas y zombis). Los
   *  logos de campaña van aparte: los coge quien se ha apuntado a su reto. */
  conHalloween = true,
): Promise<Objeto[]> {
  const celdas = [...pisadas, ...cercadas];
  if (celdas.length === 0) return [];
  // Las de dentro del cerco solo valen si el objeto suma. Se marca con un
  // booleano por celda, en paralelo a las coordenadas.
  const soloSiSuma = [
    ...pisadas.map(() => false),
    ...cercadas.map(() => true),
  ];
  const { rows } = await client.query(
    `UPDATE objetos o
        SET tomado_por = $1, tomado_at = $4
      WHERE o.tomado_por IS NULL
        AND o.desde <= $4 AND (o.hasta IS NULL OR o.hasta > $4)
        AND ((o.tipo IN ('calabaza', 'fantasma', 'zombi') AND $6::boolean) OR ${LOGO_ES_SUYO('o.', '$1')})
        AND EXISTS (
          SELECT 1 FROM unnest($2::int[], $3::int[], $5::boolean[]) AS t(x, y, solo_suma)
           WHERE t.x = o.cell_x AND t.y = o.cell_y
             AND (NOT t.solo_suma OR o.tipo = 'calabaza'))
      RETURNING o.id, o.cell_x, o.cell_y, o.puntos, o.tipo, o.doble, o.hasta`,
    [userId, celdas.map(c => c.x), celdas.map(c => c.y), cuando.toISOString(), soloSiSuma, conHalloween],
  );
  // Los logos de las campañas se cogen pasando CERCA, no solo pisando su
  // cuadrado de 10 m. Con las calabazas pasaba que caían en mitad de la
  // calzada: para cogerlas había que cruzar por medio de la carretera, y la
  // gente corre por la acera (Iban, 1-nov). A dos cuadrados (20 m) cabe la
  // acera de enfrente. Los de Halloween se quedan como estaban: el truco o
  // trato de los fantasmas va de pisarlos, no de rozarlos.
  // Al revés que con las calabazas: primero los logos libres que caen en la
  // caja de la carrera (son pocos) y luego, para cada uno, si alguna celda
  // pisada le queda a dos cuadrados. Ensanchar la carrera entera serían
  // millones de celdas en una vuelta grande.
  let logos: any[] = [];
  if (pisadas.length > 0) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const c of pisadas) {
      if (c.x < x0) x0 = c.x; if (c.x > x1) x1 = c.x;
      if (c.y < y0) y0 = c.y; if (c.y > y1) y1 = c.y;
    }
    const { rows: libres } = await client.query(
      `SELECT id, cell_x, cell_y FROM objetos
        WHERE tomado_por IS NULL AND tipo NOT IN ('calabaza', 'fantasma', 'zombi')
          AND desde <= $5 AND (hasta IS NULL OR hasta > $5)
          AND cell_x BETWEEN $1 AND $2 AND cell_y BETWEEN $3 AND $4
          AND ${LOGO_ES_SUYO('objetos.', '$6')}`,
      [x0 - RADIO_LOGO, x1 + RADIO_LOGO, y0 - RADIO_LOGO, y1 + RADIO_LOGO, cuando.toISOString(), userId],
    );
    if (libres.length > 0) {
      const pisada = new Set(pisadas.map(c => `${c.x},${c.y}`));
      const cogidos = libres.filter((o: any) => {
        for (let dx = -RADIO_LOGO; dx <= RADIO_LOGO; dx++) {
          for (let dy = -RADIO_LOGO; dy <= RADIO_LOGO; dy++) {
            if (pisada.has(`${o.cell_x + dx},${o.cell_y + dy}`)) return true;
          }
        }
        return false;
      }).map((o: any) => o.id);
      if (cogidos.length > 0) {
        // Otra vez con `tomado_por IS NULL`: si otra carrera se lo ha llevado
        // entre medias, no se cuenta dos veces.
        ({ rows: logos } = await client.query(
          `UPDATE objetos SET tomado_por = $1, tomado_at = $3
            WHERE id = ANY($2::int[]) AND tomado_por IS NULL
            RETURNING id, cell_x, cell_y, puntos, tipo, doble, hasta`,
          [userId, cogidos, cuando.toISOString()],
        ));
      }
    }
  }
  return [...rows, ...logos].map((r: any) => ({
    id: r.id, x: r.cell_x, y: r.cell_y, puntos: r.puntos, tipo: r.tipo, doble: r.doble,
    hasta: r.hasta ? new Date(r.hasta).toISOString() : null,
  }));
}

/** Los FANTASMAS: truco o trato, y van pegados a las calabazas.
 *
 *  La gracia está en que no sabes cuál te toca. Cada uno lleva dentro, desde
 *  que se siembra, una de tres cosas —nada, −1.000 o +500— y todos se ven
 *  iguales en el mapa. Se decide al sembrar y no al pisarlo: para quien juega
 *  es exactamente lo mismo, y así no hay ningún sorteo que alguien pueda
 *  repetir hasta que le salga bien.
 *
 *  Y se colocan en las calles de alrededor de una calabaza, a tiro de piedra.
 *  Eso es lo que convierte cada calabaza en una apuesta: la ves, está a 100 m,
 *  y entre tú y ella hay dos o tres fantasmas. Sueltos por la ciudad no
 *  pintarían nada.
 */
export async function sembrarFantasmas(
  db: { query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }> },
  opciones: {
    /** Las calabazas recién sembradas, que son el ancla. */
    calabazas: { x: number; y: number }[];
    desde: Date; hasta: Date;
    /** Lo que puede tocarte, con el mismo peso cada uno. */
    premios?: number[];
    fuente?: 'calles' | 'pisadas';
  },
): Promise<number> {
  const { calabazas, desde, hasta, premios = [0, -1000, 500], fuente = 'calles' } = opciones;
  if (calabazas.length === 0) return 0;

  /** Entre 80 y 250 m de su calabaza: la calle de al lado, no la otra punta. */
  const CERCA_MIN = 8, CERCA_MAX = 25;
  /** Entre fantasmas, 50 m: que no salgan amontonados en la misma esquina. */
  const ENTRE_ELLOS = 5;

  // Las calles de toda la zona de golpe: una consulta en vez de una por calabaza.
  const x0 = Math.min(...calabazas.map(c => c.x)) - CERCA_MAX;
  const x1 = Math.max(...calabazas.map(c => c.x)) + CERCA_MAX;
  const y0 = Math.min(...calabazas.map(c => c.y)) - CERCA_MAX;
  const y1 = Math.max(...calabazas.map(c => c.y)) + CERCA_MAX;
  const pedirCerca = (tabla: string) => db.query(
    `SELECT cell_x x, cell_y y FROM ${tabla}
      WHERE cell_x BETWEEN $1 AND $2 AND cell_y BETWEEN $3 AND $4`,
    [x0, x1, y0, y1]);
  // Mismo respaldo por caja que en `sembrar`: si en esta zona no hay calles
  // descargadas, los fantasmas salen sobre lo ya pisado. Sin esto, una ciudad
  // sin mapa de calles tendría calabazas (por el respaldo de arriba) y CERO
  // fantasmas, que es justo lo que le quita la gracia — la calabaza deja de
  // ser una apuesta.
  let candidatas: any[] = [];
  ({ rows: candidatas } = await pedirCerca(fuente === 'pisadas' ? 'cells' : 'calles'));
  if (candidatas.length === 0 && fuente !== 'pisadas') {
    ({ rows: candidatas } = await pedirCerca('cells'));
  }
  const { rows: puestos } = await db.query(
    `SELECT cell_x x, cell_y y FROM objetos WHERE tomado_por IS NULL AND (hasta IS NULL OR hasta > NOW())`);

  const ocupadas = puestos.map((o: any) => ({ x: o.x, y: o.y }));
  const nuevos: { x: number; y: number; puntos: number }[] = [];
  for (const cal of calabazas) {
    const cuantos = 2 + Math.floor(Math.random() * 2);          // 2 o 3
    const cerca = candidatas.filter((c: any) => {
      const d = Math.max(Math.abs(c.x - cal.x), Math.abs(c.y - cal.y));
      return d >= CERCA_MIN && d <= CERCA_MAX;
    }).sort(() => Math.random() - 0.5);
    let puestos_aqui = 0;
    for (const c of cerca) {
      if (puestos_aqui >= cuantos) break;
      const lejos = (p: { x: number; y: number }) =>
        Math.abs(p.x - c.x) > ENTRE_ELLOS || Math.abs(p.y - c.y) > ENTRE_ELLOS;
      if (!ocupadas.every(lejos) || !nuevos.every(lejos)) continue;
      nuevos.push({ x: c.x, y: c.y, puntos: premios[Math.floor(Math.random() * premios.length)] });
      puestos_aqui++;
    }
  }
  if (nuevos.length === 0) return 0;

  await db.query(
    `INSERT INTO objetos (tipo, cell_x, cell_y, puntos, desde, hasta)
     SELECT 'fantasma', x, y, p, $4, $5 FROM unnest($1::int[], $2::int[], $3::int[]) AS t(x, y, p)`,
    [nuevos.map(n => n.x), nuevos.map(n => n.y), nuevos.map(n => n.puntos),
     desde.toISOString(), hasta.toISOString()]);
  return nuevos.length;
}
