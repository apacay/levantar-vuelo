#!/usr/bin/env node
// Corre el generador de carga contra un servidor de verdad. Ver README.md.
//
// Este archivo es solo la línea de comandos: lo que se prueba con tests es el
// generador (loadgen.mjs) y el sender (http.mjs).

import { pathToFileURL } from 'node:url';

import { createLoadGen } from './loadgen.mjs';
import { createSender } from './http.mjs';

const USO = `
Uso: node run.mjs --flight <id> [opciones]

  --flight <id>        Vuelo contra el que se genera la carga (obligatorio).
                       Tiene que existir: este comando no lo crea.
  --url <base>          Base de la API. Por defecto http://localhost:4000
  --kind reserve|seats  reserve: solo reserva. seats: reserva y después elige
                        asientos. Por defecto reserve
  --rate <n>            Pedidos por segundo (1 a 2000). Por defecto 10
  --limit <n>           Cuántos pedidos en total. Por defecto 100
  --seats <lista>       Asientos para --kind seats, separados por coma
                        (window, aisle, middle, any). Por defecto any
  --report-ms <n>       Cada cuánto imprime el avance. Por defecto 1000

Ejemplo:
  node run.mjs --flight AR1 --kind seats --seats window,aisle --rate 50 --limit 500
`.trim();

const OPCIONES = {
  flight: { tipo: 'texto' },
  url: { tipo: 'texto', default: 'http://localhost:4000' },
  kind: { tipo: 'texto', default: 'reserve' },
  rate: { tipo: 'entero', default: 10 },
  limit: { tipo: 'entero', default: 100 },
  seats: { tipo: 'texto', default: 'any' },
  'report-ms': { tipo: 'entero', default: 1000 },
};

// Parseo mínimo de --clave valor. No usa node:util parseArgs para que el
// mensaje de error diga exactamente qué opción está mal.
export function parseArgs(argv) {
  const valores = {};
  for (const [nombre, { default: valor }] of Object.entries(OPCIONES)) {
    if (valor !== undefined) valores[nombre] = valor;
  }

  for (let i = 0; i < argv.length; i += 2) {
    const clave = argv[i];
    if (!clave.startsWith('--')) throw new Error(`se esperaba una opción --clave, llegó "${clave}"`);

    const nombre = clave.slice(2);
    const opcion = OPCIONES[nombre];
    if (!opcion) throw new Error(`opción desconocida: "${clave}"`);

    const valor = argv[i + 1];
    if (valor === undefined) throw new Error(`a "${clave}" le falta el valor`);

    if (opcion.tipo === 'entero') {
      const n = Number(valor);
      if (!Number.isInteger(n)) throw new Error(`"${clave}" espera un entero, llegó "${valor}"`);
      valores[nombre] = n;
    } else {
      valores[nombre] = valor;
    }
  }

  if (!valores.flight) throw new Error('falta --flight: el vuelo contra el que generar la carga');
  return valores;
}

function linea(snapshot) {
  const estados = Object.entries(snapshot.byStatus)
    .map(([status, n]) => `${status}:${n}`)
    .join(' ');
  const motivos = Object.entries(snapshot.byReason)
    .map(([reason, n]) => `${reason}:${n}`)
    .join(' ');

  return [
    `enviados ${snapshot.sent}/${snapshot.limit}`,
    `completados ${snapshot.completed}`,
    estados && `[${estados}]`,
    motivos && `503 por (${motivos})`,
    snapshot.errors && `sin respuesta ${snapshot.errors}`,
  ]
    .filter(Boolean)
    .join('  ');
}

async function main() {
  const opciones = parseArgs(process.argv.slice(2));

  const loadgen = createLoadGen({
    sender: createSender({ baseUrl: opciones.url }),
  });

  const id = loadgen.start({
    kind: opciones.kind,
    rate: opciones.rate,
    limit: opciones.limit,
    flightId: opciones.flight,
    seats: opciones.seats.split(',').map((s) => s.trim()),
  });

  console.log(
    `Carga ${id}: ${opciones.kind} x${opciones.limit} a ${opciones.rate}/s ` +
      `sobre "${opciones.flight}" en ${opciones.url}`,
  );

  // Ctrl+C corta la emisión y espera a los pedidos que ya salieron
  process.on('SIGINT', () => {
    console.log('\nCortando (Ctrl+C): espero a los pedidos en vuelo...');
    loadgen.stop(id);
  });

  await new Promise((listo) => {
    const reloj = setInterval(() => {
      const snapshot = loadgen.snapshot(id);
      console.log(linea(snapshot));

      if (snapshot.finishedAt !== null) {
        clearInterval(reloj);
        const segundos = (snapshot.finishedAt - snapshot.startedAt) / 1000;
        console.log(`Listo en ${segundos.toFixed(2)} s` + (snapshot.stopped ? ' (cortado)' : ''));
        listo();
      }
    }, opciones['report-ms']);
  });
}

// Solo corre si se lo invoca directo, no al importarlo desde un test
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`\n${error.message}\n`);
    console.error(USO);
    process.exitCode = 1;
  });
}
