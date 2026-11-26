// ── Script Integral de Sembrado para Desarrollo y Pruebas (Prisma Dev Seed) ──
// Genera un escenario realista e idempotente en MySQL cubriendo todos los roles,
// estados de puestos/comerciantes, reglas de días no laborables, permisos de supervisores,
// 45 días de historial de asistencia/novedades, sesiones de control y auditoría.
//
// Ejecución recomendada:
//   npx tsx prisma/seed-dev-completo.ts
//   o bien: pnpm seed:dev

import {
  PrismaClient,
  type Prisma,
  type Rol,
  type EstadoUsuario,
  type EstadoAsistencia,
} from "@prisma/client";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { addDays, eachDayOfInterval, format, parseISO, subDays } from "date-fns";
import type { CeldaPlanoNave } from "../src/domain/models/nave.model";
import type {
  DetalleComercianteControl,
  EtiquetaControlSupervisor,
  ResumenSesionControl,
} from "../src/domain/models/auditoria.model";
import type { ObservacionDetalle, PermisoDetalle } from "../src/domain/models/asistencia.model";
import { validatePassword } from "../src/infrastructure/auth/password-policy.utils";
import { aplicarSufijoVehiculoPorActividad } from "../src/infrastructure/database/catastro-reconciliacion.service";

// ── 0. Carga Segura de Variables de Entorno (.env) ───────────────────────────

function cargarVariablesEntornoLocales(): void {
  const envPath = path.resolve(process.cwd(), ".env");
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, "utf-8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }

  if (process.env.DATABASE_URL) {
    // Evita que localhost resuelva a ::1 en Windows y corte la conexión MySQL
    process.env.DATABASE_URL = process.env.DATABASE_URL.replace("@localhost:", "@127.0.0.1:");
  }
}

cargarVariablesEntornoLocales();

const prisma = new PrismaClient({
  datasourceUrl: process.env.DATABASE_URL,
});

// ── 1. Utilidades Deterministas, Validación de Cédulas Ecuatorianas y Fechas ─

function detUuid(etiqueta: string): string {
  const hash = crypto.createHash("sha256").update(`epema-dev:${etiqueta}`).digest();
  const bytes = Uint8Array.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function createRng(seed = 20261126): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/**
 * Valida cédula ciudadana ecuatoriana (10 dígitos, provincia 01-24, algoritmo Módulo 10).
 */
function esCedulaEcuatorianaValida(cedula: string): boolean {
  if (!/^\d{10}$/.test(cedula)) return false;
  const prov = parseInt(cedula.slice(0, 2), 10);
  const tercer = parseInt(cedula[2], 10);
  if (prov < 1 || prov > 24 || tercer >= 6) return false;

  const coefs = [2, 1, 2, 1, 2, 1, 2, 1, 2];
  let suma = 0;
  for (let i = 0; i < 9; i++) {
    let prod = parseInt(cedula[i], 10) * coefs[i];
    if (prod >= 10) prod -= 9;
    suma += prod;
  }
  const verificador = (10 - (suma % 10)) % 10;
  return verificador === parseInt(cedula[9], 10);
}

/**
 * Genera una cédula ecuatoriana válida con dígito verificador Módulo 10 exacto.
 */
function generarCedulaEcuatorianaValida(provincia: number, secuencia: number): string {
  const provStr = String(provincia).padStart(2, "0");
  const tercerDigito = "0";
  const cuerpo = String(secuencia).padStart(6, "0").slice(-6);
  const base9 = `${provStr}${tercerDigito}${cuerpo}`;
  const coefs = [2, 1, 2, 1, 2, 1, 2, 1, 2];
  let suma = 0;
  for (let i = 0; i < 9; i++) {
    let prod = parseInt(base9[i], 10) * coefs[i];
    if (prod >= 10) prod -= 9;
    suma += prod;
  }
  const verificador = (10 - (suma % 10)) % 10;
  const cedula = `${base9}${verificador}`;
  if (!esCedulaEcuatorianaValida(cedula)) {
    throw new Error(`No se pudo generar cédula ecuatoriana válida para (${provincia}, ${secuencia})`);
  }
  return cedula;
}

function fechaHoraEcuador(fechaStr: string, horaHhMmSs: string): Date {
  return new Date(`${fechaStr}T${horaHhMmSs}-05:00`);
}

// ── 2. Catálogo Base de las 27 Naves Institucionales y Parser SQL ────────────

interface NaveMasterSeed {
  id: string;
  nombre: string;
  cantidadPuestos: number;
  filasPlano: number;
  columnasPlano: number;
}

const NAVES_MAESTRAS: NaveMasterSeed[] = [
  { id: "ambulantes",    nombre: "AMBULANTES",    cantidadPuestos: 44,  filasPlano: 9,  columnasPlano: 9  },
  { id: "nave-a",        nombre: "NAVE A",        cantidadPuestos: 33,  filasPlano: 7,  columnasPlano: 9  },
  { id: "nave-auto",     nombre: "NAVE AUTO",     cantidadPuestos: 6,   filasPlano: 8,  columnasPlano: 8  },
  { id: "nave-b",        nombre: "NAVE B",        cantidadPuestos: 206, filasPlano: 15, columnasPlano: 26 },
  { id: "nave-baterias", nombre: "NAVE BATERIAS", cantidadPuestos: 10,  filasPlano: 8,  columnasPlano: 8  },
  { id: "nave-c",        nombre: "NAVE C",        cantidadPuestos: 127, filasPlano: 14, columnasPlano: 14 },
  { id: "nave-cf",       nombre: "NAVE CF",       cantidadPuestos: 19,  filasPlano: 8,  columnasPlano: 8  },
  { id: "nave-d",        nombre: "NAVE D",        cantidadPuestos: 132, filasPlano: 15, columnasPlano: 15 },
  { id: "nave-e",        nombre: "NAVE E",        cantidadPuestos: 14,  filasPlano: 4,  columnasPlano: 7  },
  { id: "nave-f",        nombre: "NAVE F",        cantidadPuestos: 127, filasPlano: 14, columnasPlano: 14 },
  { id: "nave-g",        nombre: "NAVE G",        cantidadPuestos: 29,  filasPlano: 8,  columnasPlano: 9  },
  { id: "nave-h",        nombre: "NAVE H",        cantidadPuestos: 129, filasPlano: 15, columnasPlano: 16 },
  { id: "nave-i",        nombre: "NAVE I",        cantidadPuestos: 14,  filasPlano: 5,  columnasPlano: 6  },
  { id: "nave-j",        nombre: "NAVE J",        cantidadPuestos: 51,  filasPlano: 10, columnasPlano: 14 },
  { id: "nave-k",        nombre: "NAVE K",        cantidadPuestos: 131, filasPlano: 14, columnasPlano: 15 },
  { id: "nave-l",        nombre: "NAVE L",        cantidadPuestos: 128, filasPlano: 14, columnasPlano: 14 },
  { id: "nave-ll",       nombre: "NAVE LL",       cantidadPuestos: 112, filasPlano: 14, columnasPlano: 14 },
  { id: "nave-m",        nombre: "NAVE M",        cantidadPuestos: 140, filasPlano: 16, columnasPlano: 14 },
  { id: "nave-n",        nombre: "NAVE N",        cantidadPuestos: 133, filasPlano: 16, columnasPlano: 14 },
  { id: "nave-nh",       nombre: "NAVE Ñ",        cantidadPuestos: 40,  filasPlano: 14, columnasPlano: 9  },
  { id: "nave-o",        nombre: "NAVE O",        cantidadPuestos: 108, filasPlano: 14, columnasPlano: 12 },
  { id: "nave-p",        nombre: "NAVE P",        cantidadPuestos: 146, filasPlano: 15, columnasPlano: 16 },
  { id: "nave-q",        nombre: "NAVE Q",        cantidadPuestos: 113, filasPlano: 15, columnasPlano: 13 },
  { id: "nave-qcp",      nombre: "NAVE QCP",      cantidadPuestos: 190, filasPlano: 16, columnasPlano: 16 },
  { id: "nave-ropa",     nombre: "NAVE ROPA",     cantidadPuestos: 3,   filasPlano: 8,  columnasPlano: 8  },
  { id: "nave-trici",    nombre: "NAVE TRICI",    cantidadPuestos: 54,  filasPlano: 10, columnasPlano: 10 },
  { id: "nave-z",        nombre: "NAVE Z",        cantidadPuestos: 32,  filasPlano: 8,  columnasPlano: 8  },
];

function parseMySQLValues(valsStr: string): (string | number | null)[][] {
  const rows: (string | number | null)[][] = [];
  let i = 0;
  const n = valsStr.length;

  while (i < n) {
    while (i < n && valsStr[i] !== "(") i++;
    if (i >= n) break;
    i++;
    const row: (string | number | null)[] = [];

    while (i < n && valsStr[i] !== ")") {
      while (i < n && " \t\r\n,".includes(valsStr[i])) i++;
      if (i >= n || valsStr[i] === ")") break;

      if (valsStr[i] === "'") {
        i++;
        let s = "";
        while (i < n) {
          if (valsStr[i] === "\\") {
            i++;
            if (i < n) {
              const c = valsStr[i];
              if (c === "n") s += "\n";
              else if (c === "r") s += "\r";
              else if (c === "t") s += "\t";
              else if (c === "0") s += "\0";
              else s += c;
              i++;
            }
          } else if (valsStr[i] === "'") {
            if (i + 1 < n && valsStr[i + 1] === "'") {
              s += "'";
              i += 2;
            } else {
              i++;
              break;
            }
          } else {
            s += valsStr[i];
            i++;
          }
        }
        row.push(s);
      } else {
        const start = i;
        while (i < n && valsStr[i] !== "," && valsStr[i] !== ")") i++;
        const token = valsStr.slice(start, i).trim();
        if (token.toUpperCase() === "NULL") row.push(null);
        else if (token.includes(".")) row.push(Number(token));
        else row.push(parseInt(token, 10));
      }
    }
    if (i < n && valsStr[i] === ")") i++;
    rows.push(row);
  }
  return rows;
}

function localizarArchivoDumpSQL(): string | null {
  const posiblesRutas = [
    path.resolve(process.cwd(), "prisma", "seed-data.sql"),
    path.resolve(process.cwd(), "prisma", "viejo_2.sql"),
    path.resolve(process.cwd(), "prisma", "viejo.sql"),
    path.resolve(process.cwd(), "viejo_2.sql"),
    path.resolve(process.cwd(), "viejo.sql"),
  ];
  return posiblesRutas.find((ruta) => fs.existsSync(ruta)) ?? null;
}

function normalizarCodigoPuestoSeed(
  codigoRaw: string,
  naveId: string,
  actividadComerciante?: string
): string {
  let cod = (codigoRaw || "").trim();

  if (naveId === "ambulantes") {
    const u = cod.toUpperCase();
    if (!u || u === "NULL" || u === "S/N" || u === "SN" || u === "-") {
      return "0";
    }
    return cod;
  }

  if (naveId === "nave-c" && /^\d{1,2}$/.test(cod)) {
    cod = cod.padStart(3, "0");
  }

  if (naveId === "nave-p") {
    if (cod.toUpperCase().includes("N-P-119")) cod = "N-P-119";
    else if (cod.toUpperCase().includes("N-P-01")) cod = "N-P-01";
  }

  if (actividadComerciante) {
    cod = aplicarSufijoVehiculoPorActividad(cod, actividadComerciante);
  }

  return cod;
}

function generarPlanoVacio(filas: number, columnas: number): CeldaPlanoNave[] {
  const celdas: CeldaPlanoNave[] = [];
  for (let r = 0; r < filas; r++) {
    for (let c = 0; c < columnas; c++) {
      celdas.push({ fila: r, columna: c, tipo: "VACIO", rowSpan: 1, colSpan: 1 });
    }
  }
  return celdas;
}

function construirPlanoAnexoDemo(): { filas: number; columnas: number; celdas: CeldaPlanoNave[] } {
  const filas = 6;
  const columnas = 8;
  const celdas = generarPlanoVacio(filas, columnas);
  const setCelda = (celda: CeldaPlanoNave) => {
    const idx = celdas.findIndex((c) => c.fila === celda.fila && c.columna === celda.columna);
    if (idx !== -1) celdas[idx] = celda;
  };

  setCelda({
    fila: 0,
    columna: 0,
    tipo: "DELIMITACION",
    texto: "INGRESO NORTE — SECTOR ANEXO",
    subtexto: "Control vehicular",
    colorZona: "azul",
    colSpan: 4,
    rowSpan: 1,
  });
  setCelda({
    fila: 0,
    columna: 4,
    tipo: "PARQUEADERO",
    texto: "ZONA DE CARGA Y DESCARGA",
    subtexto: "Cap. 6 camiones",
    colorZona: "naranja",
    colSpan: 3,
    rowSpan: 1,
  });
  setCelda({
    fila: 0,
    columna: 7,
    tipo: "BANO",
    texto: "SSHH",
    subtexto: "Batería Sanitaria",
    colorZona: "azul",
    rowSpan: 2,
    colSpan: 1,
  });

  setCelda({
    fila: 2,
    columna: 0,
    tipo: "PUESTO",
    codigoPuesto: "ANEXO-01",
    texto: "ANEXO-01",
    colorZona: "verde",
    rowSpan: 2,
    colSpan: 1,
  });
  setCelda({
    fila: 2,
    columna: 1,
    tipo: "PUESTO",
    codigoPuesto: "ANEXO-02",
    texto: "ANEXO-02",
    colorZona: "amarillo",
    rowSpan: 2,
    colSpan: 1,
  });
  setCelda({
    fila: 2,
    columna: 2,
    tipo: "PUESTO",
    codigoPuesto: "ANEXO-03",
    texto: "ANEXO-03",
    colorZona: "rosado",
    rowSpan: 1,
    colSpan: 2,
  });
  setCelda({
    fila: 2,
    columna: 4,
    tipo: "PUESTO",
    codigoPuesto: "ANEXO-04",
    texto: "ANEXO-04",
    colorZona: "naranja",
  });
  setCelda({
    fila: 2,
    columna: 5,
    tipo: "PUESTO",
    codigoPuesto: "ANEXO-05",
    texto: "ANEXO-05",
    colorZona: "gris",
  });
  setCelda({
    fila: 3,
    columna: 2,
    tipo: "PUESTO",
    codigoPuesto: "ANEXO-06",
    texto: "ANEXO-06",
    colorZona: "verde",
  });
  setCelda({
    fila: 3,
    columna: 3,
    tipo: "PUESTO",
    codigoPuesto: "ANEXO-07",
    texto: "ANEXO-07",
    colorZona: "azul",
  });
  setCelda({
    fila: 3,
    columna: 4,
    tipo: "PUESTO",
    codigoPuesto: "ANEXO-08",
    texto: "ANEXO-08",
    colorZona: "amarillo",
  });
  setCelda({
    fila: 4,
    columna: 0,
    tipo: "ANOTACION",
    texto: "SECTOR EN READECUACIÓN TÉCNICA",
    subtexto: "Resolución Administrativa EP-EMA-2026",
    colorZona: "amarillo",
    colSpan: 4,
    rowSpan: 1,
  });

  return { filas, columnas, celdas };
}

// ── 3. Definición de Usuarios Institucionales de Prueba (Todos los Roles) ────

interface UsuarioSeedSpec {
  id: string;
  cedula: string;
  nombres: string;
  apellidos: string;
  correo: string;
  rol: Rol;
  passwordPlano: string;
  estado: EstadoUsuario;
  mustChangePassword: boolean;
  navesAsignadas: string[];
  nota: string;
}

function construirUsuariosSeed(): UsuarioSeedSpec[] {
  const superId = process.env.SUPERADMIN_ID || "u-super";
  const superCedula = process.env.SUPERADMIN_CEDULA || "admin";
  const superNombres = process.env.SUPERADMIN_NOMBRES || "Administrador";
  const superApellidos = process.env.SUPERADMIN_APELLIDOS || "Sistema";
  const superCorreo = process.env.SUPERADMIN_CORREO || "sistema.epema@gmail.com";
  const superPass = process.env.SUPERADMIN_PASSWORD || "Ravine.Snooze.Cover9.Defendant";

  return [
    {
      id: superId,
      cedula: superCedula,
      nombres: superNombres,
      apellidos: superApellidos,
      correo: superCorreo,
      rol: "SUPERADMIN",
      passwordPlano: superPass,
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: [],
      nota: "SUPERADMIN oficial (.env)",
    },
    {
      id: "u-dev-super-2",
      cedula: generarCedulaEcuatorianaValida(18, 100101),
      nombres: "Esteban Patricio",
      apellidos: "Cárdenas Holguín",
      correo: "superadmin.respaldo@ep-ema.gob.ec",
      rol: "SUPERADMIN",
      passwordPlano: "Epema.Super2026!",
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: [],
      nota: "Segundo SUPERADMIN de respaldo",
    },
    {
      id: "u-dev-tic-1",
      cedula: generarCedulaEcuatorianaValida(18, 200101),
      nombres: "Carlos Andrés",
      apellidos: "Mendoza Pazmiño",
      correo: "tic.soporte@ep-ema.gob.ec",
      rol: "TIC",
      passwordPlano: "Epema.Tic2026!",
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: [],
      nota: "Técnico TIC activo",
    },
    {
      id: "u-dev-tic-2",
      cedula: generarCedulaEcuatorianaValida(18, 200102),
      nombres: "Gabriela Fernanda",
      apellidos: "Paredes Núñez",
      correo: "tic.inactivo@ep-ema.gob.ec",
      rol: "TIC",
      passwordPlano: "Epema.Tic2026!",
      estado: "Deshabilitado",
      mustChangePassword: false,
      navesAsignadas: [],
      nota: "Usuario TIC deshabilitado (login bloqueado)",
    },
    {
      id: "u-dev-dir-1",
      cedula: generarCedulaEcuatorianaValida(18, 300101),
      nombres: "Marco Antonio",
      apellidos: "Villacís Barrera",
      correo: "director.comercial@ep-ema.gob.ec",
      rol: "DIRECTOR",
      passwordPlano: "Epema.Director2026!",
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: [],
      nota: "Director Comercial activo (firmante de reportes)",
    },
    {
      id: "u-dev-dir-2",
      cedula: generarCedulaEcuatorianaValida(17, 300102),
      nombres: "Verónica Alexandra",
      apellidos: "Castro Freire",
      correo: "subdireccion.comercial@ep-ema.gob.ec",
      rol: "DIRECTOR",
      passwordPlano: "Epema.Director2026!",
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: [],
      nota: "Segunda Directora Comercial activa",
    },
    {
      id: "u-dev-jefe-1",
      cedula: generarCedulaEcuatorianaValida(18, 400101),
      nombres: "Luis Fernando",
      apellidos: "Naranjo Cobo",
      correo: "jefe.operativo@ep-ema.gob.ec",
      rol: "JEFE_OPERATIVO",
      passwordPlano: "Epema.JefeOp2026!",
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: [],
      nota: "Jefe Operativo activo (firmante de reportes)",
    },
    {
      id: "u-dev-jefe-2",
      cedula: generarCedulaEcuatorianaValida(5, 400102),
      nombres: "Patricia Isabel",
      apellidos: "Vásquez Toro",
      correo: "coordinacion.operativa@ep-ema.gob.ec",
      rol: "JEFE_OPERATIVO",
      passwordPlano: "Epema.JefeOp2026!",
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: [],
      nota: "Segunda Jefa Operativa activa",
    },
    // ── 6 Supervisores Activos + 1 Inactivo ──
    {
      id: "u-dev-sup-1",
      cedula: generarCedulaEcuatorianaValida(18, 500101),
      nombres: "María Elena",
      apellidos: "Torres Guzmán",
      correo: "maria.torres@ep-ema.gob.ec",
      rol: "SUPERVISOR",
      passwordPlano: "Epema.Sup2026!",
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: ["nave-a", "nave-b", "nave-e", "nave-i"],
      nota: "Supervisora activa (4 naves; incluye nave compartida y reemplazo)",
    },
    {
      id: "u-dev-sup-2",
      cedula: generarCedulaEcuatorianaValida(18, 500102),
      nombres: "Diego Mauricio",
      apellidos: "Quintero Morales",
      correo: "diego.quintero@ep-ema.gob.ec",
      rol: "SUPERVISOR",
      passwordPlano: "Epema.Sup2026!",
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: ["nave-b", "nave-g", "nave-auto"],
      nota: "Supervisor activo (comisión de servicio reciente)",
    },
    {
      id: "u-dev-sup-3",
      cedula: generarCedulaEcuatorianaValida(18, 500103),
      nombres: "Rosa Angélica",
      apellidos: "Salazar Chicaiza",
      correo: "rosa.salazar@ep-ema.gob.ec",
      rol: "SUPERVISOR",
      passwordPlano: "Epema.Sup2026!",
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: ["nave-c", "nave-d", "nave-nh"],
      nota: "Supervisora activa (incluye NAVE Ñ y calamidad puntual)",
    },
    {
      id: "u-dev-sup-4",
      cedula: generarCedulaEcuatorianaValida(6, 500104),
      nombres: "Jorge Eduardo",
      apellidos: "Tamayo Velasco",
      correo: "jorge.tamayo@ep-ema.gob.ec",
      rol: "SUPERVISOR",
      passwordPlano: "Epema.Sup2026!",
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: ["nave-f", "nave-h", "nave-j"],
      nota: "Supervisor activo (con permiso médico IESS vigente hoy)",
    },
    {
      id: "u-dev-sup-5",
      cedula: generarCedulaEcuatorianaValida(18, 500105),
      nombres: "Lucía del Carmen",
      apellidos: "Ortiz Guamán",
      correo: "lucia.ortiz@ep-ema.gob.ec",
      rol: "SUPERVISOR",
      passwordPlano: "Epema.Sup2026!",
      estado: "Habilitado",
      mustChangePassword: false,
      navesAsignadas: ["nave-k", "nave-p", "ambulantes"],
      nota: "Supervisora activa (reemplaza NAVE J hoy + permiso revocado)",
    },
    {
      id: "u-dev-sup-6",
      cedula: generarCedulaEcuatorianaValida(18, 500106),
      nombres: "Kleber Vinicio",
      apellidos: "Tisalema Lema",
      correo: "kleber.tisalema@ep-ema.gob.ec",
      rol: "SUPERVISOR",
      passwordPlano: "Epema.Sup2026!",
      estado: "Habilitado",
      mustChangePassword: true,
      navesAsignadas: ["nave-l", "nave-n"],
      nota: "Supervisor activo (mustChangePassword=true al primer login)",
    },
    {
      id: "u-dev-sup-inactivo",
      cedula: generarCedulaEcuatorianaValida(18, 500199),
      nombres: "Héctor Bolívar",
      apellidos: "Paredes Jerez",
      correo: "hector.paredes@ep-ema.gob.ec",
      rol: "SUPERVISOR",
      passwordPlano: "Epema.SupInactivo26!",
      estado: "Deshabilitado",
      mustChangePassword: false,
      navesAsignadas: [],
      nota: "Supervisor inactivo / deshabilitado",
    },
  ];
}

// ── 4. Flujo Principal Idempotente de Sembrado ───────────────────────────────

async function main(): Promise<void> {
  console.log("=========================================================================");
  console.log("   EP-EMA — Sembrado Integral de Desarrollo (seed-dev-completo.ts)      ");
  console.log("=========================================================================");

  const { asegurarColacionEspanolEnBD } = await import(
    "../src/infrastructure/database/nave-puestos-sync.service"
  );
  const { obtenerFechaHoyEcuador } = await import(
    "../src/infrastructure/database/daily-attendance.service"
  );
  const { expandirFechasDeRegla } = await import(
    "../src/infrastructure/database/calendario-operativo.service"
  );

  await prisma.$connect();
  await asegurarColacionEspanolEnBD(true);

  const hoyStr = obtenerFechaHoyEcuador();
  const hoyDate = parseISO(hoyStr);
  const fmt = (d: Date) => format(d, "yyyy-MM-dd");

  console.log(`Fecha oficial Ecuador (America/Guayaquil): ${hoyStr}`);

  // ── Paso 1: Limpieza controlada respetando integridad referencial ──────────
  console.log("Limpiando datos previos en orden estricto de dependencias FK...");
  await prisma.coberturaNaveSupervisor.deleteMany({});
  await prisma.permisoSupervisor.deleteMany({});
  await prisma.reglaDiaNoLaborable.deleteMany({});
  await prisma.auditoriaRegistro.deleteMany({});
  await prisma.sesionControlSupervisor.deleteMany({});
  await prisma.registroAsistencia.deleteMany({});
  await prisma.puesto.deleteMany({});
  await prisma.planoNave.deleteMany({});
  await prisma.comerciante.deleteMany({});
  await prisma.nave.deleteMany({});
  await prisma.usuario.deleteMany({});

  // ── Paso 2: Validar políticas de contraseña y crear usuarios por rol ──────
  const usuariosSpec = construirUsuariosSeed();
  const hashCache = new Map<string, string>();
  for (const u of usuariosSpec) {
    if (u.rol !== "SUPERADMIN" || u.id !== (process.env.SUPERADMIN_ID || "u-super")) {
      const check = validatePassword(u.passwordPlano);
      if (!check.valid) {
        throw new Error(`Contraseña de prueba inválida para ${u.correo}: ${check.error}`);
      }
    }
    if (!hashCache.has(u.passwordPlano)) {
      hashCache.set(u.passwordPlano, await bcrypt.hash(u.passwordPlano, 10));
    }
  }

  for (let idx = 0; idx < usuariosSpec.length; idx++) {
    const u = usuariosSpec[idx];
    await prisma.usuario.create({
      data: {
        id: u.id,
        cedula: u.cedula,
        nombres: u.nombres,
        apellidos: u.apellidos,
        correo: u.correo,
        rol: u.rol,
        mustChangePassword: u.mustChangePassword,
        passwordHash: hashCache.get(u.passwordPlano)!,
        navesAsignadas: u.navesAsignadas as unknown as Prisma.InputJsonValue,
        estado: u.estado,
        creadoEn: subDays(hoyDate, 45 - idx),
      },
    });
  }
  console.log(`Usuarios creados: ${usuariosSpec.length} (todos los roles cubiertos).`);

  // Construir mapa inverso naveId -> nombres de supervisores activos (sincronía bidireccional)
  const supervisoresPorNave = new Map<string, string[]>();
  for (const u of usuariosSpec) {
    if (u.rol === "SUPERVISOR" && u.estado === "Habilitado") {
      const nombreFull = `${u.nombres} ${u.apellidos}`.replace(/\s+/g, " ").trim();
      for (const nId of u.navesAsignadas) {
        const lista = supervisoresPorNave.get(nId) || [];
        if (!lista.includes(nombreFull)) lista.push(nombreFull);
        supervisoresPorNave.set(nId, lista);
      }
    }
  }

  // ── Paso 3: Cargar Naves, Planos, Puestos y Comerciantes Maestros ─────────
  const rutaJsonPlanos = path.resolve(process.cwd(), "prisma", "seed-planos.json");
  const mapaPlanosJson: Record<string, { filas: number; columnas: number; celdas: CeldaPlanoNave[] }> =
    fs.existsSync(rutaJsonPlanos)
      ? JSON.parse(fs.readFileSync(rutaJsonPlanos, "utf-8"))
      : {};

  const rutaDumpSQL = localizarArchivoDumpSQL();
  const tablasSQL: Record<string, (string | number | null)[][]> = {};

  if (rutaDumpSQL) {
    console.log(`Extrayendo catálogo real desde ${path.basename(rutaDumpSQL)}...`);
    const sqlContent = fs.readFileSync(rutaDumpSQL, "utf-8");
    const regexInsert = /INSERT INTO `(\w+)`(?:\s*\([^)]+\))?\s*VALUES\s*([\s\S]*?);\r?\n/g;
    let match: RegExpExecArray | null;
    while ((match = regexInsert.exec(sqlContent)) !== null) {
      const table = match[1];
      if (!tablasSQL[table]) tablasSQL[table] = [];
      tablasSQL[table].push(...parseMySQLValues(match[2]));
    }
  }

  const planosDesdeSQL = new Map<string, { filas: number; columnas: number; celdas: CeldaPlanoNave[] }>();
  if (tablasSQL["planos_naves"]) {
    for (const row of tablasSQL["planos_naves"]) {
      const naveId = String(row[1]);
      const filas = Number(row[2]) || 12;
      const columnas = Number(row[3]) || 12;
      const rawJson = String(row[4] || "[]");
      try {
        const celdas: CeldaPlanoNave[] = JSON.parse(rawJson);
        if (naveId === "nave-p") {
          for (const celda of celdas) {
            if (celda.tipo === "PUESTO" && celda.codigoPuesto) {
              const norm = normalizarCodigoPuestoSeed(celda.codigoPuesto, "nave-p");
              celda.codigoPuesto = norm;
              celda.texto = norm;
            }
          }
        }
        planosDesdeSQL.set(naveId, { filas, columnas, celdas });
      } catch {
        // Ignorar JSON malformado
      }
    }
  }

  // Ordenar para garantizar NAVE A primera en consultas ordenadas por creadoEn ASC
  const navesOrdenadas = [...NAVES_MAESTRAS].sort((a, b) => {
    if (a.id === "nave-a") return -1;
    if (b.id === "nave-a") return 1;
    return a.nombre.localeCompare(b.nombre, "es");
  });

  const baseMs = Date.now() - 120_000;
  for (let i = 0; i < navesOrdenadas.length; i++) {
    const naveDef = navesOrdenadas[i];
    const planoInfo = planosDesdeSQL.get(naveDef.id) || mapaPlanosJson[naveDef.id];
    const filas = planoInfo ? planoInfo.filas : naveDef.filasPlano;
    const columnas = planoInfo ? planoInfo.columnas : naveDef.columnasPlano;
    const celdas: CeldaPlanoNave[] = planoInfo
      ? planoInfo.celdas
      : generarPlanoVacio(filas, columnas);

    const supervisoresNave = supervisoresPorNave.get(naveDef.id) || [];

    await prisma.nave.create({
      data: {
        id: naveDef.id,
        nombre: naveDef.nombre,
        cantidadPuestos: naveDef.cantidadPuestos,
        limitePuestos: naveDef.cantidadPuestos,
        supervisores: supervisoresNave as unknown as Prisma.InputJsonValue,
        estadoRegistro: "Habilitado",
        creadoEn: new Date(baseMs + i * 1000),
      },
    });

    await prisma.planoNave.create({
      data: {
        id: detUuid(`plano-${naveDef.id}`),
        naveId: naveDef.id,
        filas,
        columnas,
        planoJson: celdas as unknown as Prisma.InputJsonValue,
      },
    });
  }

  // Nave adicional en estado Deshabilitado con croquis demostrativo de las 6 herramientas
  const NAVE_DEMO_ID = "nave-anexo-mantenimiento";
  const NAVE_DEMO_NOMBRE = "SECTOR ANEXO DEMO";
  const planoAnexo = construirPlanoAnexoDemo();
  await prisma.nave.create({
    data: {
      id: NAVE_DEMO_ID,
      nombre: NAVE_DEMO_NOMBRE,
      cantidadPuestos: 8,
      limitePuestos: 8,
      supervisores: [] as unknown as Prisma.InputJsonValue,
      estadoRegistro: "Deshabilitado",
      creadoEn: new Date(baseMs + navesOrdenadas.length * 1000),
    },
  });
  await prisma.planoNave.create({
    data: {
      id: detUuid(`plano-${NAVE_DEMO_ID}`),
      naveId: NAVE_DEMO_ID,
      filas: planoAnexo.filas,
      columnas: planoAnexo.columnas,
      planoJson: planoAnexo.celdas as unknown as Prisma.InputJsonValue,
    },
  });

  // Insertar puestos y comerciantes del dump SQL real
  const comerciantesBatch: Prisma.ComercianteCreateManyInput[] = [];
  const puestosBatch: Prisma.PuestoCreateManyInput[] = [];
  const comerciantesInsertados = new Set<string>();

  if (tablasSQL["puestos"] && tablasSQL["comerciantes"]) {
    const comerciantesMap = new Map<string, (string | number | null)[]>();
    for (const cRow of tablasSQL["comerciantes"]) {
      comerciantesMap.set(String(cRow[0]), cRow);
    }

    for (const pRow of tablasSQL["puestos"]) {
      const puestoId = String(pRow[0]);
      const codigoOriginal = String(pRow[1] ?? "");
      const naveId = String(pRow[2]);
      const estadoRaw = String(pRow[3]) as "Ocupado" | "Vacante";
      const comercianteId = pRow[4] ? String(pRow[4]) : null;

      if (naveId === "nave-g" && codigoOriginal === "1" && !comercianteId) {
        continue;
      }

      const comRow = comercianteId ? comerciantesMap.get(comercianteId) : undefined;
      const actividadCom = comRow ? String(comRow[4] || "General") : undefined;
      const codigoNormalizado = normalizarCodigoPuestoSeed(codigoOriginal, naveId, actividadCom);

      if (comRow && comercianteId && !comerciantesInsertados.has(comercianteId)) {
        comerciantesInsertados.add(comercianteId);
        const ciuRaw = String(comRow[1] || "S/N").trim();
        comerciantesBatch.push({
          idInterno: comercianteId,
          ciu: !ciuRaw || ciuRaw === "-" ? "S/N" : ciuRaw,
          cedula: String(comRow[2] || ""),
          contribuyente: String(comRow[3] || "SIN NOMBRE"),
          actividad: actividadCom || "General",
          puestoId: codigoNormalizado,
          nave: String(comRow[6] || ""),
          estadoRegistro: String(comRow[7]) === "Deshabilitado" ? "Deshabilitado" : "Habilitado",
          creadoPor: comRow[8] ? String(comRow[8]) : "seed-dev-completo",
        });
      }

      puestosBatch.push({
        id: puestoId,
        codigo: codigoNormalizado,
        naveId,
        estado: comRow ? "Ocupado" : estadoRaw === "Ocupado" ? "Vacante" : estadoRaw,
        comercianteId: comRow ? comercianteId : null,
      });
    }
  } else {
    // Fallback si no existiera dump SQL: generar puestos desde seed-planos.json
    const todosPlanos = await prisma.planoNave.findMany({
      where: { naveId: { not: NAVE_DEMO_ID } },
    });
    for (const pl of todosPlanos) {
      const celdas = (pl.planoJson as unknown as CeldaPlanoNave[]) || [];
      const vistos = new Set<string>();
      for (const c of celdas) {
        if (c.tipo === "PUESTO" && c.codigoPuesto) {
          const cod = c.codigoPuesto.trim();
          if (cod && !vistos.has(cod)) {
            vistos.add(cod);
            puestosBatch.push({
              id: detUuid(`puesto-fallback-${pl.naveId}-${cod}`),
              codigo: cod,
              naveId: pl.naveId,
              estado: "Vacante",
              comercianteId: null,
            });
          }
        }
      }
    }
  }

  // ── Paso 4: Casos Borde de Comerciantes (Cédulas válidas EC, Giros Variados,
  //            Multi-Puesto, Reubicaciones, Deshabilitados y Eliminados) ────
  const cedulaMultiPuesto = generarCedulaEcuatorianaValida(18, 880001);
  const cedulaReubicado = generarCedulaEcuatorianaValida(18, 880002);
  const cedulaSuspendido1 = generarCedulaEcuatorianaValida(5, 880003);
  const cedulaSuspendido2 = generarCedulaEcuatorianaValida(6, 880004);
  const cedulaEliminado1 = generarCedulaEcuatorianaValida(17, 880005);
  const cedulaEliminado2 = generarCedulaEcuatorianaValida(18, 880006);

  const idComAnexo1 = detUuid("com-dev-anexo-1");
  const idComAnexo2 = detUuid("com-dev-anexo-2");
  const idComAnexo3 = detUuid("com-dev-anexo-3");
  const idComSusp1 = detUuid("com-dev-suspendido-carnicos");
  const idComSusp2 = detUuid("com-dev-suspendido-lacteos");
  const idComElim1 = detUuid("com-dev-eliminado-mariscos");
  const idComElim2 = detUuid("com-dev-eliminado-textiles");

  const comerciantesExtra: Prisma.ComercianteCreateManyInput[] = [
    // Caso multi-puesto activo (misma cédula ecuatoriana válida ocupando ANEXO-01 y ANEXO-02)
    {
      idInterno: idComAnexo1,
      ciu: "CIU-DEV-9001",
      cedula: cedulaMultiPuesto,
      contribuyente: "QUISPE CHASI SEGUNDO MANUEL",
      actividad: "GRANOS SECOS Y LEGUMINOSAS",
      puestoId: "ANEXO-01",
      nave: NAVE_DEMO_NOMBRE,
      estadoRegistro: "Habilitado",
      creadoPor: "Luis Fernando Naranjo Cobo (JEFE_OPERATIVO)",
    },
    {
      idInterno: idComAnexo2,
      ciu: "CIU-DEV-9001",
      cedula: cedulaMultiPuesto,
      contribuyente: "QUISPE CHASI SEGUNDO MANUEL",
      actividad: "HORTALIZAS Y TUBÉRCULOS",
      puestoId: "ANEXO-02",
      nave: NAVE_DEMO_NOMBRE,
      estadoRegistro: "Habilitado",
      creadoPor: "Luis Fernando Naranjo Cobo (JEFE_OPERATIVO)",
    },
    // Caso reubicado activo
    {
      idInterno: idComAnexo3,
      ciu: "CIU-DEV-9002",
      cedula: cedulaReubicado,
      contribuyente: "TENELEMA GUAMÁN MARTHA CECILIA",
      actividad: "TEXTILES Y CONFECCIONES POPULARES",
      puestoId: "ANEXO-03",
      nave: NAVE_DEMO_NOMBRE,
      estadoRegistro: "Habilitado",
      creadoPor: "Marco Antonio Villacís Barrera (DIRECTOR)",
      modificadoPor: "Reubicada desde NAVE C (Puesto 077) -> SECTOR ANEXO DEMO (ANEXO-03)",
    },
    // Comerciantes deshabilitados / suspendidos (puesto liberado)
    {
      idInterno: idComSusp1,
      ciu: "CIU-DEV-9003",
      cedula: cedulaSuspendido1,
      contribuyente: "CAICEDO MORENO RODRIGO FERNANDO",
      actividad: "CÁRNICOS Y EMBUTIDOS",
      puestoId: null,
      nave: "NAVE D",
      estadoRegistro: "Deshabilitado",
      creadoPor: "Carlos Andrés Mendoza Pazmiño (TIC)",
      modificadoPor: "Suspensión temporal por mora en canon municipal",
      deshabilitadoPor: "Marco Antonio Villacís Barrera (DIRECTOR)",
    },
    {
      idInterno: idComSusp2,
      ciu: "CIU-DEV-9004",
      cedula: cedulaSuspendido2,
      contribuyente: "LÓPEZ TOAPANTA BLANCA LUCÍA",
      actividad: "LÁCTEOS Y QUESOS ARTESANALES",
      puestoId: null,
      nave: "NAVE F",
      estadoRegistro: "Deshabilitado",
      creadoPor: "Carlos Andrés Mendoza Pazmiño (TIC)",
      deshabilitadoPor: "Luis Fernando Naranjo Cobo (JEFE_OPERATIVO)",
    },
    // Comerciantes con borrado lógico (eliminadoEn != null) e historial en puestos hoy vacantes
    {
      idInterno: idComElim1,
      ciu: "CIU-DEV-9005",
      cedula: cedulaEliminado1,
      contribuyente: "DELGADO ZAMBRANO CARLOS JULIO",
      actividad: "MARISCOS Y PRODUCTOS DEL MAR",
      puestoId: null,
      nave: "NAVE C",
      estadoRegistro: "Deshabilitado",
      eliminadoEn: subDays(hoyDate, 15),
      creadoPor: "Administrador Sistema (SUPERADMIN)",
      deshabilitadoPor: "Carlos Andrés Mendoza Pazmiño (TIC)",
    },
    {
      idInterno: idComElim2,
      ciu: "CIU-DEV-9006",
      cedula: cedulaEliminado2,
      contribuyente: "SÁNCHEZ VARGAS GLORIA PATRICIA",
      actividad: "TEXTILES Y CALZADO NACIONAL",
      puestoId: null,
      nave: "NAVE L",
      estadoRegistro: "Deshabilitado",
      eliminadoEn: subDays(hoyDate, 9),
      creadoPor: "Administrador Sistema (SUPERADMIN)",
      deshabilitadoPor: "Luis Fernando Naranjo Cobo (JEFE_OPERATIVO)",
    },
  ];

  comerciantesBatch.push(...comerciantesExtra);

  // Puestos de SECTOR ANEXO DEMO (3 Ocupado + 5 Vacante = 8 puestos exactos)
  const puestosAnexo: Prisma.PuestoCreateManyInput[] = [
    {
      id: detUuid("puesto-anexo-01"),
      codigo: "ANEXO-01",
      naveId: NAVE_DEMO_ID,
      estado: "Ocupado",
      comercianteId: idComAnexo1,
    },
    {
      id: detUuid("puesto-anexo-02"),
      codigo: "ANEXO-02",
      naveId: NAVE_DEMO_ID,
      estado: "Ocupado",
      comercianteId: idComAnexo2,
    },
    {
      id: detUuid("puesto-anexo-03"),
      codigo: "ANEXO-03",
      naveId: NAVE_DEMO_ID,
      estado: "Ocupado",
      comercianteId: idComAnexo3,
    },
    {
      id: detUuid("puesto-anexo-04"),
      codigo: "ANEXO-04",
      naveId: NAVE_DEMO_ID,
      estado: "Vacante",
      comercianteId: null,
    },
    {
      id: detUuid("puesto-anexo-05"),
      codigo: "ANEXO-05",
      naveId: NAVE_DEMO_ID,
      estado: "Vacante",
      comercianteId: null,
    },
    {
      id: detUuid("puesto-anexo-06"),
      codigo: "ANEXO-06",
      naveId: NAVE_DEMO_ID,
      estado: "Vacante",
      comercianteId: null,
    },
    {
      id: detUuid("puesto-anexo-07"),
      codigo: "ANEXO-07",
      naveId: NAVE_DEMO_ID,
      estado: "Vacante",
      comercianteId: null,
    },
    {
      id: detUuid("puesto-anexo-08"),
      codigo: "ANEXO-08",
      naveId: NAVE_DEMO_ID,
      estado: "Vacante",
      comercianteId: null,
    },
  ];
  puestosBatch.push(...puestosAnexo);

  for (let i = 0; i < comerciantesBatch.length; i += 250) {
    await prisma.comerciante.createMany({ data: comerciantesBatch.slice(i, i + 250) });
  }
  for (let i = 0; i < puestosBatch.length; i += 250) {
    await prisma.puesto.createMany({ data: puestosBatch.slice(i, i + 250) });
  }

  // Sincronizar capacidad real tras normalización en las 27 naves reales
  for (const naveDef of NAVES_MAESTRAS) {
    const totalReal = await prisma.puesto.count({ where: { naveId: naveDef.id } });
    if (totalReal > 0 && totalReal !== naveDef.cantidadPuestos) {
      await prisma.nave.update({
        where: { id: naveDef.id },
        data: { cantidadPuestos: totalReal, limitePuestos: totalReal },
      });
    }
  }

  console.log(
    `Estructura física lista: ${navesOrdenadas.length + 1} Naves (${navesOrdenadas.length} activas + 1 demo deshabilitada), ${puestosBatch.length} Puestos y ${comerciantesBatch.length} Comerciantes.`
  );

  // ── Paso 5: Reglas de Días No Laborables (Pasados, Recurrentes y Futuros) ─
  const diaHoySemana = hoyDate.getDay();
  // Elegir domingo (0) si hoy no es domingo, o lunes (1) si hoy es domingo,
  // para asegurar que HOY permanezca laborable y editable en pruebas en vivo.
  const diaRecurrente = diaHoySemana === 0 ? 1 : 0;
  const etiquetaDiaRecurrente = diaRecurrente === 0 ? "Domingos" : "Lunes";

  interface ReglaSeedDef {
    id: string;
    motivo: string;
    tipoRegla: "DIA_UNICO" | "RANGO_CONTINUO" | "RECURRENTE_SEMANAL";
    fechaInicio: string;
    fechaFin: string;
    diasSemana: number[];
    aplicaTodasNaves: boolean;
    navesIds: string[];
    navesNombres: string[];
    creadoPorId: string;
    creadoPorNombre: string;
    diasAtrasCreado: number;
  }

  const reglasDefs: ReglaSeedDef[] = [
    {
      id: detUuid("regla-global-fumigacion-pasada"),
      motivo: "Cierre Global: Fumigación, desratización y desinfección integral del mercado",
      tipoRegla: "RANGO_CONTINUO",
      fechaInicio: fmt(subDays(hoyDate, 39)),
      fechaFin: fmt(subDays(hoyDate, 38)),
      diasSemana: [],
      aplicaTodasNaves: true,
      navesIds: [],
      navesNombres: [],
      creadoPorId: "u-dev-jefe-1",
      creadoPorNombre: "Luis Fernando Naranjo Cobo",
      diasAtrasCreado: 42,
    },
    {
      id: detUuid("regla-global-feriado-pasado"),
      motivo: "Feriado Cívico Local — Independencia de Ambato / Conmemoración Oficial",
      tipoRegla: "DIA_UNICO",
      fechaInicio: fmt(subDays(hoyDate, 24)),
      fechaFin: fmt(subDays(hoyDate, 24)),
      diasSemana: [],
      aplicaTodasNaves: true,
      navesIds: [],
      navesNombres: [],
      creadoPorId: "u-dev-dir-1",
      creadoPorNombre: "Marco Antonio Villacís Barrera",
      diasAtrasCreado: 30,
    },
    {
      id: detUuid("regla-nave-limpieza-pasada"),
      motivo: "Mantenimiento eléctrico y lavado de cubiertas (NAVE A y NAVE B)",
      tipoRegla: "DIA_UNICO",
      fechaInicio: fmt(subDays(hoyDate, 11)),
      fechaFin: fmt(subDays(hoyDate, 11)),
      diasSemana: [],
      aplicaTodasNaves: false,
      navesIds: ["nave-a", "nave-b"],
      navesNombres: ["NAVE A", "NAVE B"],
      creadoPorId: "u-dev-jefe-1",
      creadoPorNombre: "Luis Fernando Naranjo Cobo",
      diasAtrasCreado: 15,
    },
    {
      id: detUuid("regla-nave-nh-reparacion"),
      motivo: "Reparación de tubería matriz y sellado epóxico en NAVE Ñ",
      tipoRegla: "DIA_UNICO",
      fechaInicio: fmt(subDays(hoyDate, 5)),
      fechaFin: fmt(subDays(hoyDate, 5)),
      diasSemana: [],
      aplicaTodasNaves: false,
      navesIds: ["nave-nh"],
      navesNombres: ["NAVE Ñ"],
      creadoPorId: "u-dev-jefe-2",
      creadoPorNombre: "Patricia Isabel Vásquez Toro",
      diasAtrasCreado: 7,
    },
    {
      id: detUuid("regla-semanal-ambulantes-auto"),
      motivo: `Limpieza semanal recurrente sector exterior (${etiquetaDiaRecurrente})`,
      tipoRegla: "RECURRENTE_SEMANAL",
      fechaInicio: fmt(subDays(hoyDate, 35)),
      fechaFin: fmt(addDays(hoyDate, 28)),
      diasSemana: [diaRecurrente],
      aplicaTodasNaves: false,
      navesIds: ["ambulantes", "nave-auto"],
      navesNombres: ["AMBULANTES", "NAVE AUTO"],
      creadoPorId: "u-dev-dir-1",
      creadoPorNombre: "Marco Antonio Villacís Barrera",
      diasAtrasCreado: 36,
    },
    {
      id: detUuid("regla-global-feriado-futuro"),
      motivo: "Feriado Nacional Programado — Cierre Institucional Total",
      tipoRegla: "DIA_UNICO",
      fechaInicio: fmt(addDays(hoyDate, 10)),
      fechaFin: fmt(addDays(hoyDate, 10)),
      diasSemana: [],
      aplicaTodasNaves: true,
      navesIds: [],
      navesNombres: [],
      creadoPorId: process.env.SUPERADMIN_ID || "u-super",
      creadoPorNombre: `${process.env.SUPERADMIN_NOMBRES || "Administrador"} ${process.env.SUPERADMIN_APELLIDOS || "Sistema"}`.trim(),
      diasAtrasCreado: 3,
    },
    {
      id: detUuid("regla-nave-fumigacion-futura"),
      motivo: "Fumigación preventiva programada (NAVE C y NAVE D)",
      tipoRegla: "RANGO_CONTINUO",
      fechaInicio: fmt(addDays(hoyDate, 18)),
      fechaFin: fmt(addDays(hoyDate, 19)),
      diasSemana: [],
      aplicaTodasNaves: false,
      navesIds: ["nave-c", "nave-d"],
      navesNombres: ["NAVE C", "NAVE D"],
      creadoPorId: "u-dev-jefe-1",
      creadoPorNombre: "Luis Fernando Naranjo Cobo",
      diasAtrasCreado: 1,
    },
  ];

  const diasNoLabGlobales = new Set<string>();
  const diasNoLabPorNave = new Map<string, Set<string>>();

  for (const reg of reglasDefs) {
    const fechasExpandidas = expandirFechasDeRegla({
      tipoRegla: reg.tipoRegla,
      fechaInicio: reg.fechaInicio,
      fechaFin: reg.fechaFin,
      diasSemana: reg.diasSemana,
    });

    await prisma.reglaDiaNoLaborable.create({
      data: {
        id: reg.id,
        motivo: reg.motivo,
        tipoRegla: reg.tipoRegla,
        fechaInicio: reg.fechaInicio,
        fechaFin: reg.fechaFin,
        diasSemana:
          reg.tipoRegla === "RECURRENTE_SEMANAL"
            ? (reg.diasSemana as unknown as Prisma.InputJsonValue)
            : undefined,
        aplicaTodasNaves: reg.aplicaTodasNaves,
        navesIds: reg.aplicaTodasNaves
          ? undefined
          : (reg.navesIds as unknown as Prisma.InputJsonValue),
        navesNombres: reg.aplicaTodasNaves
          ? undefined
          : (reg.navesNombres as unknown as Prisma.InputJsonValue),
        fechasExpandidas: fechasExpandidas as unknown as Prisma.InputJsonValue,
        creadoPorId: reg.creadoPorId,
        creadoPorNombre: reg.creadoPorNombre,
        creadoEn: subDays(hoyDate, reg.diasAtrasCreado),
      },
    });

    for (const f of fechasExpandidas) {
      if (reg.aplicaTodasNaves) {
        diasNoLabGlobales.add(f);
      } else {
        for (const nId of reg.navesIds) {
          const setN = diasNoLabPorNave.get(nId) || new Set<string>();
          setN.add(f);
          diasNoLabPorNave.set(nId, setN);
        }
      }
    }
  }

  const esDiaNoLaborableNave = (naveId: string, fechaStr: string): boolean => {
    if (diasNoLabGlobales.has(fechaStr)) return true;
    return diasNoLabPorNave.get(naveId)?.has(fechaStr) ?? false;
  };

  console.log(`Reglas de Días No Laborables creadas: ${reglasDefs.length} (globales, por nave, pasadas, recurrentes y futuras).`);

  // ── Paso 6: Permisos de Supervisores y Coberturas por Nave ────────────────
  interface PermisoSupSeed {
    id: string;
    supervisorId: string;
    supervisorNombre: string;
    fechaInicio: string;
    fechaFin: string;
    motivo: string;
    estado: "ACTIVO" | "FINALIZADO" | "REVOCADO";
    creadoPorId: string;
    creadoPorNombre: string;
    coberturas: Array<{
      id: string;
      naveId: string;
      naveNombre: string;
      tipoCobertura: "REEMPLAZO_TEMPORAL" | "PERSISTENCIA_AUTOMATICA";
      supervisorReemplazoId?: string;
      supervisorReemplazoNombre?: string;
      estado: "ACTIVO" | "REVOCADO";
    }>;
  }

  const permisosSupDefs: PermisoSupSeed[] = [
    // 1. ACTIVO vigente hoy (cubre ayer, hoy y mañana): Reemplazo en NAVE J + Persistencia en F y H
    {
      id: detUuid("perm-sup-4-medico-vigente"),
      supervisorId: "u-dev-sup-4",
      supervisorNombre: "Jorge Eduardo Tamayo Velasco",
      fechaInicio: fmt(subDays(hoyDate, 2)),
      fechaFin: fmt(addDays(hoyDate, 1)),
      motivo: "Permiso médico IESS — reposo ambulatorio certificado N° IESS-2026-4419",
      estado: "ACTIVO",
      creadoPorId: "u-dev-jefe-1",
      creadoPorNombre: "Luis Fernando Naranjo Cobo",
      coberturas: [
        {
          id: detUuid("cob-sup-4-nave-j"),
          naveId: "nave-j",
          naveNombre: "NAVE J",
          tipoCobertura: "REEMPLAZO_TEMPORAL",
          supervisorReemplazoId: "u-dev-sup-5",
          supervisorReemplazoNombre: "Lucía del Carmen Ortiz Guamán",
          estado: "ACTIVO",
        },
        {
          id: detUuid("cob-sup-4-nave-f"),
          naveId: "nave-f",
          naveNombre: "NAVE F",
          tipoCobertura: "PERSISTENCIA_AUTOMATICA",
          estado: "ACTIVO",
        },
        {
          id: detUuid("cob-sup-4-nave-h"),
          naveId: "nave-h",
          naveNombre: "NAVE H",
          tipoCobertura: "PERSISTENCIA_AUTOMATICA",
          estado: "ACTIVO",
        },
      ],
    },
    // 2. ACTIVO en período pasado reciente (comisión de servicio 2 días cruzando control)
    {
      id: detUuid("perm-sup-2-comision"),
      supervisorId: "u-dev-sup-2",
      supervisorNombre: "Diego Mauricio Quintero Morales",
      fechaInicio: fmt(subDays(hoyDate, 16)),
      fechaFin: fmt(subDays(hoyDate, 15)),
      motivo: "Comisión de servicio institucional — Taller técnico MAGAP Quito",
      estado: "ACTIVO",
      creadoPorId: "u-dev-dir-1",
      creadoPorNombre: "Marco Antonio Villacís Barrera",
      coberturas: [
        {
          id: detUuid("cob-sup-2-nave-g"),
          naveId: "nave-g",
          naveNombre: "NAVE G",
          tipoCobertura: "REEMPLAZO_TEMPORAL",
          supervisorReemplazoId: "u-dev-sup-1",
          supervisorReemplazoNombre: "María Elena Torres Guzmán",
          estado: "ACTIVO",
        },
        {
          id: detUuid("cob-sup-2-nave-auto"),
          naveId: "nave-auto",
          naveNombre: "NAVE AUTO",
          tipoCobertura: "PERSISTENCIA_AUTOMATICA",
          estado: "ACTIVO",
        },
      ],
    },
    // 3. ACTIVO puntual de 1 solo día (calamidad doméstica)
    {
      id: detUuid("perm-sup-3-calamidad"),
      supervisorId: "u-dev-sup-3",
      supervisorNombre: "Rosa Angélica Salazar Chicaiza",
      fechaInicio: fmt(subDays(hoyDate, 9)),
      fechaFin: fmt(subDays(hoyDate, 9)),
      motivo: "Calamidad doméstica familiar — respaldo Oficio TH-EPEMA-084",
      estado: "ACTIVO",
      creadoPorId: "u-dev-jefe-1",
      creadoPorNombre: "Luis Fernando Naranjo Cobo",
      coberturas: [
        {
          id: detUuid("cob-sup-3-nave-c"),
          naveId: "nave-c",
          naveNombre: "NAVE C",
          tipoCobertura: "PERSISTENCIA_AUTOMATICA",
          estado: "ACTIVO",
        },
        {
          id: detUuid("cob-sup-3-nave-d"),
          naveId: "nave-d",
          naveNombre: "NAVE D",
          tipoCobertura: "PERSISTENCIA_AUTOMATICA",
          estado: "ACTIVO",
        },
        {
          id: detUuid("cob-sup-3-nave-nh"),
          naveId: "nave-nh",
          naveNombre: "NAVE Ñ",
          tipoCobertura: "PERSISTENCIA_AUTOMATICA",
          estado: "ACTIVO",
        },
      ],
    },
    // 4. FINALIZADO (vacaciones históricas cerradas hace más de 30 días)
    {
      id: detUuid("perm-sup-1-vacaciones-finalizado"),
      supervisorId: "u-dev-sup-1",
      supervisorNombre: "María Elena Torres Guzmán",
      fechaInicio: fmt(subDays(hoyDate, 36)),
      fechaFin: fmt(subDays(hoyDate, 32)),
      motivo: "Vacaciones anuales programadas — Memorando TH-2026-112",
      estado: "FINALIZADO",
      creadoPorId: "u-dev-dir-1",
      creadoPorNombre: "Marco Antonio Villacís Barrera",
      coberturas: [
        {
          id: detUuid("cob-sup-1-nave-a"),
          naveId: "nave-a",
          naveNombre: "NAVE A",
          tipoCobertura: "REEMPLAZO_TEMPORAL",
          supervisorReemplazoId: "u-dev-sup-2",
          supervisorReemplazoNombre: "Diego Mauricio Quintero Morales",
          estado: "ACTIVO",
        },
        {
          id: detUuid("cob-sup-1-nave-e"),
          naveId: "nave-e",
          naveNombre: "NAVE E",
          tipoCobertura: "PERSISTENCIA_AUTOMATICA",
          estado: "ACTIVO",
        },
      ],
    },
    // 5. REVOCADO (permiso anulado con coberturas revocadas)
    {
      id: detUuid("perm-sup-5-revocado"),
      supervisorId: "u-dev-sup-5",
      supervisorNombre: "Lucía del Carmen Ortiz Guamán",
      fechaInicio: fmt(subDays(hoyDate, 7)),
      fechaFin: fmt(subDays(hoyDate, 6)),
      motivo: "Permiso personal solicitado — REVOCADO por reintegro anticipado",
      estado: "REVOCADO",
      creadoPorId: "u-dev-jefe-2",
      creadoPorNombre: "Patricia Isabel Vásquez Toro",
      coberturas: [
        {
          id: detUuid("cob-sup-5-nave-k"),
          naveId: "nave-k",
          naveNombre: "NAVE K",
          tipoCobertura: "PERSISTENCIA_AUTOMATICA",
          estado: "REVOCADO",
        },
        {
          id: detUuid("cob-sup-5-nave-p"),
          naveId: "nave-p",
          naveNombre: "NAVE P",
          tipoCobertura: "PERSISTENCIA_AUTOMATICA",
          estado: "REVOCADO",
        },
      ],
    },
  ];

  for (const pSup of permisosSupDefs) {
    await prisma.permisoSupervisor.create({
      data: {
        id: pSup.id,
        supervisorId: pSup.supervisorId,
        supervisorNombre: pSup.supervisorNombre,
        fechaInicio: pSup.fechaInicio,
        fechaFin: pSup.fechaFin,
        motivo: pSup.motivo,
        estado: pSup.estado,
        creadoPorId: pSup.creadoPorId,
        creadoPorNombre: pSup.creadoPorNombre,
      },
    });

    for (const cob of pSup.coberturas) {
      await prisma.coberturaNaveSupervisor.create({
        data: {
          id: cob.id,
          permisoSupervisorId: pSup.id,
          naveId: cob.naveId,
          naveNombre: cob.naveNombre,
          tipoCobertura: cob.tipoCobertura,
          supervisorReemplazoId: cob.supervisorReemplazoId ?? null,
          supervisorReemplazoNombre: cob.supervisorReemplazoNombre ?? null,
          fechaInicio: pSup.fechaInicio,
          fechaFin: pSup.fechaFin,
          motivo: pSup.motivo,
          estado: cob.estado,
        },
      });
    }
  }

  console.log(
    `Permisos de Supervisores creados: ${permisosSupDefs.length} (estados ACTIVO, FINALIZADO y REVOCADO; coberturas REEMPLAZO_TEMPORAL y PERSISTENCIA_AUTOMATICA).`
  );

  // ── Paso 7: Historial de Asistencia (45 días calendarios hasta HOY) ────────
  const TOTAL_DIAS_HISTORIAL = 45;
  const fechaInicioHist = subDays(hoyDate, TOTAL_DIAS_HISTORIAL - 1);
  const todasLasFechasHist = eachDayOfInterval({
    start: fechaInicioHist,
    end: hoyDate,
  }).map((d) => fmt(d));

  const puestosOcupadosActivos = await prisma.puesto.findMany({
    where: {
      estado: "Ocupado",
      comercianteId: { not: null },
      comerciante: { estadoRegistro: "Habilitado" },
      nave: { estadoRegistro: "Habilitado" },
    },
    include: { comerciante: true },
  });

  // Seleccionar algunos puestos vacantes para historial de transición / vacante
  const puestosVacantesReales = await prisma.puesto.findMany({
    where: {
      estado: "Vacante",
      nave: { estadoRegistro: "Habilitado" },
    },
    take: 6,
  });

  const MOTIVOS_OBS_GENERALES = [
    "Puesto limpio, ordenado y con lista de precios visible.",
    "Apertura de puesto con atraso de 25 min en recorrido matutino — regularizado.",
    "Verificación de balanza calibrada y área de descarga despejada.",
    "Recomendación preventiva sobre uso de carnet institucional visible.",
  ];
  const MOTIVOS_CITACION = [
    "Citación por ocupación de pasillo de circulación fuera de línea amarilla.",
    "Citación por falta injustificada reiterada en jornada operativa.",
    "Citación por manejo inadecuado de desechos orgánicos en el sector.",
  ];
  const MOTIVOS_NOTIFICACION = [
    "Notificación preventiva por almacenamiento provisional en corredor lateral.",
    "Notificación por apertura tardía sin aviso previo a supervisión.",
    "Notificación de control sanitario y ordenamiento de mercadería.",
  ];
  const MOTIVOS_PERMISO_COM = [
    "Cita médica en el IESS — especialidad traumatología",
    "Calamidad doméstica familiar debidamente acreditada",
    "Capacitación obligatoria de buenas prácticas de manufactura",
    "Trámite bancario y renovación de patente municipal",
  ];
  const MOTIVOS_JUSTIFICACION_COM = [
    "Justificación de falta: Certificado médico IESS N° 2026-88412",
    "Justificación de falta: Oficio de calamidad doméstica Ref. EPEMA-OP-119",
    "Justificación de falta: Constancia de accidente vehicular en ruta Ambato-Pelileo",
  ];

  // Definir permisos multidiarios VENCIDOS y VIGENTES (que cubren HOY) para un subconjunto
  const rng = createRng(20261126);
  const rangoPermisoVigenteInicio = fmt(subDays(hoyDate, 1));
  const rangoPermisoVigenteFin = fmt(addDays(hoyDate, 2));
  const idsPermisoVigenteHoy = new Set<string>(
    puestosOcupadosActivos
      .filter((_, idx) => idx % 95 === 0)
      .slice(0, 22)
      .map((p) => p.comercianteId!)
  );

  // Mapa rápido por (naveId, fecha) para alimentar luego SesionControlSupervisor
  const mapaDetallesAsistencia = new Map<
    string,
    Array<{
      comercianteId: string;
      ciu: string;
      cedula: string;
      contribuyente: string;
      puesto: string;
      estado: EstadoAsistencia;
    }>
  >();

  // Días intencionales SIN_INGRESO (omitir crear SesionControlSupervisor; algunos también sin toma manual)
  const sinIngresoTargets = new Set<string>([
    `nave-n__${fmt(subDays(hoyDate, 14))}`,
    `nave-p__${fmt(subDays(hoyDate, 6))}`, // día del permiso REVOCADO de u-sup-5
    `nave-l__${fmt(subDays(hoyDate, 21))}`,
  ]);

  const registrosBatch: Prisma.RegistroAsistenciaCreateManyInput[] = [];
  let totalRegistrosAsistencia = 0;

  const flushAsistenciaBatch = async () => {
    if (registrosBatch.length === 0) return;
    const chunk = registrosBatch.splice(0, registrosBatch.length);
    await prisma.registroAsistencia.createMany({
      data: chunk,
      skipDuplicates: true,
    });
  };

  let docCounter = 1001;

  for (const puesto of puestosOcupadosActivos) {
    const com = puesto.comerciante;
    if (!com) continue;

    const naveId = puesto.naveId;
    const tienePermisoVigenteHoy = idsPermisoVigenteHoy.has(com.idInterno);

    for (const fecha of todasLasFechasHist) {
      // Respeta estrictamente los Días No Laborables de esa nave
      if (esDiaNoLaborableNave(naveId, fecha)) continue;

      let estado: EstadoAsistencia = "Presente";
      let observacion: string | null = null;
      let observacionTexto: string | null = null;
      let permisoInicio: string | null = null;
      let permisoFin: string | null = null;
      let observacionesArr: ObservacionDetalle[] = [];
      let permisosArr: PermisoDetalle[] = [];

      if (
        tienePermisoVigenteHoy &&
        (fecha === hoyStr || fecha === rangoPermisoVigenteInicio)
      ) {
        estado = "Permiso";
        const motivoVigente = "Reposo médico IESS vigente con certificado habilitante";
        permisoInicio = rangoPermisoVigenteInicio;
        permisoFin = rangoPermisoVigenteFin;
        observacion = `Permiso vigente: ${motivoVigente}`;
        observacionTexto = observacion;
        permisosArr = [
          {
            id: detUuid(`perm-vig-${com.idInterno}`),
            motivo: motivoVigente,
            fechaAsignacion: rangoPermisoVigenteInicio,
            fechaInicio: rangoPermisoVigenteInicio,
            fechaFin: rangoPermisoVigenteFin,
          },
        ];
      } else {
        const r = rng();

        if (r < 0.84) {
          estado = "Presente";
          const rNov = rng();
          if (rNov < 0.028) {
            const txt =
              MOTIVOS_OBS_GENERALES[Math.floor(rng() * MOTIVOS_OBS_GENERALES.length)];
            observacion = txt;
            observacionTexto = txt;
            observacionesArr = [
              {
                id: detUuid(`obs-gen-${com.idInterno}-${fecha}`),
                tipo: "ObservacionesGeneral",
                texto: txt,
                fechaHora: "07:20",
              },
            ];
          } else if (rNov < 0.038) {
            const txt = MOTIVOS_CITACION[Math.floor(rng() * MOTIVOS_CITACION.length)];
            const numDoc = `CIT-2026-${docCounter++}`;
            observacion = `${txt} (${numDoc})`;
            observacionTexto = observacion;
            observacionesArr = [
              {
                id: detUuid(`obs-cit-${com.idInterno}-${fecha}`),
                tipo: "Citaciones",
                numeroDocumento: numDoc,
                texto: txt,
                fechaHora: "08:05",
              },
            ];
          } else if (rNov < 0.048) {
            const txt =
              MOTIVOS_NOTIFICACION[Math.floor(rng() * MOTIVOS_NOTIFICACION.length)];
            const numDoc = `NOT-2026-${docCounter++}`;
            observacion = `${txt} (${numDoc})`;
            observacionTexto = observacion;
            observacionesArr = [
              {
                id: detUuid(`obs-not-${com.idInterno}-${fecha}`),
                tipo: "Notificación",
                numeroDocumento: numDoc,
                texto: txt,
                fechaHora: "08:40",
              },
            ];
          }
        } else if (r < 0.925) {
          estado = "Ausente";
          if (rng() < 0.18) {
            const txt = "Inasistencia sin justificación previa durante la toma matutina.";
            const numDoc = `NOT-AUS-${docCounter++}`;
            observacion = txt;
            observacionTexto = txt;
            observacionesArr = [
              {
                id: detUuid(`obs-aus-${com.idInterno}-${fecha}`),
                tipo: "Notificación",
                numeroDocumento: numDoc,
                texto: txt,
                fechaHora: "09:10",
              },
            ];
          }
        } else if (r < 0.965) {
          estado = "Permiso";
          const motivoP =
            MOTIVOS_PERMISO_COM[Math.floor(rng() * MOTIVOS_PERMISO_COM.length)];
          permisoInicio = fecha;
          permisoFin = fecha;
          observacion = `Permiso autorizado: ${motivoP}`;
          observacionTexto = observacion;
          permisosArr = [
            {
              id: detUuid(`perm-pas-${com.idInterno}-${fecha}`),
              motivo: motivoP,
              fechaAsignacion: fecha,
              fechaInicio: fecha,
              fechaFin: fecha,
            },
          ];
        } else {
          // Estado Justificado (retroactivo): estado="Permiso" + motivo "Justificación de falta: ..."
          estado = "Permiso";
          const motivoJust =
            MOTIVOS_JUSTIFICACION_COM[
              Math.floor(rng() * MOTIVOS_JUSTIFICACION_COM.length)
            ];
          const txtEco = `Falta justificada (registrada el ${fecha}): Motivo / Doc: ${motivoJust}`;
          permisoInicio = fecha;
          permisoFin = fecha;
          observacion = txtEco;
          observacionTexto = txtEco;
          permisosArr = [
            {
              id: detUuid(`just-perm-${com.idInterno}-${fecha}`),
              motivo: motivoJust,
              fechaAsignacion: hoyStr,
              fechaInicio: fecha,
              fechaFin: fecha,
            },
          ];
          observacionesArr = [
            {
              id: detUuid(`just-obs-${com.idInterno}-${fecha}`),
              tipo: "ObservacionesGeneral",
              texto: txtEco,
              fechaHora: "10:15",
            },
          ];
        }
      }

      registrosBatch.push({
        id: detUuid(`reg-asis-${com.idInterno}-${fecha}`),
        comercianteId: com.idInterno,
        puestoId: puesto.id,
        fecha,
        estado,
        observacion,
        observacionTexto,
        permisoInicio,
        permisoFin,
        observaciones: observacionesArr as unknown as Prisma.InputJsonValue,
        permisos: permisosArr as unknown as Prisma.InputJsonValue,
        creadoEn: fechaHoraEcuador(fecha, "06:45:00"),
      });
      totalRegistrosAsistencia++;

      const keyNaveFecha = `${naveId}__${fecha}`;
      if (!sinIngresoTargets.has(keyNaveFecha)) {
        const lista = mapaDetallesAsistencia.get(keyNaveFecha) || [];
        lista.push({
          comercianteId: com.idInterno,
          ciu: com.ciu,
          cedula: com.cedula,
          contribuyente: com.contribuyente,
          puesto: puesto.codigo,
          estado,
        });
        mapaDetallesAsistencia.set(keyNaveFecha, lista);
      }

      if (registrosBatch.length >= 500) {
        await flushAsistenciaBatch();
      }
    }
  }

  // Registros históricos explícitos en estado "Vacante" y de comerciantes eliminados
  // para probar reportes históricos y la inferencia de giro de puestos vacantes
  const puestoVacanteNaveC = puestosVacantesReales.find((p) => p.naveId === "nave-c") || puestosVacantesReales[0];
  const puestoVacanteNaveL = puestosVacantesReales.find((p) => p.naveId === "nave-l") || puestosVacantesReales[1];

  if (puestoVacanteNaveC) {
    for (const offset of [18, 17, 16]) {
      const fHist = fmt(subDays(hoyDate, offset));
      if (!esDiaNoLaborableNave(puestoVacanteNaveC.naveId, fHist)) {
        registrosBatch.push({
          id: detUuid(`reg-hist-elim1-${fHist}`),
          comercianteId: idComElim1,
          puestoId: puestoVacanteNaveC.id,
          fecha: fHist,
          estado: offset === 16 ? "Vacante" : "Presente",
          observacion:
            offset === 16
              ? "Puesto pasa a estado Vacante tras retiro voluntario del titular"
              : null,
          observacionTexto:
            offset === 16
              ? "Puesto pasa a estado Vacante tras retiro voluntario del titular"
              : null,
          observaciones: [] as unknown as Prisma.InputJsonValue,
          permisos: [] as unknown as Prisma.InputJsonValue,
          creadoEn: fechaHoraEcuador(fHist, "07:00:00"),
        });
        totalRegistrosAsistencia++;
      }
    }
  }

  if (puestoVacanteNaveL) {
    for (const offset of [14, 13, 12]) {
      const fHist = fmt(subDays(hoyDate, offset));
      if (!esDiaNoLaborableNave(puestoVacanteNaveL.naveId, fHist)) {
        registrosBatch.push({
          id: detUuid(`reg-hist-elim2-${fHist}`),
          comercianteId: idComElim2,
          puestoId: puestoVacanteNaveL.id,
          fecha: fHist,
          estado: offset === 12 ? "Vacante" : "Ausente",
          observacion:
            offset === 12
              ? "Liberación de espacio por cierre definitivo de contrato"
              : null,
          observacionTexto:
            offset === 12
              ? "Liberación de espacio por cierre definitivo de contrato"
              : null,
          observaciones: [] as unknown as Prisma.InputJsonValue,
          permisos: [] as unknown as Prisma.InputJsonValue,
          creadoEn: fechaHoraEcuador(fHist, "07:10:00"),
        });
        totalRegistrosAsistencia++;
      }
    }
  }

  await flushAsistenciaBatch();
  console.log(`Registros de Asistencia sembrados: ${totalRegistrosAsistencia.toLocaleString("es-EC")} (últimos 45 días laborables).`);

  // ── Paso 8: Sesiones de Control de Supervisores (con todas las etiquetas) ─
  // Mapear qué cobertura activa aplica para (naveId, fecha)
  const buscarCoberturaActiva = (naveId: string, fechaStr: string) => {
    for (const p of permisosSupDefs) {
      if (p.estado === "REVOCADO") continue;
      if (fechaStr < p.fechaInicio || fechaStr > p.fechaFin) continue;
      const cob = p.coberturas.find((c) => c.naveId === naveId && c.estado === "ACTIVO");
      if (cob) return { permiso: p, cobertura: cob };
    }
    return null;
  };

  // Mapeo principal naveId -> supervisor titular activo
  const supervisorTitularPorNave = new Map<string, UsuarioSeedSpec>();
  for (const u of usuariosSpec) {
    if (u.rol === "SUPERVISOR" && u.estado === "Habilitado") {
      for (const nId of u.navesAsignadas) {
        // Priorizar sup-2 en nave-b si ya estuvo sup-1 para variedad
        if (!supervisorTitularPorNave.has(nId) || u.id === "u-dev-sup-2") {
          supervisorTitularPorNave.set(nId, u);
        }
      }
    }
  }

  const navesMap = new Map(NAVES_MAESTRAS.map((n) => [n.id, n.nombre]));
  const sesionesBatch: Prisma.SesionControlSupervisorCreateManyInput[] = [];
  const fechasSesiones = todasLasFechasHist.slice(-35); // Últimos 35 días

  for (const [naveId, supTitular] of supervisorTitularPorNave.entries()) {
    const naveNombre = navesMap.get(naveId) || naveId.toUpperCase();
    let ultimaFechaConSesion: string | null = null;

    for (let fIdx = 0; fIdx < fechasSesiones.length; fIdx++) {
      const fecha = fechasSesiones[fIdx];
      if (esDiaNoLaborableNave(naveId, fecha)) continue;

      const keyNaveFecha = `${naveId}__${fecha}`;
      if (sinIngresoTargets.has(keyNaveFecha)) {
        // Omitir intencionalmente para generar alerta real SIN_INGRESO
        continue;
      }

      // Dejar una nave pendiente de toma manual HOY para pruebas interactivas en vivo
      if (fecha === hoyStr && (naveId === "nave-e" || naveId === "nave-l")) {
        continue;
      }

      const listaCom = mapaDetallesAsistencia.get(keyNaveFecha) || [];
      if (listaCom.length === 0) continue;

      const cobInfo = buscarCoberturaActiva(naveId, fecha);
      let supIdFinal = supTitular.id;
      let supNombreFinal = `${supTitular.nombres} ${supTitular.apellidos}`.trim();
      let accion = "Control de asistencia";
      let esPersistencia = false;
      let fechaOrigenPersistencia: string | null = null;
      let comentarioPersistencia: string | null = null;
      let modificadoTrasPersistencia = false;
      let tieneRetraso = false;
      let detalleRetraso: string | null = null;
      let etiquetas: EtiquetaControlSupervisor[] = ["EN_FECHA"];
      let timestampInicio = fechaHoraEcuador(fecha, "07:15:00");
      let metodoBase: DetalleComercianteControl["metodo"] = "MANUAL";

      if (cobInfo) {
        if (cobInfo.cobertura.tipoCobertura === "REEMPLAZO_TEMPORAL") {
          supIdFinal = cobInfo.cobertura.supervisorReemplazoId || supTitular.id;
          supNombreFinal =
            cobInfo.cobertura.supervisorReemplazoNombre || supNombreFinal;
          accion = "Toma de lista por reemplazo temporal";
          etiquetas = ["EN_FECHA", "PERMISO_SUPERVISOR_REEMPLAZO"];
        } else {
          accion = "Persistencia automática por permiso/justificación";
          esPersistencia = true;
          fechaOrigenPersistencia = ultimaFechaConSesion || fecha;
          comentarioPersistencia = `Permiso/Justificación: ${cobInfo.permiso.motivo}`;
          etiquetas = ["CON_PERSISTENCIA", "EN_FECHA", "PERMISO_SUPERVISOR_PERSISTENCIA"];
          metodoBase = "PERSISTENCIA";
        }
      } else if (fecha !== hoyStr && (fIdx + naveId.length) % 11 === 0) {
        // Caso: Toma de lista retroactiva CON_RETRASO
        tieneRetraso = true;
        accion = "Toma de lista retroactiva (regularización)";
        detalleRetraso = `Jornada del ${fecha} registrada manualmente el ${fmt(addDays(parseISO(fecha), 1))} a las 09:40 AM por caída de enlace.`;
        etiquetas = ["CON_RETRASO"];
        timestampInicio = fechaHoraEcuador(fmt(addDays(parseISO(fecha), 1)), "09:40:00");
      } else if (ultimaFechaConSesion && (fIdx + naveId.length) % 9 === 0) {
        // Caso: CON_PERSISTENCIA y MODIFICADO_TRAS_PERSISTENCIA
        esPersistencia = true;
        fechaOrigenPersistencia = ultimaFechaConSesion;
        comentarioPersistencia = "Continuidad de novedades y permisos de la jornada previa";
        if ((fIdx + naveId.length) % 18 === 0) {
          modificadoTrasPersistencia = true;
          accion = "Persistencia selectiva con ajustes manuales";
          etiquetas = ["CON_PERSISTENCIA", "MODIFICADO_TRAS_PERSISTENCIA", "EN_FECHA"];
        } else {
          accion = "Persistencia selectiva de asistencia";
          etiquetas = ["CON_PERSISTENCIA", "EN_FECHA"];
        }
        metodoBase = "PERSISTENCIA";
      }

      const detallesComerciantes: DetalleComercianteControl[] = listaCom.map((item, cIdx) => ({
        comercianteId: item.comercianteId,
        ciu: item.ciu,
        cedula: item.cedula,
        contribuyente: item.contribuyente,
        puesto: item.puesto,
        estado: item.estado,
        horaRegistro: tieneRetraso ? "09:40" : "07:15",
        metodo:
          modificadoTrasPersistencia && cIdx % 5 === 0
            ? "MODIFICADO_TRAS_PERSISTENCIA"
            : metodoBase,
      }));

      const presentes = detallesComerciantes.filter((d) => d.estado === "Presente").length;
      const ausentes = detallesComerciantes.filter((d) => d.estado === "Ausente").length;
      const permisos = detallesComerciantes.filter((d) => d.estado === "Permiso").length;

      const resumen: ResumenSesionControl = {
        totalOcupados: detallesComerciantes.length,
        tomados: detallesComerciantes.length,
        presentes,
        ausentes,
        permisos,
      };

      sesionesBatch.push({
        id: detUuid(`sesion-${naveId}-${fecha}`),
        supervisorId: supIdFinal,
        supervisorNombre: supNombreFinal,
        naveId,
        naveNombre,
        fechaJornada: fecha,
        timestampInicio,
        accion,
        esPersistencia,
        fechaOrigenPersistencia,
        comentarioPersistencia,
        modificadoTrasPersistencia,
        tieneRetraso,
        detalleRetraso,
        etiquetas: etiquetas as unknown as Prisma.InputJsonValue,
        resumen: resumen as unknown as Prisma.InputJsonValue,
        detallesComerciantes: detallesComerciantes as unknown as Prisma.InputJsonValue,
      });

      ultimaFechaConSesion = fecha;
    }
  }

  for (let i = 0; i < sesionesBatch.length; i += 50) {
    await prisma.sesionControlSupervisor.createMany({
      data: sesionesBatch.slice(i, i + 50),
    });
  }
  console.log(`Sesiones de Control de Supervisores creadas: ${sesionesBatch.length}.`);

  // ── Paso 9: Registros de Auditoría y Trazabilidad Operativa ───────────────
  const auditoriaDefs: Array<{
    modulo: string;
    accion: string;
    detalle: string;
    diasAtras: number;
    hora: string;
  }> = [
    {
      modulo: "AUTH",
      accion: "LOGIN",
      detalle: "Inicio de sesión exitoso: Administrador Sistema (SUPERADMIN / admin).",
      diasAtras: 30,
      hora: "07:02:15",
    },
    {
      modulo: "USUARIOS",
      accion: "CREATE",
      detalle: "Alta de usuario TIC Carlos Andrés Mendoza Pazmiño por SUPERADMIN.",
      diasAtras: 29,
      hora: "08:15:00",
    },
    {
      modulo: "USUARIOS",
      accion: "UPDATE",
      detalle: "Deshabilitación preventiva de usuario Gabriela Fernanda Paredes Núñez (TIC).",
      diasAtras: 27,
      hora: "09:30:12",
    },
    {
      modulo: "NAVES",
      accion: "CREATE",
      detalle: "Registro de sector de respaldo SECTOR ANEXO DEMO (8 puestos, estado Deshabilitado).",
      diasAtras: 25,
      hora: "10:12:44",
    },
    {
      modulo: "PLANOS_NAVES",
      accion: "UPDATE",
      detalle: "Actualización de croquis espacial modular (PUESTO/BANO/PARQUEADERO) en NAVE A por Marco Villacís (DIRECTOR).",
      diasAtras: 24,
      hora: "11:05:30",
    },
    {
      modulo: "CATASTRO",
      accion: "IMPORT",
      detalle: "Importación y reconciliación mensual de catastro NAVE C (actualización de CIU y giros).",
      diasAtras: 22,
      hora: "14:20:00",
    },
    {
      modulo: "CATASTRO",
      accion: "REUBICACION",
      detalle: "Reubicación de comerciante TENELEMA GUAMÁN MARTHA CECILIA desde NAVE C (077) a ANEXO-03.",
      diasAtras: 18,
      hora: "15:10:05",
    },
    {
      modulo: "CATASTRO",
      accion: "DELETE",
      detalle: "Borrado lógico (eliminadoEn) de DELGADO ZAMBRANO CARLOS JULIO y liberación de puesto 077 en NAVE C.",
      diasAtras: 15,
      hora: "16:00:00",
    },
    {
      modulo: "CALENDARIO_OPERATIVO",
      accion: "CREATE",
      detalle: "Creación de Día No Laborable global (Feriado Cívico Local) por Marco Villacís (DIRECTOR).",
      diasAtras: 14,
      hora: "09:45:10",
    },
    {
      modulo: "PERMISOS_SUPERVISORES",
      accion: "CREATE",
      detalle: "Registro de comisión de servicio para Diego Quintero con reemplazo en NAVE G (María Torres).",
      diasAtras: 16,
      hora: "08:00:00",
    },
    {
      modulo: "ASISTENCIA",
      accion: "JUSTIFICACION_FALTA",
      detalle: "Justificación retroactiva de inasistencia comercial con Certificado IESS N° 2026-88412.",
      diasAtras: 11,
      hora: "10:25:18",
    },
    {
      modulo: "ASISTENCIA",
      accion: "PERSISTENCIA",
      detalle: "Persistencia selectiva de asistencia ejecutada en NAVE B por Diego Mauricio Quintero Morales.",
      diasAtras: 10,
      hora: "07:35:00",
    },
    {
      modulo: "PERMISOS_SUPERVISORES",
      accion: "UPDATE",
      detalle: "Revocación de permiso personal para Lucía Ortiz por reintegro anticipado (JEFE_OPERATIVO).",
      diasAtras: 7,
      hora: "11:18:40",
    },
    {
      modulo: "ASISTENCIA",
      accion: "CREATE",
      detalle: "Emisión de Citación CIT-2026-1005 en NAVE C por ocupación indebida de corredor.",
      diasAtras: 5,
      hora: "08:22:09",
    },
    {
      modulo: "NAVES",
      accion: "UPDATE",
      detalle: "Asignación bidireccional de supervisores en NAVE Ñ (Rosa Salazar) por Luis Naranjo (JEFE_OPERATIVO).",
      diasAtras: 3,
      hora: "12:04:33",
    },
    {
      modulo: "PERMISOS_SUPERVISORES",
      accion: "CREATE",
      detalle: "Registro de permiso médico IESS vigente para Jorge Tamayo (cobertura NAVE J por Lucía Ortiz).",
      diasAtras: 2,
      hora: "07:50:00",
    },
    {
      modulo: "AUTH",
      accion: "LOGIN",
      detalle: "Inicio de sesión exitoso: María Elena Torres Guzmán (SUPERVISOR).",
      diasAtras: 0,
      hora: "06:30:11",
    },
    {
      modulo: "REPORTES",
      accion: "EXPORT",
      detalle: "Generación de reporte consolidado de asistencias y vacantes por Verónica Castro (DIRECTOR).",
      diasAtras: 0,
      hora: "07:45:00",
    },
  ];

  await prisma.auditoriaRegistro.createMany({
    data: auditoriaDefs.map((a, idx) => ({
      id: detUuid(`auditoria-${idx}`),
      modulo: a.modulo,
      accion: a.accion,
      detalle: a.detalle,
      creadoEn: fechaHoraEcuador(fmt(subDays(hoyDate, a.diasAtras)), a.hora),
    })),
  });

  console.log(`Registros de Auditoría creados: ${auditoriaDefs.length}.`);
  console.log("=========================================================================");
  console.log("RESUMEN DE CREDENCIALES DE PRUEBA (TODAS CIFRADAS CON BCRYPT):");
  for (const u of usuariosSpec) {
    console.log(
      `  • [${u.rol}] (${u.estado}) Cédula/User: ${u.cedula} | Correo: ${u.correo} | Clave: ${u.passwordPlano} ${u.mustChangePassword ? "[mustChangePassword=true]" : ""}`
    );
  }
  console.log("=========================================================================");
}

main()
  .catch((err) => {
    console.error("Error en seed-dev-completo:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
