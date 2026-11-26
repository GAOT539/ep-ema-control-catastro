# Guía Completa de Inicio y Operación en Entorno de Desarrollo (`DEV`)

Esta guía detalla paso a paso todos los comandos para inicializar, sembrar con datos completos de prueba y levantar en modo desarrollo el sistema **EP-EMA Control Catastro** en Windows (PowerShell).

---

## 1. Requisitos Previos y Verificación de Puertos (Docker vs. MySQL Local)

Antes de ejecutar el inicializador, verifica qué contenedores o servicios MySQL están usando los puertos `3307` (Docker DEV) y `3306` (MySQL nativo):

```powershell
# 1. Ubicarse en la raíz del proyecto
cd C:\Users\GAOT\Desktop\Proyectos\ep-ema-control-catastro

# 2. Ver contenedores Docker activos y qué puertos están ocupando
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
```

### Caso A — Usar Docker (`ep_ema_mysql` en el puerto `3307`) *(Flujo nativo de `inicializar-sistema.mjs`)*

Si otro contenedor (por ejemplo `ep-ema-bitacoras-db-dev`) está ocupando el puerto `3307`, detén el contenedor que ocupa el puerto y recrea los contenedores del proyecto para que `ep_ema_mysql` exponga correctamente `0.0.0.0:3307->3306/tcp`:

```powershell
# Solo si el puerto 3307 está ocupado por otro contenedor:
docker stop ep-ema-bitacoras-db-dev

# Bajar y volver a levantar el stack Docker de EP-EMA (MySQL 8.0 en 3307 + phpMyAdmin en 8080)
docker compose down
docker compose up -d

# Verificar que ep_ema_mysql muestre "0.0.0.0:3307->3306/tcp"
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
```

Asegúrate además de que en tu archivo `.env` la variable `DATABASE_URL` apunte al contenedor Docker en el puerto `3307`:

```env
DATABASE_URL="mysql://ep_ema_user:ep_ema_pass@127.0.0.1:3307/ep_ema_db?connection_limit=15&pool_timeout=30&connect_timeout=20"
```

> **Importante:** En modo `dev`, el script `scripts/inicializar-sistema.mjs` **no modifica** la línea `DATABASE_URL` de `.env`. Verifica siempre que `.env` esté apuntando a la base de datos que realmente deseas usar (`127.0.0.1:3307` para Docker o `127.0.0.1:3306` para MySQL nativo).

---

## 2. Instalación de Dependencias y Cliente Prisma

Si es la primera vez que preparas el entorno o actualizaste dependencias desde Git:

```powershell
# Instalar paquetes con pnpm
pnpm install

# Generar el cliente TypeScript de Prisma a partir de prisma/schema.prisma
npx prisma generate
```

---

## 3. Inicialización Maestra con `inicializar-sistema.mjs`

Ejecuta el asistente maestro en modo `dev`:

```powershell
node .\scripts\inicializar-sistema.mjs
```

Cuando el asistente pregunte en consola:

1. `¿En qué entorno deseas inicializar la base de datos? (dev / produccion) [dev]:` → Presiona **Enter** (o escribe `dev`).

### ¿Qué ejecuta automáticamente este comando?
- Verifica que el contenedor `ep_ema_mysql` esté encendido (y si no, ejecuta `docker compose up -d`).
- Sincroniza las 11 tablas en la base de datos configurada en `.env` (`npx prisma db push --skip-generate`).
- Siembra al usuario `SUPERADMIN` definido en `.env`, las 27 naves reales, los 27 planos espaciales (`seed-planos.json` / `viejo.sql`), comerciantes y puestos.
- Genera `prisma/seed-asistencia-60dias.json` e inyecta 60 días de registros básicos en `registros_asistencia`.

---

## 4. Sembrado Integral de Escenarios DEV (`seed-dev-completo.ts`)

El script `inicializar-sistema.mjs` solo carga el `SUPERADMIN` y asistencias planas. Para disponer de **todos los roles, supervisores asignados, días no laborables, permisos de supervisores, justificaciones, citaciones, notificaciones, sesiones de control y auditoría**, ejecuta inmediatamente después:

```powershell
# Opción 1 (script configurado en package.json):
pnpm seed:dev

# Opción 2 (ejecución directa equivalente):
npx tsx prisma/seed-dev-completo.ts
```

> **Nota sobre re-ejecuciones rápidas:** `pnpm seed:dev` es **100% idempotente**. Si solo necesitas reiniciar los datos de prueba en tu base DEV sin volver a correr `inicializar-sistema.mjs`, basta con ejecutar `pnpm seed:dev` (tarda ~1–2 minutos al poblar ~94.000 registros de asistencia y 560 sesiones).

---

## 5. Alternativa Sin Docker (Usando MySQL Nativo Local en el Puerto `3306`)

Si prefieres trabajar directamente contra el servidor MySQL instalado en Windows (`127.0.0.1:3306`) sin usar el contenedor `ep_ema_mysql`:

1. Verifica en `.env` que tengas activa la conexión al puerto `3306`:
   ```env
   DATABASE_URL="mysql://root@127.0.0.1:3306/ep_ema_db?connection_limit=15&pool_timeout=30&connect_timeout=20"
   ```
2. Ejecuta estos tres comandos en orden:
   ```powershell
   npx prisma generate
   npx prisma db push
   pnpm seed:dev
   ```

*(Nota: si ejecutas `node .\scripts\inicializar-sistema.mjs` en modo `produccion` apuntando a `127.0.0.1:3306`, dejará la BD limpia solo con `SUPERADMIN`, naves, croquis y comerciantes; luego puedes correr `pnpm seed:dev` si deseas cargarle los datos de desarrollo).*

---

## 6. Levantar el Servidor de Desarrollo y Herramientas

Una vez sembrada la base de datos, inicia Next.js en el puerto `5050` accesible desde `localhost` y desde tu red local (`0.0.0.0`):

```powershell
# Levantar servidor de desarrollo HTTP (recomendado en DEV):
pnpm dev

# Opcional — Levantar servidor de desarrollo con certificado HTTPS autofirmado:
pnpm dev:https
```

### URLs de Acceso y Visualización de Base de Datos

- **Aplicación Web (Local):** `http://localhost:5050`
- **Aplicación Web (Red Local / Móviles):** `http://<TU_IP_LOCAL>:5050`
- **Prisma Studio (Visor visual de tablas conectado a `.env`):**
  ```powershell
  npx prisma studio
  ```
- **phpMyAdmin (si usas el stack de Docker Compose):** `http://localhost:8080`
  - Usuario: `ep_ema_user` | Contraseña: `ep_ema_pass`

---

## 7. Verificación Técnica Antes de Subir Cambios

Cuando hagas modificaciones en el código y quieras validar tipos, reglas de ESLint y compilación de producción:

```powershell
# Verificar tipos TypeScript
npx tsc --noEmit

# Ejecutar ESLint
pnpm lint

# Compilar build de producción (opcional para prueba local)
pnpm build

# Levantar build compilado en puerto 5050 (opcional)
pnpm start
```

---

## 8. Credenciales de Prueba Disponibles tras `pnpm seed:dev`

Puedes iniciar sesión usando **Cédula/Usuario** o **Correo Electrónico**:

| Rol | Estado | Nombre | Cédula / Usuario | Correo | Contraseña | Caso de Prueba |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `SUPERADMIN` | `Habilitado` | Administrador Sistema | `admin` | `sistema.epema@gmail.com` | `Ravine.Snooze.Cover9.Defendant` | Superusuario `.env` |
| `SUPERADMIN` | `Habilitado` | Esteban Patricio Cárdenas Holguín | `1801001015` | `superadmin.respaldo@ep-ema.gob.ec` | `Epema.Super2026!` | Segundo superadmin |
| `TIC` | `Habilitado` | Carlos Andrés Mendoza Pazmiño | `1802001014` | `tic.soporte@ep-ema.gob.ec` | `Epema.Tic2026!` | Gestión técnica y usuarios |
| `TIC` | `Deshabilitado` | Gabriela Fernanda Paredes Núñez | `1802001022` | `tic.inactivo@ep-ema.gob.ec` | `Epema.Tic2026!` | Login bloqueado (403) |
| `DIRECTOR` | `Habilitado` | Marco Antonio Villacís Barrera | `1803001013` | `director.comercial@ep-ema.gob.ec` | `Epema.Director2026!` | Dirección y reportes PDF |
| `DIRECTOR` | `Habilitado` | Verónica Alexandra Castro Freire | `1703001022` | `subdireccion.comercial@ep-ema.gob.ec` | `Epema.Director2026!` | Segunda cuenta Director |
| `JEFE_OPERATIVO` | `Habilitado` | Luis Fernando Naranjo Cobo | `1804001012` | `jefe.operativo@ep-ema.gob.ec` | `Epema.JefeOp2026!` | Jefatura operativa |
| `JEFE_OPERATIVO` | `Habilitado` | Patricia Isabel Vásquez Toro | `0504001025` | `coordinacion.operativa@ep-ema.gob.ec` | `Epema.JefeOp2026!` | Segunda Jefatura |
| `SUPERVISOR` | `Habilitado` | María Elena Torres Guzmán | `1805001011` | `maria.torres@ep-ema.gob.ec` | `Epema.Sup2026!` | Naves: A, B, E, I |
| `SUPERVISOR` | `Habilitado` | Diego Mauricio Quintero Morales | `1805001029` | `diego.quintero@ep-ema.gob.ec` | `Epema.Sup2026!` | Naves: B, G, AUTO |
| `SUPERVISOR` | `Habilitado` | Rosa Angélica Salazar Chicaiza | `1805001037` | `rosa.salazar@ep-ema.gob.ec` | `Epema.Sup2026!` | Naves: C, D, Ñ |
| `SUPERVISOR` | `Habilitado` | Jorge Eduardo Tamayo Velasco | `0605001049` | `jorge.tamayo@ep-ema.gob.ec` | `Epema.Sup2026!` | Naves: F, H, J (con permiso hoy) |
| `SUPERVISOR` | `Habilitado` | Lucía del Carmen Ortiz Guamán | `1805001052` | `lucia.ortiz@ep-ema.gob.ec` | `Epema.Sup2026!` | Naves: K, P, AMBULANTES + reemplazo J |
| `SUPERVISOR` | `Habilitado` | Kleber Vinicio Tisalema Lema | `1805001060` | `kleber.tisalema@ep-ema.gob.ec` | `Epema.Sup2026!` | Naves: L, N (pide cambiar clave al entrar) |
| `SUPERVISOR` | `Deshabilitado` | Héctor Bolívar Paredes Jerez | `1805001995` | `hector.paredes@ep-ema.gob.ec` | `Epema.SupInactivo26!` | Supervisor deshabilitado |

---

## 9. Secuencia Rápida Resumida (Copiar y Ejecutar de Corrido para Docker DEV)

```powershell
cd C:\Users\GAOT\Desktop\Proyectos\ep-ema-control-catastro
docker stop ep-ema-bitacoras-db-dev 2>$null
docker compose up -d
pnpm install
npx prisma generate
node .\scripts\inicializar-sistema.mjs
pnpm seed:dev
pnpm dev
```

