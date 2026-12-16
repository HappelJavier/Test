# Prueba local con administrador y dos jugadores

Desde backend/Test: npm run local:test. Abrir http://127.0.0.1:18080/local-test.

Usa DATABASE_URL de backend/Test/.env, sin escribir ni modificar ese archivo. Crea el esquema aislado quizkyot_local_test en la misma base. No cambia las tablas del esquema public ni lo desplegado. Los datos y partidas de prueba se conservan en ese esquema para revisar el historial.

El quiz [PRUEBA LOCAL] Dos jugadores se activa sin lanzar preguntas. Las tres preguntas duran 45 segundos. En el administrador, presionar Lanzar siguiente pregunta y responder en las dos vistas. Elegí Escritorio o Móvil en cada jugador antes de lanzar la pregunta. El jugador 1 carga la extensión anterior y el jugador 2 carga la actual. Al cambiar de formato durante una ronda, la vista vuelve a recibir preguntas desde la siguiente ronda. Los nombres de ranking son User 1 y User 2.

La ronda cierra cuando llega una respuesta válida de cada jugador conectado al lanzarla. Si falta alguna, conserva el plazo habitual. El entorno carga el código local del backend al arrancar. Reinicialo para incorporar cambios de servidor.

Las vistas también se pueden abrir en pestañas separadas desde los enlaces del encabezado. Evitar duplicarlas al mismo tiempo si se quieren exactamente dos conexiones: una copia adicional conserva el mismo usuario y permite probar el rechazo de respuestas duplicadas.

Preparar otra partida conserva el historial de la anterior. Detener entorno local cierra backend y panel; también se puede ejecutar npm run local:stop. Los puertos son 18080 (backend/hub/jugadores) y 18081 (administrador), vinculados sólo a 127.0.0.1. Los logs y estado se guardan en local-test/runtime y están excluidos de Git.
