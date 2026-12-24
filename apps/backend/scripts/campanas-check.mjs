/**
 * Comprobación de las campañas de marca (§9-quinquies del CLAUDE.md).
 *
 *   npm run test:campanas
 *
 * Levanta un Postgres de mentira EN MEMORIA (PGlite, solo en desarrollo: el
 * Dockerfile instala sin devDependencies) y le pasa las consultas TAL CUAL
 * están en src/routes/index.ts y la recogida de src/services/objetos.ts. No
 * toca ninguna base de datos de verdad.
 *
 * Cada caso es una regla del juego. Si uno falla, o alguien deja de ver un
 * reto encendido, o alguien coge un logo sin haberse apuntado, o los logos
 * dejan de cogerse al apagar Halloween (que es justo lo que pasaba hasta el
 * 6-nov-2026), o un reto terminado vuelve a parecer en marcha (12-nov-2026).
 * No se sube nada con esto en rojo.
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const raiz = dirname(dirname(fileURLToPath(import.meta.url)));
const { recoger } = await import(join(raiz, 'dist/services/objetos.js'));
const fuente = readFileSync(join(raiz, 'src/routes/index.ts'), 'utf8');
const dist = readFileSync(join(raiz, 'dist/routes/index.js'), 'utf8');

let fallos = 0;
function comprueba(nombre, ok, detalle) {
  if (!ok) fallos++;
  console.log(`${ok ? '✔' : '✘'} ${nombre}${detalle ? ` — ${detalle}` : ''}`);
}

/** Una función suelta del JS compilado, tal cual la ejecuta el servidor. */
function sacar(nombre) {
  const i = dist.indexOf(`function ${nombre}(`);
  if (i < 0) throw new Error('No encuentro ' + nombre + ' en dist/routes/index.js');
  return dist.slice(i, dist.indexOf('\n}\n', i) + 2);
}
/** Lo mismo para las que hablan con la base de datos (`async function`). */
function sacarAsync(nombre) {
  const i = dist.indexOf(`async function ${nombre}(`);
  if (i < 0) throw new Error('No encuentro ' + nombre + ' en dist/routes/index.js');
  return dist.slice(i, dist.indexOf('\n}\n', i) + 2);
}
/** Una consulta SQL del código, entre su primer acento grave y el último. */
function consulta(desde, empieza, acaba) {
  const i = fuente.indexOf(desde);
  if (i < 0) throw new Error('No encuentro ' + desde);
  const a = fuente.indexOf(empieza, i) + 1;
  return fuente.slice(a, fuente.indexOf(acaba, a) + acaba.length - 1);
}
const iniC = dist.indexOf('const CELL_SIZE_M');
const constantes = dist.slice(iniC, dist.indexOf('\n', dist.indexOf('const CELL_LNG_DEG')) + 1);
const coordToCell = new Function(constantes + sacar('coordToCell') + '; return coordToCell;')();
const ajusteLeToca = new Function(sacar('ajusteLeToca') + '; return ajusteLeToca;')();
const { cajasDeCampana, cajaDeCampana } = new Function('coordToCell',
  sacar('cajasDeCampana') + sacar('cajaDeCampana') + '; return { cajasDeCampana, cajaDeCampana };')(coordToCell);

// ── El interruptor de prueba, con uno o con varios ──
comprueba('prueba de uno: le toca a él', ajusteLeToca('prueba:Ibanto', 'ibanto'));
comprueba('prueba de varios: le toca al cliente', ajusteLeToca('prueba:Ibanto,TiendaPepe', 'TiendaPepe'));
comprueba('prueba de varios: no le toca a otro', !ajusteLeToca('prueba:Ibanto,TiendaPepe', 'KarolK'));
comprueba('encendida: le toca a todos', ajusteLeToca('si', 'KarolK'));
comprueba('apagada: no le toca a nadie', !ajusteLeToca('no', 'Ibanto'));
// Grupos (19-nov-2026): «prueba:Ibanto,grupo:Probadores».
comprueba('prueba con grupo: le toca a quien está en el grupo',
  ajusteLeToca('prueba:Ibanto,grupo:Probadores', 'KarolK', ['probadores']));
comprueba('prueba con grupo: no le toca a quien no está', !ajusteLeToca('prueba:Ibanto,grupo:Probadores', 'KarolK', ['Otros']));
comprueba('prueba con grupo: el nombre suelto sigue valiendo', ajusteLeToca('prueba:Ibanto,grupo:Probadores', 'Ibanto'));
comprueba('un corredor que se llama como un grupo no entra por el grupo',
  !ajusteLeToca('prueba:grupo:Probadores', 'Probadores'));
const quienesPrueban = new Function(sacar('quienesPrueban') + '; return quienesPrueban;')();
comprueba('el panel lee «Ibanto, grupo Probadores»',
  quienesPrueban('prueba:Ibanto,grupo:Probadores') === 'Ibanto, grupo Probadores' && quienesPrueban('si') === '');

// ── Las zonas de la campaña ──
const bcn = { sur: 41.317, norte: 41.468, oeste: 2.052, este: 2.228 };
const bdn = { sur: 41.43, norte: 41.49, oeste: 2.22, este: 2.30 };
const vieja = { tipo: 'vieja', ciudad: 'Málaga', lugar: 'Málaga…', limites: bcn };
const nueva = { tipo: 'tienda', ciudad: 'Barcelona, Badalona', lugar: 'x', limites: bcn,
  zonas: [{ ciudad: 'Barcelona', lugar: 'x', limites: bcn }, { ciudad: 'Badalona', lugar: 'y', limites: bdn }] };
comprueba('campaña de antes (sin zonas): una caja', cajasDeCampana(vieja).length === 1);
comprueba('campaña con dos ciudades: dos cajas', cajasDeCampana(nueva).length === 2);
const enBadalona = coordToCell(41.47, 2.29);
comprueba('un logo cogido en Badalona renace en Badalona',
  JSON.stringify(cajaDeCampana(nueva, enBadalona.x, enBadalona.y)) === JSON.stringify(cajasDeCampana(nueva)[1].caja));
comprueba('sin campaña: nada', cajaDeCampana(null, 0, 0) === null);

// ── La base de datos ──
const db = new PGlite();
await db.exec(`
  CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), display_name TEXT, email TEXT, city TEXT);
  CREATE TABLE campanas (tipo TEXT PRIMARY KEY, datos JSONB NOT NULL, modo TEXT NOT NULL DEFAULT 'no',
    creada_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  CREATE TABLE campana_apuntados (tipo TEXT NOT NULL REFERENCES campanas(tipo) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, apuntado_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tipo, user_id));
  CREATE TABLE objetos (id SERIAL PRIMARY KEY, tipo TEXT NOT NULL DEFAULT 'calabaza', cell_x INTEGER NOT NULL,
    cell_y INTEGER NOT NULL, puntos INTEGER NOT NULL DEFAULT 200, desde TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    hasta TIMESTAMPTZ, tomado_por UUID REFERENCES users(id) ON DELETE SET NULL, tomado_at TIMESTAMPTZ,
    creado_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), doble BOOLEAN NOT NULL DEFAULT FALSE);
  CREATE TABLE grupos_corredores (grupo TEXT NOT NULL, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    metido_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (grupo, user_id));
`);
// La función de comparar ciudades, la misma que crea el servidor al arrancar.
const iniF = fuente.indexOf('CREATE OR REPLACE FUNCTION corrr_ciudad');
await db.exec(fuente.slice(iniF, fuente.indexOf('$f$`', iniF) + 3));

const alta = async (nombre, ciudad) => (await db.query(
  'INSERT INTO users (display_name, email, city) VALUES ($1, $2, $3) RETURNING id',
  [nombre, nombre + '@x.es', ciudad])).rows[0].id;
const iban = await alta('Ibanto', 'Barcelona');
const karol = await alta('KarolK', 'Badalona');
const sevi = await alta('Sevillano', 'Sevilla');
const malaga = await alta('Malagueño', 'malaga');
await db.query(`INSERT INTO campanas (tipo, datos, modo) VALUES ('tienda', $1, 'si'), ('vieja', $2, 'si')`,
  [JSON.stringify(nueva), JSON.stringify(vieja)]);

// retosPara: ¿de quién es cada reto?
const sqlRetos = consulta('async function retosPara', '`SELECT c.datos, c.modo,', 'ORDER BY c.creada_at DESC`');
const deAqui = async (id, ciudad, tipo) =>
  (await db.query(sqlRetos, [id, ciudad])).rows.find(r => r.datos.tipo === tipo)?.de_aqui;
// Desde el 12-nov-2026 el reto lo ve todo el mundo; «de aquí» solo lo ordena.
comprueba('reto de dos ciudades: es de la ciudad de uno de Badalona', await deAqui(karol, 'Badalona', 'tienda') === true);
comprueba('reto de dos ciudades: es de la ciudad de uno de Barcelona', await deAqui(iban, 'Barcelona', 'tienda') === true);
comprueba('reto de dos ciudades: NO es de la ciudad de uno de Sevilla', await deAqui(sevi, 'Sevilla', 'tienda') === false);
comprueba('campaña de antes: es de la ciudad de uno de «malaga» sin tilde', await deAqui(malaga, 'malaga', 'vieja') === true);
comprueba('campaña de antes: NO es de la ciudad de uno de Sevilla', await deAqui(sevi, 'Sevilla', 'vieja') === false);

// /runs: ¿tiene retos a los que apuntarse la recogida?
const sqlTiene = consulta("let tieneRetos = false", '`SELECT 1 FROM campana_apuntados', "c.modo <> 'no' LIMIT 1`");
await db.query(`INSERT INTO campana_apuntados (tipo, user_id) VALUES ('tienda', $1)`, [karol]);
comprueba('apuntada a un reto encendido: tiene retos', (await db.query(sqlTiene, [karol])).rows.length === 1);
comprueba('sin apuntarse: no tiene retos', (await db.query(sqlTiene, [sevi])).rows.length === 0);

// La recogida con Halloween APAGADO: el logo sí, la calabaza no.
const futuro = new Date(Date.now() + 86400000).toISOString();
const antes = new Date(Date.now() - 3600000).toISOString();
await db.query(`INSERT INTO objetos (tipo, cell_x, cell_y, puntos, desde, hasta) VALUES
  ('tienda', 100, 100, 200, $1, $2), ('calabaza', 100, 100, 200, $1, $2), ('tienda', 202, 200, 1000, $1, $2)`,
  [antes, futuro]);
const ahora = new Date();
let r = await recoger(db, karol, [{ x: 100, y: 100 }, { x: 200, y: 200 }], ahora, [], false);
comprueba('Halloween apagado: coge sus dos logos (uno pisado y otro a 20 m)',
  r.filter(o => o.tipo === 'tienda').length === 2, r.map(o => `${o.tipo} ${o.puntos}`).join(', '));
comprueba('Halloween apagado: la calabaza NO se coge', !r.some(o => o.tipo === 'calabaza'));
r = await recoger(db, karol, [{ x: 100, y: 100 }], ahora, [], true);
comprueba('Halloween encendido: la calabaza sí', r.some(o => o.tipo === 'calabaza'));
await db.query(`INSERT INTO objetos (tipo, cell_x, cell_y, puntos, desde, hasta) VALUES ('tienda', 300, 300, 200, $1, $2)`,
  [antes, futuro]);
r = await recoger(db, sevi, [{ x: 300, y: 300 }], ahora, [], false);
comprueba('sin apuntarse: el logo no se coge', r.length === 0);

// /admin/campanas: el «Hasta» de los logos que quedan, para proponerlo al sembrar más.
const sqlPanel = consulta("app.get('/admin/campanas'", '`SELECT c.datos', 'ORDER BY c.creada_at DESC`');
const t = (await db.query(sqlPanel)).rows.find(f => f.datos.tipo === 'tienda');
comprueba('el panel recibe el «Hasta» de los logos puestos',
  t.hasta && new Date(t.hasta).toISOString() === futuro, String(t.hasta));
comprueba('y cuenta bien libres y cogidos', t.libres === 1 && t.cogidos === 2, `libres ${t.libres}, cogidos ${t.cogidos}`);

// ── Retos de todas las ciudades y retos terminados (12-nov-2026) ──
// Las funciones del servidor TAL CUAL, hablando con este Postgres de mentira.
const lineaEvento = dist.slice(dist.indexOf('const DE_ESTE_EVENTO'), dist.indexOf('\n', dist.indexOf('const DE_ESTE_EVENTO')) + 1);
const { retosPara, clasificacionDe, retoTerminado, cuantosGanan, retoParaAppDeAntes } = new Function('db', 'ajusteLeToca',
  lineaEvento + sacar('cuantosGanan') + sacar('retoParaAppDeAntes') + sacarAsync('clasificacionDe')
  + sacarAsync('retoTerminado') + sacarAsync('retosPara')
  + '; return { retosPara, clasificacionDe, retoTerminado, cuantosGanan, retoParaAppDeAntes };')(db, ajusteLeToca);

const ana = await alta('Ana', 'Sevilla');
const hace = (horas) => new Date(Date.now() - horas * 3600000).toISOString();
await db.query(`INSERT INTO campanas (tipo, datos, modo, creada_at) VALUES
  ('acabado', $1, 'si', NOW() - INTERVAL '3 days'), ('desierto', $2, 'si', NOW() - INTERVAL '4 days'),
  ('oculto', $3, 'no', NOW()), ('enprueba', $4, 'prueba:Ibanto', NOW() - INTERVAL '5 days')`,
  [JSON.stringify({ tipo: 'acabado', nombre: 'Acabado', ciudad: 'Sevilla', fechas: 'DEL 1 AL 7', texto: 'Cómo va', ganan: 2 }),
   JSON.stringify({ tipo: 'desierto', nombre: 'Desierto', ciudad: 'Barcelona', fechas: '', texto: 'Cómo va' }),
   JSON.stringify({ tipo: 'oculto', nombre: 'Oculto', ciudad: 'Barcelona' }),
   JSON.stringify({ tipo: 'enprueba', nombre: 'En prueba', ciudad: 'Sevilla' })]);
// «acabado»: sus logos caducaron hace una hora. Ibanto y KarolK empatan a 3,
// pero Ibanto llegó antes; Ana cogió 1; Sevillano cogió 5 SIN apuntarse.
const cogido = (tipo, quien, cuando, hasta) => db.query(
  `INSERT INTO objetos (tipo, cell_x, cell_y, puntos, desde, hasta, tomado_por, tomado_at)
   VALUES ($1, 1, 1, 1, $4, $5, $2, $3)`, [tipo, quien, cuando, hace(200), hasta]);
const finAcabado = hace(1);
for (const h of [50, 40, 30]) await cogido('acabado', iban, hace(h), finAcabado);
for (const h of [45, 35, 20]) await cogido('acabado', karol, hace(h), finAcabado);
await cogido('acabado', ana, hace(25), finAcabado);
for (const h of [60, 59, 58, 57, 56]) await cogido('acabado', sevi, hace(h), finAcabado);
await db.query(`INSERT INTO campana_apuntados (tipo, user_id) VALUES ('acabado', $1), ('acabado', $2), ('acabado', $3)`,
  [iban, karol, ana]);
// «desierto»: caducó y nadie cogió nada. Y unas calabazas viejas, que no son un reto.
await db.query(`INSERT INTO objetos (tipo, cell_x, cell_y, puntos, desde, hasta) VALUES
  ('desierto', 5, 5, 200, $1, $2), ('calabaza', 900, 900, 200, $1, $2)`, [hace(200), hace(2)]);

const deSevi = await retosPara(sevi, true);
const deIban = await retosPara(iban, true);
const el = (lista, tipo) => lista.find(x => x.tipo === tipo);
comprueba('uno de Sevilla ve el reto de Barcelona y Badalona', !!el(deSevi, 'tienda') && el(deSevi, 'tienda').deAqui === false);
comprueba('y el suyo le sale marcado como de su ciudad', el(deSevi, 'acabado')?.deAqui === true);
comprueba('el apagado no lo ve nadie', !el(deSevi, 'oculto') && !el(deIban, 'oculto'));
comprueba('el que está en prueba solo lo ve quien lo prueba', !el(deSevi, 'enprueba') && !!el(deIban, 'enprueba'));
comprueba('no viajan los límites de la ciudad', !('limites' in el(deSevi, 'tienda')) && !('zonas' in el(deSevi, 'tienda')));
comprueba('en marcha delante (los de su ciudad primero) y terminados al final',
  deIban.map(x => x.tipo).join(',') === 'tienda,vieja,enprueba,desierto,acabado', deIban.map(x => x.tipo).join(','));
comprueba('con logos sin caducar: en marcha y sin ganadores', el(deIban, 'tienda').finalizado === false && !el(deIban, 'tienda').ganadores);
comprueba('sin logos sembrados: ni terminado ni fecha de fin', el(deIban, 'vieja').finalizado === false && el(deIban, 'vieja').hasta === null);
const acabado = el(deIban, 'acabado');
comprueba('logos caducados: terminado, con su fecha de fin', acabado.finalizado === true && acabado.hasta === finAcabado, acabado.hasta);
comprueba('ganan los que diga el panel (2), en orden, y el empate es para quien llegó antes',
  acabado.ganadores.map(g => g.name).join(',') === 'Ibanto,KarolK', acabado.ganadores.map(g => `${g.name} ${g.cuantos}`).join(', '));
comprueba('el ganador se reconoce a sí mismo', acabado.ganadores[0].mine === true && acabado.ganadores[1].mine === false
  && el(deSevi, 'acabado').ganadores.every(g => !g.mine));
comprueba('quien no se apuntó no gana aunque cogiera más', !(await clasificacionDe('acabado', 20)).some(g => g.display_name === 'Sevillano'));
comprueba('la clasificación final entera: Ibanto, KarolK, Ana',
  (await clasificacionDe('acabado', 20)).map(g => `${g.display_name} ${g.cuantos}`).join(', ') === 'Ibanto 3, KarolK 3, Ana 1');
const desierto = el(deIban, 'desierto');
comprueba('terminado sin que nadie cogiera nada: sin ganadores', desierto.finalizado === true && desierto.ganadores.length === 0);
comprueba('sin nada escrito en el panel ganan 3', desierto.ganan === 3 && acabado.ganan === 2);
comprueba('cuántos ganan: ni cero, ni letras, ni más de veinte',
  cuantosGanan({ ganan: '1' }) === 1 && cuantosGanan({ ganan: 0 }) === 3 && cuantosGanan({ ganan: 'x' }) === 3
  && cuantosGanan({ ganan: 99 }) === 20 && cuantosGanan(null) === 3);
comprueba('retoTerminado: el acabado sí, el que sigue no, y las calabazas viejas no son un reto',
  await retoTerminado('acabado') === true && await retoTerminado('tienda') === false
  && await retoTerminado('vieja') === false && await retoTerminado('calabaza') === false);

// Lo que reciben las apps de hasta la 1.11.16, que no saben de retos terminados.
const viejoAcabado = retoParaAppDeAntes(acabado);
comprueba('app de antes: el terminado lleva FINALIZADO delante de las fechas', viejoAcabado.fechas === 'FINALIZADO · SEVILLA · DEL 1 AL 7', viejoAcabado.fechas);
comprueba('app de antes: los ganadores van en el texto',
  viejoAcabado.texto === 'Este reto ha terminado. Ya no se puede apuntar nadie.\n\nGANADORES\n1.º Ibanto · 3 puntos\n2.º KarolK · 3 puntos',
  JSON.stringify(viejoAcabado.texto));
comprueba('app de antes: al de esa ciudad no se le repite la ciudad', retoParaAppDeAntes(el(deSevi, 'acabado')).fechas === 'FINALIZADO · DEL 1 AL 7');
const viejoDesierto = retoParaAppDeAntes(desierto);
comprueba('app de antes: terminado sin ganadores, y lo dice', viejoDesierto.fechas === 'FINALIZADO' && /sin ganadores/.test(viejoDesierto.texto), viejoDesierto.fechas);
comprueba('app de antes: un reto en marcha de su ciudad va tal cual', retoParaAppDeAntes(el(deIban, 'tienda')) === el(deIban, 'tienda'));
comprueba('app de antes: un reto en marcha de otra ciudad dice dónde es',
  retoParaAppDeAntes(el(deSevi, 'tienda')).fechas === 'BARCELONA, BADALONA' && retoParaAppDeAntes(el(deSevi, 'tienda')).texto === el(deSevi, 'tienda').texto);

// Sembrar más logos con otra fecha en un reto terminado lo vuelve a poner en marcha.
await db.query(`INSERT INTO objetos (tipo, cell_x, cell_y, puntos, desde, hasta) VALUES ('acabado', 7, 7, 200, $1, $2)`, [antes, futuro]);
comprueba('si se vuelve a sembrar con otra fecha, vuelve a estar en marcha y de cero',
  el(await retosPara(iban, true), 'acabado').finalizado === false && await retoTerminado('acabado') === false
  && (await clasificacionDe('acabado', 20)).length === 0);

// A los 7 días de terminar, el reto deja de salir en la app (Iban, 18-nov-2026).
await db.query(`INSERT INTO campanas (tipo, datos, modo) VALUES ('hace6', $1, 'si'), ('hace8', $2, 'si')`,
  [JSON.stringify({ tipo: 'hace6', nombre: 'Hace 6 días', ciudad: 'Sevilla' }),
   JSON.stringify({ tipo: 'hace8', nombre: 'Hace 8 días', ciudad: 'Sevilla' })]);
await db.query(`INSERT INTO objetos (tipo, cell_x, cell_y, puntos, desde, hasta) VALUES
  ('hace6', 8, 8, 1, $1, $2), ('hace8', 9, 9, 1, $1, $3)`, [hace(24 * 30), hace(24 * 6), hace(24 * 8)]);
const deAna = await retosPara(ana, true);
comprueba('terminado hace 6 días: sigue en Finalizados', el(deAna, 'hace6')?.finalizado === true);
comprueba('terminado hace 8 días: ya no sale', !el(deAna, 'hace8'), deAna.map(x => x.tipo).join(','));
comprueba('y la app de antes tampoco lo recibe', !(deAna.map(retoParaAppDeAntes).some(x => x.tipo === 'hace8')));
comprueba('pero sigue terminado (nadie se borra de él)', await retoTerminado('hace8') === true);
comprueba('un reto sin logos sembrados sigue saliendo', !!el(deAna, 'vieja') && !!el(deAna, 'tienda'));

// ── Logos fijos, delante de la tienda (Iban, 18-nov-2026) ──
const { esLogoFijo, plantarFijos, renacerLogoFijo, sitioDeDireccion } = new Function(
  sacar('esLogoFijo') + sacarAsync('plantarFijos') + sacarAsync('renacerLogoFijo') + sacarAsync('sitioDeDireccion')
  + '; return { esLogoFijo, plantarFijos, renacerLogoFijo, sitioDeDireccion };')();
const pto = await sitioDeDireccion('41.39169, 2.16478');
comprueba('un punto de Google Maps vale tal cual', pto?.lat === 41.39169 && pto?.lon === 2.16478, JSON.stringify(pto));
comprueba('y uno al revés (fuera de España), no', await sitioDeDireccion('2.16478, 41.39169') === null);
const fijo = { direccion: 'Calle Mayor 1', lugar: 'x', lat: 0, lon: 0, x: 5000, y: 5000 };
comprueba('esLogoFijo: su casilla sí, la de al lado no',
  esLogoFijo({ fijos: [fijo] }, 5000, 5000) && !esLogoFijo({ fijos: [fijo] }, 5000, 5001) && !esLogoFijo(null, 5000, 5000));
const enUnaSemana = new Date(Date.now() + 7 * 86400000);
const haceUnMinuto = new Date(Date.now() - 60000);
comprueba('se planta en su casilla', await plantarFijos(db, 'tienda', [fijo], haceUnMinuto, enUnaSemana, 1, false) === 1);
comprueba('guardar otra vez la campaña no lo repite', await plantarFijos(db, 'tienda', [fijo], haceUnMinuto, enUnaSemana, 1, false) === 0);
const otraTanda = new Date(Date.now() + 9 * 86400000);
await plantarFijos(db, 'tienda', [fijo], haceUnMinuto, otraTanda, 1, true);
const libresAhi = async () => (await db.query(
  `SELECT hasta FROM objetos WHERE tipo = 'tienda' AND cell_x = 5000 AND cell_y = 5000 AND tomado_por IS NULL`)).rows;
const ahi = await libresAhi();
comprueba('al sembrar otra tanda, el fijo pasa a su fecha y no se duplica',
  ahi.length === 1 && new Date(ahi[0].hasta).getTime() === otraTanda.getTime(), `${ahi.length} libres`);

// Se coge como cualquier logo: desaparece para todos y a los 5 minutos vuelve
// a SU casilla. Sin tope por persona (Iban: «cada persona puede coger tantos
// logos como quiera al día»).
let cogidos = await recoger(db, karol, [{ x: 5000, y: 5002 }], new Date(), [], false);
comprueba('el fijo se coge pasando por delante (a 20 m)', cogidos.some(o => o.x === 5000 && o.y === 5000));
const aLaVista = async () => (await db.query(
  `SELECT 1 FROM objetos WHERE tipo = 'tienda' AND cell_x = 5000 AND cell_y = 5000 AND tomado_por IS NULL
      AND desde <= NOW()`)).rows.length;
comprueba('una vez cogido, desaparece para todos', await aLaVista() === 0);
await renacerLogoFijo(db, { tipo: 'tienda', x: 5000, y: 5000, puntos: 1 }, otraTanda, 5 * 60000);
const { rows: [vuelve] } = await db.query(
  `SELECT cell_x, cell_y, desde, hasta FROM objetos WHERE tipo = 'tienda' AND tomado_por IS NULL AND desde > NOW()`);
const minutos = (new Date(vuelve.desde).getTime() - Date.now()) / 60000;
comprueba('renace en SU casilla, a los 5 minutos y con la fecha de fin de su tanda',
  vuelve.cell_x === 5000 && vuelve.cell_y === 5000 && minutos > 4.9 && minutos <= 5
  && new Date(vuelve.hasta).getTime() === otraTanda.getTime(), `${vuelve.cell_x},${vuelve.cell_y} en ${minutos.toFixed(2)} min`);
comprueba('y mientras tanto no lo ve nadie', await aLaVista() === 0);
await db.query(`UPDATE objetos SET desde = NOW() - INTERVAL '1 second'
                 WHERE tipo = 'tienda' AND cell_x = 5000 AND cell_y = 5000 AND tomado_por IS NULL`);
cogidos = await recoger(db, karol, [{ x: 5000, y: 5000 }], new Date(), [], false);
comprueba('pasados los 5 minutos, quien ya lo cogió lo puede volver a coger', cogidos.length === 1);

// ── Retos de prueba abiertos a un grupo (19-nov-2026) ──
// Iban: «si he de meter a alguien más en el reto de prueba una vez empezado,
// solo con meterlo en el grupo basta».
await db.query(`INSERT INTO campanas (tipo, datos, modo) VALUES ('grupal', $1, 'prueba:Ibanto,grupo:Probadores')`,
  [JSON.stringify({ tipo: 'grupal', nombre: 'Grupal', ciudad: 'Barcelona' })]);
const veGrupal = async (quien) => !!el(await retosPara(quien), 'grupal');
comprueba('reto de un grupo: quien no está en el grupo no lo ve', !(await veGrupal(karol)));
comprueba('reto de un grupo: el nombre escrito aparte lo sigue viendo', await veGrupal(iban));
await db.query(`INSERT INTO grupos_corredores (grupo, user_id) VALUES ('Probadores', $1)`, [karol]);
comprueba('meterla en el grupo basta: lo ve sin tocar el reto', await veGrupal(karol));
comprueba('y los de otro grupo siguen sin verlo', !(await veGrupal(ana)));
await db.query(`DELETE FROM grupos_corredores WHERE grupo = 'Probadores' AND user_id = $1`, [karol]);
comprueba('al sacarla del grupo deja de verlo', !(await veGrupal(karol)));

// ── Gana quien más PUNTOS tiene: el logo doble cuenta 2 (5-dic-2026) ──
// Hasta ese día se ordenaba por logos y el doble no servía para ganar, aunque
// las bases y la ficha del reto dicen «gana quien más puntos tenga».
{
  await db.query(`INSERT INTO campanas (tipo, datos, modo) VALUES ('condobles', $1, 'si')`,
    [JSON.stringify({ tipo: 'condobles', nombre: 'Con dobles', ciudad: 'Sevilla' })]);
  const fin = new Date(Date.now() + 864e5).toISOString();
  const coge = (quien, puntos, horas) => db.query(
    `INSERT INTO objetos (tipo, cell_x, cell_y, puntos, desde, hasta, tomado_por, tomado_at)
     VALUES ('condobles', 1, 1, $1, $2, $3, $4, $5)`, [puntos, hace(200), fin, quien, hace(horas)]);
  await coge(ana, 2, 30); await coge(ana, 2, 29);                      // 2 logos dobles: 4 puntos
  await coge(karol, 1, 28); await coge(karol, 1, 27); await coge(karol, 1, 20); // 3 normales: 3 puntos
  await coge(iban, 2, 26); await coge(iban, 1, 10);                    // 1 doble + 1 normal: 3 puntos, más tarde
  await db.query(`INSERT INTO campana_apuntados (tipo, user_id) VALUES ('condobles', $1), ('condobles', $2), ('condobles', $3)`,
    [ana, karol, iban]);
  const tabla = await clasificacionDe('condobles', 20);
  comprueba('con dobles gana quien más puntos tiene, aunque tenga menos logos',
    tabla.map(g => `${g.display_name} ${g.cuantos}`).join(', ') === 'Ana 4, KarolK 3, Ibanto 3',
    tabla.map(g => `${g.display_name} ${g.cuantos}p/${g.logos}l`).join(', '));
  comprueba('empate a puntos: gana quien llegó antes, no quien tiene más logos', tabla[1].display_name === 'KarolK');
  comprueba('y los logos siguen ahí aparte', tabla[0].logos === 2 && tabla[1].logos === 3);
}

// ── La línea del término municipal (5-dic-2026) ──
// La zona de un reto era el RECTÁNGULO de OpenStreetMap: el de Sant Cugat
// metía Rubí, Cerdanyola y Collserola, y 402 de 641 logos cayeron fuera.
// Con `poligono`, la siembra y el renacer solo usan calles de dentro.
{
  const iniCel = dist.indexOf('function cellToCoord(');
  const cellToCoord = new Function(constantes + dist.slice(iniCel, dist.indexOf('\n}\n', iniCel) + 2) + '; return cellToCoord;')();
  const { dentroDePoligono, filtroDeZona, zonaDeCampana } = new Function('cellToCoord', 'coordToCell',
    sacar('cajasDeCampana') + sacar('dentroDePoligono') + sacar('filtroDeZona') + sacar('zonaDeCampana')
    + '; return { dentroDePoligono, filtroDeZona, zonaDeCampana };')(cellToCoord, coordToCell);
  // Un triángulo dentro de la caja de Barcelona: la mitad de abajo a la izquierda.
  const tri = [[[2.052, 41.317], [2.228, 41.317], [2.052, 41.468], [2.052, 41.317]]];
  const dentroTri = coordToCell(41.33, 2.07), fueraTri = coordToCell(41.45, 2.21);
  comprueba('línea: una celda de dentro, dentro', dentroDePoligono(tri, dentroTri.x, dentroTri.y));
  comprueba('línea: una del rectángulo pero fuera de la línea, fuera', !dentroDePoligono(tri, fueraTri.x, fueraTri.y));
  comprueba('sin línea vale el rectángulo, como antes', dentroDePoligono(undefined, fueraTri.x, fueraTri.y) && filtroDeZona({}) === undefined);
  const conLinea = { tipo: 't', ciudad: 'Barcelona', lugar: 'x', limites: bcn,
    zonas: [{ ciudad: 'Barcelona', lugar: 'x', limites: bcn, poligono: tri }] };
  comprueba('la zona del reto lleva su línea', zonaDeCampana(conLinea, dentroTri.x, dentroTri.y)?.poligono === tri);
  comprueba('y una campaña de antes, sin línea, sigue igual', zonaDeCampana(vieja, 0, 0)?.poligono === undefined);

  const { sembrar } = await import(join(raiz, 'dist/services/objetos.js'));
  const db2 = new PGlite();
  await db2.exec(`
    CREATE TABLE calles (cell_x INTEGER, cell_y INTEGER);
    CREATE TABLE cells (cell_x INTEGER, cell_y INTEGER);
    CREATE TABLE objetos (id SERIAL PRIMARY KEY, tipo TEXT NOT NULL, cell_x INTEGER NOT NULL, cell_y INTEGER NOT NULL,
      puntos INTEGER NOT NULL DEFAULT 1, doble BOOLEAN NOT NULL DEFAULT FALSE, desde TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      hasta TIMESTAMPTZ, tomado_por UUID, tomado_at TIMESTAMPTZ);`);
  // Una cuadrícula de calles por toda la caja, cada 40 celdas.
  const caja = cajasDeCampana(conLinea)[0].caja;
  const xs = [], ys = [];
  for (let x = caja.x0; x <= caja.x1; x += 40) for (let y = caja.y0; y <= caja.y1; y += 40) { xs.push(x); ys.push(y); }
  await db2.query('INSERT INTO calles SELECT * FROM unnest($1::int[], $2::int[])', [xs, ys]);
  const desde = new Date(), hasta = new Date(Date.now() + 864e5);
  const filtro = filtroDeZona(conLinea.zonas[0]);
  const puestos = await sembrar(db2, { cuantos: 200, tipo: 't', puntos: 1, desde, hasta, caja, dentro: filtro });
  comprueba('sembrar con línea: todos dentro', puestos.length > 50 && puestos.every(p => dentroDePoligono(tri, p.x, p.y)),
    `${puestos.length} puestos`);
  const sinLinea = await sembrar(db2, { cuantos: 200, tipo: 'u', puntos: 1, desde, hasta, caja, separacionAjena: 0 });
  comprueba('sembrar sin línea: también fuera, como antes', sinLinea.some(p => !dentroDePoligono(tri, p.x, p.y)));
  // El renacer: un logo cogido pegado al borde. Primero cerca, luego en toda la zona, siempre dentro.
  await db2.exec(`DELETE FROM objetos`);
  const borde = coordToCell(41.39, 2.14);
  let todosDentro = true, nacidos = 0;
  for (let i = 0; i < 30; i++) {
    const cerca = { x0: borde.x - 50, x1: borde.x + 50, y0: borde.y - 50, y1: borde.y + 50 };
    let n = await sembrar(db2, { cuantos: 1, tipo: 'r', puntos: 1, desde, hasta, caja: cerca, dentro: filtro });
    if (n.length === 0) n = await sembrar(db2, { cuantos: 1, tipo: 'r', puntos: 1, desde, hasta, caja, dentro: filtro });
    nacidos += n.length;
    if (!n.every(p => dentroDePoligono(tri, p.x, p.y))) todosDentro = false;
  }
  comprueba('renacer junto al borde: siempre dentro de la línea', todosDentro && nacidos > 0, `${nacidos} nacidos`);
  await db2.close();
}

// ── El logo dorado que reaparece sigue siendo dorado (24-dic-2026) ──
// Al cogerlo nacía otro con sus 2 puntos pero sin la marca `doble`, y la app
// lo pintaba como uno normal. Aquí corre el bucle de POST /runs TAL CUAL está
// compilado, con la recogida y la siembra de verdad.
{
  const { sembrar, sembrarFantasmas } = await import(join(raiz, 'dist/services/objetos.js'));
  const iniB = dist.indexOf('for (const o of objetos) {\n');
  const bucle = dist.slice(iniB, dist.indexOf('\n        }\n', iniB) + 10);
  if (iniB < 0 || !bucle.includes('sembrar(client')) throw new Error('No encuentro el bucle que hace reaparecer los objetos');
  const constante = (n) => { const i = dist.indexOf(`const ${n} =`); return dist.slice(i, dist.indexOf(';\n', i) + 2); };
  const db3 = new PGlite();
  await db3.exec(`
    CREATE TABLE calles (cell_x INTEGER, cell_y INTEGER);
    CREATE TABLE cells (cell_x INTEGER, cell_y INTEGER);
    CREATE TABLE campanas (tipo TEXT PRIMARY KEY, modo TEXT);
    CREATE TABLE campana_apuntados (tipo TEXT, user_id UUID);
    CREATE TABLE objetos (id SERIAL PRIMARY KEY, tipo TEXT NOT NULL, cell_x INTEGER NOT NULL, cell_y INTEGER NOT NULL,
      puntos INTEGER NOT NULL DEFAULT 1, doble BOOLEAN NOT NULL DEFAULT FALSE, desde TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      hasta TIMESTAMPTZ, tomado_por UUID, tomado_at TIMESTAMPTZ);
    INSERT INTO campanas VALUES ('reto', 'si');
    INSERT INTO campana_apuntados VALUES ('reto', '${iban}');`);
  const reaparecer = new Function('client', 'objetos', 'sembrar', 'sembrarFantasmas', 'campanaDe', 'cellToCoord', 'coordToCell',
    ['ESPERA_REAPARICION_MS', 'ESPERA_REAPARICION_LOGO_MS', 'RADIO_RENACER_LOGO', 'DE_HALLOWEEN', 'PREMIOS_FANTASMA'].map(constante).join('')
    + ['objetoHasta', 'esLogoFijo', 'cajasDeCampana', 'dentroDePoligono', 'filtroDeZona', 'zonaDeCampana'].map(sacar).join('\n')
    + sacarAsync('renacerLogoFijo') + `; return (async () => { ${bucle} })();`);
  const mañana = new Date(Date.now() + 864e5).toISOString(), ayer = new Date(Date.now() - 864e5).toISOString();
  // Pone un objeto en (1000, 1000) con sus calles alrededor, lo coge Iban y
  // devuelve lo que ha nacido en su lugar. `lejos`: solo hay calles fuera de
  // los 500 m, así que nace por la segunda siembra, la de toda la zona.
  const cogeYNace = async ({ tipo, puntos, doble, lejos }) => {
    await db3.exec('DELETE FROM objetos; DELETE FROM calles');
    const d = lejos ? 200 : 40;
    await db3.query('INSERT INTO calles SELECT 1000 + a * $1::int + c, 1000 + b * $1::int FROM generate_series(-1, 1) a, generate_series(-1, 1) b, generate_series(0, 20) c WHERE a <> 0 OR b <> 0', [d]);
    await db3.query('INSERT INTO objetos (tipo, cell_x, cell_y, puntos, doble, desde, hasta) VALUES ($1, 1000, 1000, $2, $3, $4, $5)',
      [tipo, puntos, doble, ayer, mañana]);
    const cogidos = await recoger(db3, iban, [{ x: 1000, y: 1000 }], new Date(), [], true);
    await reaparecer(db3, cogidos, sembrar, sembrarFantasmas, async () => null, () => ({}), coordToCell);
    const { rows } = await db3.query(`SELECT * FROM objetos WHERE tomado_por IS NULL ORDER BY id`);
    return { cogidos, nacido: rows.filter(o => o.tipo === tipo), fantasmas: rows.filter(o => o.tipo === 'fantasma') };
  };
  const es = (n, puntos, doble) => n.length === 1 && n[0].puntos === puntos && n[0].doble === doble;
  const cuenta = (n) => n.map(o => `${o.puntos} punto(s), ${o.doble ? 'dorado' : 'normal'}`).join(' | ') || 'nada';

  let n = await cogeYNace({ tipo: 'reto', puntos: 2, doble: true });
  comprueba('dorado cogido: nace otro cerca, dorado y de 2 puntos (ni 1 ni 4)', es(n.nacido, 2, true), cuenta(n.nacido));
  comprueba('y al corredor le cuenta 2', n.cogidos.length === 1 && n.cogidos[0].puntos === 2);
  n = await cogeYNace({ tipo: 'reto', puntos: 2, doble: true, lejos: true });
  comprueba('dorado cogido sin sitio cerca: nace en el resto de la zona, dorado y de 2 puntos', es(n.nacido, 2, true), cuenta(n.nacido));
  n = await cogeYNace({ tipo: 'reto', puntos: 1, doble: false });
  comprueba('normal cogido: nace otro normal de 1 punto', es(n.nacido, 1, false), cuenta(n.nacido));
  n = await cogeYNace({ tipo: 'reto', puntos: 1, doble: false, lejos: true });
  comprueba('normal cogido sin sitio cerca: normal de 1 punto', es(n.nacido, 1, false), cuenta(n.nacido));
  n = await cogeYNace({ tipo: 'calabaza', puntos: 200, doble: false });
  comprueba('calabaza cogida: nace otra de 200, sin marca y con sus fantasmas',
    es(n.nacido, 200, false) && n.fantasmas.length > 0 && n.fantasmas.every(f => !f.doble), `${cuenta(n.nacido)}, ${n.fantasmas.length} fantasmas`);

  // El mismo dorado cogido seis veces seguidas: siempre dorado y siempre 2.
  await db3.exec('DELETE FROM objetos; DELETE FROM calles');
  await db3.exec('INSERT INTO calles SELECT x, y FROM generate_series(900, 1100, 10) x, generate_series(900, 1100, 10) y');
  await db3.query(`INSERT INTO objetos (tipo, cell_x, cell_y, puntos, doble, desde, hasta) VALUES ('reto', 1000, 1000, 2, TRUE, $1, $2)`, [ayer, mañana]);
  const vistos = [];
  for (let i = 0; i < 6; i++) {
    await db3.exec(`UPDATE objetos SET desde = NOW() - INTERVAL '1 hour' WHERE tomado_por IS NULL`);
    const { rows: [libre] } = await db3.query('SELECT * FROM objetos WHERE tomado_por IS NULL');
    if (!libre) break;
    vistos.push(`${libre.puntos}${libre.doble ? 'D' : ''}`);
    await reaparecer(db3, await recoger(db3, iban, [{ x: libre.cell_x, y: libre.cell_y }], new Date(), [], false),
      sembrar, sembrarFantasmas, async () => null, () => ({}), coordToCell);
  }
  comprueba('cogido seis veces seguidas: siempre dorado y de 2 puntos', vistos.join() === '2D,2D,2D,2D,2D,2D', vistos.join(' → '));

  // Y la siembra del panel, que es la que dobla: igual que antes.
  await db3.exec('DELETE FROM objetos; DELETE FROM calles');
  await db3.exec('INSERT INTO calles SELECT x, y FROM generate_series(0, 2000, 40) x, generate_series(0, 2000, 40) y');
  const tanda = await sembrar(db3, { cuantos: 50, tipo: 'reto', puntos: 1, desde: new Date(), hasta: new Date(mañana), dobles: 10 });
  const { rows: porTipo } = await db3.query('SELECT puntos, doble, COUNT(*)::int n FROM objetos GROUP BY 1, 2 ORDER BY 1');
  comprueba('siembra con el 10 % de dobles: 45 normales de 1 y 5 dorados de 2, como antes',
    tanda.length === 50 && JSON.stringify(porTipo) === '[{"puntos":1,"doble":false,"n":45},{"puntos":2,"doble":true,"n":5}]', JSON.stringify(porTipo));
  await db3.close();
}

console.log(fallos ? `\n${fallos} fallo(s) en las campañas.` : '\nCampañas en orden.');
process.exit(fallos ? 1 : 0);
