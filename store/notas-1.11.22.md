# Notas de la versión 1.11.22 (Android vc101 · iPhone build 47)

**Por qué existe** (24-dic-2026): una corredora de Sant Cugat, con iPhone, pulsaba INICIAR y se quedaba con el mapa,
los km y el tiempo corriendo y **ningún botón para parar**. Dos salidas perdidas (no se pueden recuperar: la carrera
solo se guarda al pulsar PARAR).

**La causa** (solo iPhone): la pantalla de carrera es una ventana que el iPhone no presenta si en ese momento hay
otra a la vista, y no da error. Con la ubicación en «Mientras se usa», tras «Aceptar y continuar» la carrera tarda
1,5 s en arrancar; si en ese rato llega el cartel «TE HAN ROBADO LA ZONA», se pone delante y la pantalla de carrera
ya no sale. Debajo no había ningún botón. Detalle en el `CLAUDE.md` (§0, 24-dic, y §9, «Carrera en marcha y sin
botón de PARAR»).

**Qué lleva** (`MapScreen.tsx` y `src/utils/modalQueSale.ts`; `runTracker` sin tocar):
1. Entre INICIAR y que la carrera esté en marcha, el botón dice **EMPEZANDO…** y no admite otro toque. Los carteles
   de robo y los vaciles esperan (en iPhone salen al mirar el mapa o al acabar la carrera).
2. **Pausa, PARAR y el botón de datos se pintan siempre que hay carrera**, debajo de la pantalla de carrera: si esta
   no llega a salir, hay con qué parar y guardar.
3. En iPhone, si la pantalla de carrera (o un aviso de permiso) tiene que verse y no se ha presentado, **se vuelve
   a presentar sola**.

En Android el fallo no se daba (allí las ventanas se apilan). Lleva lo mismo: el botón EMPEZANDO… y los mandos
siempre pintados. Se monta en las dos para que tengan el mismo número.

**Probado en el simulador de iPhone (iOS 27.2, 24-dic)**: reproducido el fallo con la app sin arreglar (pantalla
idéntica a la captura de la corredora) y, con el arreglo, la misma secuencia sale bien; segunda carrera seguida,
tres toques seguidos en «Aceptar», bloquear 25 s y volver, pausar y parar. Forzando el fallo a propósito, el mapa
conserva PARAR y la pantalla de carrera vuelve sola en ~2 s. Capturas en `soporte/*-sin-parar-24dic/`.
`npx tsc --noEmit` y `npm run test:gps` en orden.

**iPhone de verdad (24-dic, 16:14)**: Iban la probó con la build 47 de TestFlight: «La de iPhone funciona perfectamente». Falta saber si fue en la calle con la pantalla apagada o en casa.

**NO probado**: el emulador de Android ni un Android de verdad. **Se tocó `MapScreen.tsx`: hace falta la prueba en la
calle** (`docs/prueba-gps.md`) en los dos móviles antes de mandarla a revisión. Qué mirar además de lo de siempre:
que al pulsar INICIAR salga EMPEZANDO… y luego la pantalla negra con PAUSAR; que MAPA → datos → MAPA funcione; y
que con la pantalla apagada siga contando.

## App Store Connect

**Sin nombrar Android, Google ni Strava** (§15). Antes de enviar: cuenta de revisión (`puedeEntrar: true`).
**Publicación automática al aprobarla Apple** (Iban, 24-dic: «Mándala a producción», «y que se publique»).

Novedades de esta versión:

```
Arreglado: a veces, al empezar una carrera, no salía la pantalla con los botones de pausar y parar, y la carrera se perdía.

Ahora el botón de empezar avisa mientras arranca, y PARAR está siempre a mano durante la carrera.
```

## Google Play (es-ES)

```
Al empezar una carrera, el botón avisa mientras arranca y ya no admite un segundo toque por error.
Los botones de pausar y parar están siempre a mano durante la carrera.
```

## Después

- **iPhone: ENVIADA A REVISIÓN el 24-dic a las 16:23** (build 47, publicación automática al aprobarla). «1.11.22 Pendiente de revisión».

- **Android: ENVIADA A REVISIÓN para producción el 24-dic a las 16:28** (vc101, 100 %). Publicación gestionada activada:
  al aprobarla Google hay que pulsar «Publicar 1 cambio» (OK de Iban ya dado).
- **Android: PUBLICADA el 24-dic a las 19:10** (Google la aprobó en menos de tres horas; «Publicar 1 cambio»).
  La ficha de Google Play enseñaba la 1.11.22 a las 19:11. La publicación gestionada sigue activada.
  Sin anunciar todavía (`/app/version` en 1.11.21).
- **Android: PROBADA EN EL EMULADOR el 25-dic a las 00:45, todo bien** (Pixel_7, Android 17, contra el servidor de mentira, instalada encima de la 1.11.21). Empezar, mapa y datos, pausar, reanudar, pantalla apagada 47 s (+130 m), parar y resumen; segunda carrera con tres toques en INICIAR (una sola) y dos en PARAR (un solo envío). Con la ubicación en «solo mientras se usa»: el cartel de robo espera mientras está el aviso de permiso y, cuando sale encima de la carrera recién empezada, al cerrarlo están PAUSAR y el tiempo corriendo. Sin errores en logcat. No probado en un Android de verdad ni en la calle. Visto de paso y de antes: el resumen no se desplaza y con muchas líneas el botón CERRAR se sale de la pantalla. Capturas en `soporte/android-1.11.22-24dic/capturas/`. **Sin anunciar todavía.**
- **iPhone: PUBLICADA por Apple el 25-dic a las 06:22** (aprobada y publicada sola, publicación automática). A las 10:51 la ficha de
  App Store y `itunes.apple.com/lookup` enseñaban ya la 1.11.22.
- **ANUNCIADA EN LAS DOS el 25-dic a las 10:55** (OK de Iban: «Anuncia Android», «iphone también»): valores por defecto de
  `routes/index.ts` (Android 1.11.22 / vc101; iPhone 1.11.22 / build 47) y push a `main`. `MIN_APP_VERSION` sin tocar.
- Enviar a revisión y publicar: OK de Iban dado el 24-dic («Mándala a producción», «y que se publique»). iPhone con
  publicación automática; Android a producción y, cuando Google la apruebe, «Publicar 1 cambio» (publicación gestionada).
- Anunciar (`/app/version`): HECHO el 25-dic (ver arriba). Valores: Android `LATEST_APP_VERSION`
  1.11.22 / `LATEST_APP_VC` 101; iPhone `LATEST_IOS_VERSION` 1.11.22 / `LATEST_IOS_BUILD` 47. `MIN_APP_VERSION`
  no se toca.
