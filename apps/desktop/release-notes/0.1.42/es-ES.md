## Novedades

- El Monitor del sistema ahora es un espacio de trabajo con cuatro pestañas. **Procesos** ofrece vistas de árbol, lista y por app, con un inspector de procesos y búsqueda por puerto; **Rendimiento** añade gráficas de CPU por núcleo y de sensores; **Historial** guarda tendencias de cinco segundos que puedes rebobinar, fijar y saltar al pico; **Conexiones y puertos** lista sockets con filtros de protocolo y estado y enlaza cada uno con su proceso.

## Mejoras

- «Actualizar todo» ahora también descarga por adelantado las actualizaciones directas de apps en cola, no solo las de Homebrew. Las actualizaciones de Sparkle, Electron, GitHub y sitios del desarrollador ya no esperan a que termine la instalación anterior, y la instalación reutiliza la descarga verificada. Las instalaciones siguen ejecutándose de una en una.
- OpenNavo usa menos memoria y responde más rápido: las ventanas y vistas web en segundo plano se crean solo cuando se necesitan y se liberan tras un tiempo inactivas, el trabajo pesado ya no bloquea la interfaz y las listas grandes de procesos y apps se desplazan con fluidez.
