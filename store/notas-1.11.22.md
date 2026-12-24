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

**NO probado**: el emulador de Android ni un móvil de verdad. **Se tocó `MapScreen.tsx`: hace falta la prueba en la
calle** (`docs/prueba-gps.md`) en los dos móviles antes de mandarla a revisión. Qué mirar además de lo de siempre:
que al pulsar INICIAR salga EMPEZANDO… y luego la pantalla negra con PAUSAR; que MAPA → datos → MAPA funcione; y
que con la pantalla apagada siga contando.

## App Store Connect

**Sin nombrar Android, Google ni Strava** (§15). Antes de enviar: cuenta de revisión (`puedeEntrar: true`).
Publicación manual.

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

- Android: el AAB lo arrastra Iban a Play Console (`apps/mobile/builds/corrr-v1.11.22-vc101.aab`).
- Enviar a revisión, publicar y anunciar: cada paso con el OK de Iban. Al anunciar: Android `LATEST_APP_VERSION`
  1.11.22 / `LATEST_APP_VC` 101; iPhone `LATEST_IOS_VERSION` 1.11.22 / `LATEST_IOS_BUILD` 47. `MIN_APP_VERSION`
  no se toca.
