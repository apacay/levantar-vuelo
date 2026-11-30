import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseArgs } from '../run.mjs';

test('sin --flight no arranca: es el único obligatorio', () => {
  assert.throws(() => parseArgs([]), /falta --flight/);
});

test('los valores por defecto son los del README', () => {
  assert.deepEqual(parseArgs(['--flight', 'AR1']), {
    flight: 'AR1',
    url: 'http://localhost:4000',
    kind: 'reserve',
    rate: 10,
    limit: 100,
    seats: 'any',
    'report-ms': 1000,
  });
});

test('los enteros se convierten y los textos quedan como vinieron', () => {
  const opciones = parseArgs([
    '--flight', 'AR1',
    '--url', 'http://servidor:4001',
    '--kind', 'seats',
    '--seats', 'window,aisle',
    '--rate', '50',
    '--limit', '500',
  ]);

  assert.equal(opciones.url, 'http://servidor:4001');
  assert.equal(opciones.kind, 'seats');
  assert.equal(opciones.seats, 'window,aisle');
  assert.equal(opciones.rate, 50);
  assert.equal(opciones.limit, 500);
});

test('un valor que no es entero se rechaza con el nombre de la opción', () => {
  assert.throws(() => parseArgs(['--flight', 'AR1', '--rate', 'rapido']), /"--rate" espera un entero/);
});

test('una opción desconocida o sin valor se rechaza', () => {
  assert.throws(() => parseArgs(['--flight', 'AR1', '--velocidad', '5']), /opción desconocida: "--velocidad"/);
  assert.throws(() => parseArgs(['--flight']), /le falta el valor/);
  assert.throws(() => parseArgs(['flight', 'AR1']), /se esperaba una opción --clave/);
});
