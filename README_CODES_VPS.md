# Imperium TVHD · Guía para Codes en el VPS

## Ubicación y arquitectura

- Proyecto: `/home/maoxtrem/proyectos/entorno_desarrollo_local/dev/Imperium_TVHD`
- Compose de despliegue: `/home/maoxtrem/proyectos/entorno_desarrollo_local/docker-compose.yml`
- Proxy público: `https://imperium.localhost`
- Panel web: contenedor `imperium_tvhd`, puerto interno `8787`
- Servicio de vinculación de equipos: contenedor `imperium_tvhd_pair`, puerto interno `8788`
- Base de datos: MariaDB existente `symfony_db`, base `imperium_tvhd`

El archivo `dev/Imperium_TVHD/docker-compose.yml` no se usa. No crear otro Compose dentro del proyecto.

## Integración con la infraestructura existente

El despliegue de producción ya tiene un Compose principal donde se montan todos los servicios del entorno:

`/home/maoxtrem/proyectos/entorno_desarrollo_local/docker-compose.yml`

Imperium TVHD se integra en ese archivo. No debe crear ni iniciar una MariaDB propia: utiliza el servicio MariaDB existente `db` (`symfony_db`) y la base independiente `imperium_tvhd` dentro de ese mismo servidor.

La conexión queda definida así:

```text
Host Docker: db
Puerto: 3306
Base: imperium_tvhd
Usuario: symfony
```

El proxy existente publica las rutas de Imperium y los contenedores `imperium-tvhd` e `imperium-tvhd-pair` solo exponen sus puertos dentro de la red Docker. No publicar una base de datos ni crear servicios paralelos fuera del Compose raíz.

## Paridad entre local y producción

Todo servicio que se levante y se valide en el entorno local debe existir también en el YAML de producción:

`/home/maoxtrem/proyectos/entorno_desarrollo_local/docker-compose.yml`

Para este proyecto, los servicios obligatorios son:

- `imperium-tvhd`: panel web, API, autenticación y reproductor web.
- `imperium-tvhd-pair`: sincronización de listas, equipos y configuración con la APK.
- `db`: MariaDB compartida del entorno, con la base `imperium_tvhd`.
- `proxy`: entrada pública HTTPS y enrutamiento de las rutas de Imperium.

Si en local se añade otro servicio —por ejemplo, un transcodificador FFmpeg, una caché de video o un trabajador de sincronización— primero debe declararse en el Compose raíz de producción, con sus volúmenes, variables, dependencias, red y reglas del proxy. No se debe asumir que un servicio local estará disponible en el VPS si no aparece en ese YAML.

Antes de desplegar, Codes debe comprobar la correspondencia:

```bash
cd /home/maoxtrem/proyectos/entorno_desarrollo_local
docker compose config --services
docker compose ps
```

El despliegue se considera incompleto si el panel funciona en local pero alguno de sus servicios requeridos no está definido y operativo en el Compose de producción.

## Variables de producción

Docker Compose toma la interpolación del archivo `.env` situado en la raíz del entorno:

`/home/maoxtrem/proyectos/entorno_desarrollo_local/.env`

Variables necesarias:

```dotenv
IMPERIUM_PLAYLIST_KEY=<secreto-largo-y-aleatorio>
IMPERIUM_PAIR_SECRET=<secreto-largo-y-aleatorio>
IMPERIUM_PAIR_ENDPOINT=http://imperium-tvhd-pair:8788/pair
IMPERIUM_PUBLIC_BASE_URL=https://imperium.localhost/
```

`.env` y `.env.local` están ignorados por Git. Si se utiliza `.env.local`, hay que pasarlo explícitamente a Compose:

```bash
docker compose --env-file .env.local -f docker-compose.yml config
```

El archivo de referencia del proyecto es [.env.example](.env.example). Nunca publicar los valores reales de `IMPERIUM_PLAYLIST_KEY` ni `IMPERIUM_PAIR_SECRET`.

## Despliegue normal

Ejecutar siempre desde la raíz:

```bash
cd /home/maoxtrem/proyectos/entorno_desarrollo_local
docker compose config
docker compose up -d --build imperium-tvhd imperium-tvhd-pair
```

El proxy y MariaDB deben estar activos. Si se modificó la configuración Nginx, recargar también:

```bash
docker compose up -d proxy
docker compose exec proxy nginx -t
```

## Verificación

```bash
docker compose ps imperium-tvhd imperium-tvhd-pair db proxy
curl -k -I https://imperium.localhost/reproductor/
curl -k -I https://imperium.localhost/usuarios
docker logs --tail 100 imperium_tvhd
docker logs --tail 100 imperium_tvhd_pair
```

La ruta `/usuarios` carga el HTML mediante `GET` y obtiene los registros mediante `POST /panel`. La ruta `/reproductor/` es el reproductor web y requiere una cuenta configurada en el panel.

## Base de datos

No usar SQLite. El despliegue usa MariaDB en la base `imperium_tvhd`. Antes de una migración o importación, hacer respaldo:

```bash
docker compose exec -T db mariadb-dump -uroot -psymfony_root imperium_tvhd > /tmp/imperium_tvhd_$(date +%F_%H%M).sql
```

El esquema actual se inicializa desde:

- `source/mariadb.sql`
- `pair/schema/mariadb.sql`
- `docker/mariadb-init/`

La fuente de verdad es el esquema MariaDB actual y el dump operativo de `database/`.

El dump operativo se encuentra en `database/imperium_tvhd_produccion.sql`. No restaurarlo encima de producción sin hacer antes un respaldo de la base activa.

## Flujo de trabajo para Codes

1. Leer este archivo y revisar primero el Compose raíz.
2. No modificar ni crear un Compose dentro de `dev/Imperium_TVHD`.
3. No cambiar `PLAYLIST_KEY` ni `PAIR_SECRET` en un despliegue existente: los registros cifrados dependen de esas claves.
4. Para cambios del panel/reproductor, editar `source/` y reconstruir `imperium-tvhd`.
5. Para cambios de sincronización con la APK, editar `pair/` y reconstruir `imperium-tvhd-pair`.
6. Validar con `docker compose config`, estado de contenedores, logs y `curl`.
7. No imprimir secretos, contraseñas de proveedores ni tokens en logs o respuestas.

## Problemas frecuentes

- `Define IMPERIUM_PLAYLIST_KEY en .env`: falta la variable en el `.env` raíz o se ejecutó Compose desde otra carpeta.
- `Servidor de equipos no disponible`: revisar `imperium-tvhd-pair`, `PAIR_SECRET` y `PAIR_ENDPOINT`.
- `/usuarios` sin registros: comprobar `POST /panel`, la base `imperium_tvhd` y los logs de `imperium_tvhd`.
- Catálogo lento o reproducción lenta: el panel depende del proveedor externo; el proxy mantiene `Range` y transmite el contenido sin usar SQLite.
- Cambios no visibles: reconstruir el servicio correspondiente y hacer una recarga completa del navegador (`Ctrl+Shift+R`).

## Regla de despliegue

La única entrada de producción es:

```bash
cd /home/maoxtrem/proyectos/entorno_desarrollo_local
docker compose up -d --build imperium-tvhd imperium-tvhd-pair
```

El acceso público continúa pasando por el proxy existente; no publicar directamente los puertos internos `8787` ni `8788`.
