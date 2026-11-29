# CORRR — cómo está la app

*Foto del 29-nov-2026. Lo que no he podido comprobar desde aquí va marcado como «sin comprobar».*

## 1. Versiones y tiendas

| | Publicada | En revisión | Lo que anuncia el servidor |
|---|---|---|---|
| **iPhone** | **1.11.20 (build 45)**, publicada el 29-nov | **1.11.21 (build 46)**, enviada el 29-nov, «Pendiente de revisión», publicación manual | 1.11.17 (build 42) |
| **Android** | **1.11.20 (código 99)**, publicada el 29-nov | **1.11.21 (código 100)**, enviada el 29-nov; publicación gestionada (al aprobarla hay que pulsar «Publicar») | 1.11.17 (código 95) |

- **Versión mínima** (`MIN_APP_VERSION`): 1.11.11. No se toca con gente corriendo.
- **Nadie ha anunciado aún** la 1.11.18, la 1.11.19 ni la 1.11.20: `/app/version` sigue en 1.11.17. Se anuncia cada tienda por separado, solo cuando su ficha muestre la versión y con el OK de Iban.
- La 1.11.20 de iPhone está en TestFlight (build 45) para probar.

## 2. Qué lleva la 1.11.20 (todo lo de la 1.11.19 más el sonido)

- **Sonido al pillar un logo de campaña**, uno para los simples y otro para los dobles, en lugar de la vibración. Suena con el móvil en silencio y con la pantalla apagada, sin cortar la música. Si el sonido falla, vibra como antes. Los logos de Halloween siguen vibrando.
  - Simple: «Reversed Bell»; doble: «Digital Bell Whoosh» (recortado a 2,2 s). **Es una suposición del orden en que se pasaron los dos archivos.**
  - iPhone: modo de fondo «audio» añadido; hay que justificarlo en las notas de revisión (ya puesto).
  - Android: se quitaron del manifiesto los servicios de primer plano de la librería de audio, porque Play exige declararlos.
- **Un solo aviso «Te han robado»** cuando te roban varias veces, con una franja negra que va pasando los nombres.
- **Devolver** a todos los ladrones o solo a algunos.
- **Ficha de reto nueva**: foto del premio, normas y botón ME APUNTO siempre visible.
- **GIF «¿Cómo me apunto a un reto?»** (9:16) en la ficha de cada reto.
- **Aviso a pantalla completa** con imagen animada y una X (ya venía de la 1.11.18).

## 3. Servidor (Railway, se actualiza solo desde GitHub `main`)

Ya en producción desde el 27-nov, **sin necesitar versión nueva de la app**:

- **Logos dobles**: al sembrar una campaña, el 10 % al azar vale el doble de puntos. Los fijos de las tiendas y los de Halloween nunca son dobles.
- **Pestaña «Dobles» del panel** (`/admin`): porcentaje, dibujo distinto y cartel propio por campaña. El dibujo y el cartel se aplican ya a los dobles que haya en el mapa; el porcentaje, solo a lo que se siembre después.
- Los dobles llegan a la app con un tipo propio (`<tipo>#x2`); así una app vieja también los pinta, y la 1.11.20 sabe cuál sonar.
- Columna nueva `objetos.doble` (se crea sola al arrancar).
- **Probado**: compila, el reparto con una base de datos falsa y la sintaxis del panel. **Probado en real**: se creó una campaña, se configuraron los dobles y se sembraron 500 logos con 50 dobles sin errores.
- **Sin comprobar**: cómo se ven los dobles en la app y que el panel dibuje bien la pestaña nueva (no tengo la clave de admin en el navegador).

## 4. Campaña de prueba activa: `prueba-sonido`

- Solo para **Ibanto** (modo prueba), en **Barcelona**.
- **500 logos** de 10 puntos (el máximo del panel) y **50 dobles** de 20, con aro dorado y «x2».
- Dura 3 días, hasta el **2-dic**. Para verla hay que pulsar **«Me apunto»** en Retos.
- Los logos quedan a ≥ 300 m unos de otros (regla del juego, no cambia desde el panel). Se cogen a 20 m.
- Hay que **quitarla al terminar** (panel → Eliminar campaña).
- Existen además `invisibletraining-prueba` (502 logos libres, en prueba) y `la-tienda-prueba` (sin logos).

## 5. Reglas de oro que siguen vigentes

- Publicar o anunciar solo con el OK de Iban.
- Antes de enviar a Apple: comprobar la cuenta de revisión (`applereview@corrr.es` → `puedeEntrar: true`) y que las novedades no nombren Android, Google ni Strava.
- iPhone: lo subo yo por terminal. Android: el AAB (98 MB) lo arrastra Iban a Play Console.
- Si se regenera `android/` con prebuild, hay que repetir los cambios del manifiesto (la carpeta no está en git).

## 6. Pendiente

1. Probar el sonido y los dos iconos en un móvil real (TestFlight, campaña `prueba-sonido`).
2. Esperar a que Apple y Google aprueben la 1.11.21 y **publicarla** en las dos (iPhone manual, Android con publicación gestionada) con el OK de Iban.
3. Anunciar cada tienda cuando su ficha muestre 1.11.21 (la 1.11.20 no llegó a anunciarse): iPhone `LATEST_IOS_VERSION` 1.11.21 / `LATEST_IOS_BUILD` 46; Android `LATEST_APP_VERSION` 1.11.21 / `LATEST_APP_VC` 100.
4. Quitar la campaña `prueba-sonido` (lleva 2 logos fijos en casa de Iban desde el 29-nov para probar sin salir).
4b. **El sonido no suena (29-nov)**: la app no vuelve a pedir los logos durante la carrera (solo avisa en vivo de los que había a ~1 km de donde se pulsó INICIAR) y el sonido simple está grabado muy flojo (pico −10,5 dB). **Arreglado en la 1.11.21 (Android vc100, iPhone build 46): probada en el emulador y por Iban en su iPhone («se escucha perfecto»), y enviada a revisión en las dos tiendas el 29-nov.** Falta publicarla y anunciarla con su OK. Detalle en el `## 0` del CLAUDE.md y en `store/notas-1.11.21.md`.
5. Cambios sin subir a GitHub: los commits de la 1.11.20 y del CLAUDE.md son solo locales.
6. Opcional: el texto promocional de la ficha de iPhone es el de la 1.11.17 (reto de Navidad).
7. Todavía sin tocar: la carpeta `assets/taunts/navidad`, que sigue fuera de git.

## 7. Riesgos y deuda conocida

- **Base de datos**: el plan gratis de Supabase tiene 500 MB; a 6-nov iba en 235 MB y el tope llegaba hacia **febrero–abril de 2027**. Entonces toca Supabase Pro (25 $/mes).
- **Gasto en Railway**: tope puesto en octubre (aviso a 10 $, corte a 25 $); consumo real ~1,6 $/mes.
- **GIF público** de 860 KB: sin límite propio más allá de las 500 peticiones/min por IP. Riesgo bajo; el tope de gasto lo cubre.
- La contraseña del keystore de Android está en el historial público de git (el keystore, no). Mitigación: cambiar la clave de subida en Play Console.
- El `CLAUDE.md` tiene el apartado «0. Dónde estamos» **desactualizado** (del 2-nov); las notas recientes están sueltas encima de la 1.11.18. Conviene reordenarlo.
