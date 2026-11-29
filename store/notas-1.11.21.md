# Notas de la versión 1.11.21 (Android vc100 · iPhone build 46)

**Por qué existe** (29-nov-2026): Iban, probando la campaña `prueba-sonido` con la 1.11.20: «los sonidos cuando
pasas por encima de un logo no suenan». Dos causas:
1. **Durante la carrera la app no volvía a pedir los logos**: solo avisaba en vivo (sonido, vibración, cartel) de los
   que había en la caja cargada antes de pulsar INICIAR (~1 km alrededor del centro del mapa). Ahora se piden con el
   primer punto de la carrera y otra vez cada vez que el corredor se aleja 400 m (`pedirObjetosEnCarrera` en
   `MapScreen.tsx`); los ya pillados en la carrera no vuelven a sonar (`pilladosEnCarrera`).
2. **El sonido del logo simple estaba muy flojo** (−25,8 LUFS, pico −10,4 dB). Rehecho desde el original a −15,6 LUFS,
   pico −1,6 dB, como el doble, y 1 s de duración.
Y si el sonido no está cargado, vibra (antes se quedaba sin aviso).

**Probado en el emulador (29-nov, Android 17, servidor de mentira con un logo a 1 km):** la app vuelve a pedir los
logos a los ~400 m y a los ~800 m, y el lejano sale con su cartel. La prueba destapó un fallo MÍO de esta misma
versión, arreglado antes de publicar: para saber si el sonido estaba cargado miraba `isLoaded`, que en Android pasa
a false en cuanto termina el primer sonido, así que **solo sonaba el primer logo de cada sesión** (los demás
vibraban). Ahora mira `currentStatus.isLoaded`, que cuenta el «terminado» como cargado.

**Abierto: Android 17 puede silenciar el sonido.** Una de las veces el sistema lo reprodujo pero lo silenció
(`AudioHardening background playback muted … level: partial` en `adb shell dumpsys audio`), con la app a la vista y
el servicio de ubicación en marcha; la app venía de la pantalla del permiso de ubicación. Repetido en limpio, no
pasó. Es el «endurecimiento del audio en segundo plano» de Android 17 (developer.android.com/about/versions/17/
changes/bg-audio). Si algún corredor con Android 17 dice que no le suena, mirar esto primero.

**Enviada a revisión el 29-nov (~15:40) en las dos tiendas**, después de que Iban la probara en su iPhone (build 46 de
TestFlight: «se escucha perfecto»). Android la mandó Iban desde la página preparada; iPhone, con publicación manual.

**Se tocó `MapScreen.tsx`: hace falta la prueba en la calle** (`docs/prueba-gps.md`) antes de mandarla a revisión.
Lo bueno para probarla: la campaña `prueba-sonido` (Barcelona, solo Ibanto, hasta el 2-dic), con logos por toda la
ciudad. Salir de casa y correr más de 1 km: los logos de lejos tienen que sonar.

## App Store Connect

**Sin nombrar Android, Google ni Strava** (§15). Antes de enviar: cuenta de revisión (`puedeEntrar: true`).

Novedades de esta versión:

```
Ahora oyes cada logo que cazas, estés donde estés de la carrera.

Antes, si te alejabas de donde empezaste, algunos logos se cogían en silencio. Ya no.

Y el sonido del logo se oye más alto, también con la música puesta.
```

## Google Play (es-ES)

```
Ahora oyes cada logo que cazas, estés donde estés de la carrera. Antes, si te alejabas de donde empezaste, algunos logos se cogían en silencio.
El sonido del logo se oye más alto, también con la música puesta.
```
