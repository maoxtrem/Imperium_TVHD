# Base de datos de Imperium TVHD

## Archivos

- `imperium_tvhd_produccion.sql`: dump consolidado de la base actual, con estructura y datos.
- `../source/mariadb.sql`: esquema MariaDB actual del panel y reproductor web.
- `../pair/schema/mariadb.sql`: esquema MariaDB actual del servicio Pair y los dispositivos.

El dump incluye `trials`, `panel_records`, `web_login_limits`, `devices`, `tv_lists`, `tv_settings` y `demo_windows`.

## Restauración en el VPS

Ejecutar desde la raíz del entorno:

```bash
cd /home/maoxtrem/proyectos/entorno_desarrollo_local
docker compose exec -T db mariadb -uroot -psymfony_root -e \
  'CREATE DATABASE IF NOT EXISTS imperium_tvhd CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;'
docker compose exec -T db mariadb -uroot -psymfony_root imperium_tvhd \
  < dev/Imperium_TVHD/database/imperium_tvhd_produccion.sql
docker compose restart imperium-tvhd imperium-tvhd-pair
```

El dump contiene `DROP TABLE IF EXISTS`; restaurarlo reemplaza las tablas de Imperium TVHD. Hacer un respaldo antes:

```bash
docker compose exec -T db mariadb-dump --no-tablespaces -uroot -psymfony_root \
  imperium_tvhd > /tmp/imperium_tvhd_pre_restore.sql
```

## Esquema válido para producción

En un despliegue nuevo, los contenedores crean automáticamente las tablas desde los esquemas MariaDB actuales: `source/mariadb.sql` y `pair/schema/mariadb.sql`.

Estos archivos son la fuente válida para la infraestructura actual. Si se necesita una modificación futura de estructura, debe hacerse sobre estos esquemas MariaDB y probarse con `imperium-tvhd` e `imperium-tvhd-pair` antes de generar un nuevo dump.

Después de restaurar, comprobar:

```bash
docker compose ps imperium-tvhd imperium-tvhd-pair db proxy
curl -k -I https://imperium.localhost/reproductor/
curl -k -I https://imperium.localhost/usuarios
```

## Seguridad

Los campos sensibles de `panel_records` y `tv_lists` están cifrados o contienen datos operativos. La restauración solo será compatible con los valores originales de `IMPERIUM_PLAYLIST_KEY` y `IMPERIUM_PAIR_SECRET`. No cambiar esas claves después de restaurar una base existente.
