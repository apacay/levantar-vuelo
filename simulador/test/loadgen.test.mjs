// Tests del generador de carga. Ni el sender ni el intervalo son reales: el
// sender falso anota cada pedido para que el test lo resuelva o rechace a
// mano, y el reloj falso avanza con tick(). Nada depende de timers reales.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoadGen } from '../loadgen.mjs';

// Reloj falso: guarda el callback del intervalo de cada tanda. Un tick() corre
// un tick (1 ms) para todas las tandas activas.
function crearRelojFalso() {
  const callbacks = new Set();
  const periodos = [];
  return {
    periodos,
    setIntervalFn(fn, ms) {
      periodos.push(ms);
      callbacks.add(fn);
      return fn;
    },
    clearIntervalFn(fn) {
      callbacks.delete(fn);
    },
    tick() {
      // Copia: un callback puede frenarse a sí mismo al llegar al limit.
      for (const fn of [...callbacks]) fn();
    },
    activos() {
      return callbacks.size;
    },
  };
}

// Sender falso: anota el op en `pedidos` y devuelve una promesa que el test
// resuelve con resolve({ status, body }) o rechaza con reject(error).
function crearSenderFalso() {
  const pedidos = [];
  const sender = (op) =>
    new Promise((resolve, reject) => {
      pedidos.push({ op, resolve, reject });
    });
  return { sender, pedidos };
}

// Un loadgen con los dos falsos ya inyectados.
function crearHarness() {
  const reloj = crearRelojFalso();
  const { sender, pedidos } = crearSenderFalso();
  const loadgen = createLoadGen({
    sender,
    setIntervalFn: reloj.setIntervalFn,
    clearIntervalFn: reloj.clearIntervalFn,
  });
  return { loadgen, reloj, pedidos };
}

// Deja correr la cola de microtareas: las continuaciones de las promesas.
const drenar = () => new Promise((resolve) => setImmediate(resolve));

test('reserve: emite un token por tick y cuenta por status', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 3, flightId: 'f1' });

  assert.deepEqual(reloj.periodos, [1], 'tick de 1 ms');
  assert.equal(loadgen.snapshot(id).sent, 0, 'no emite antes del primer tick');

  reloj.tick();
  assert.equal(loadgen.snapshot(id).sent, 1);
  assert.deepEqual(pedidos.map((p) => p.op), [
    { kind: 'reserve', flightId: 'f1', reservationId: `${id}-r1`, userId: `u-${id}-1` },
  ]);

  reloj.tick();
  assert.equal(loadgen.snapshot(id).sent, 2, 'no espera la respuesta del anterior');

  pedidos[0].resolve({ status: 201, body: { reservation_id: `${id}-r1` } });
  await drenar();
  assert.equal(loadgen.snapshot(id).completed, 1);
  assert.deepEqual(loadgen.snapshot(id).byStatus, { 201: 1 });

  reloj.tick();
  pedidos[1].resolve({ status: 409, body: { error: 'reservation_id_taken' } });
  pedidos[2].resolve({ status: 503, body: { reason: 'no_quorum' } });
  await drenar();

  const snap = loadgen.snapshot(id);
  assert.deepEqual(
    pedidos.map((p) => p.op.reservationId),
    [`${id}-r1`, `${id}-r2`, `${id}-r3`],
    'los ids del token son únicos y llevan el id de tanda');
  assert.equal(snap.sent, 3);
  assert.equal(snap.completed, 3);
  assert.deepEqual(snap.byStatus, { 201: 1, 409: 1, 503: 1 });
  assert.equal(snap.errors, 0);
});

test('reserve: rate > 1000 emite varios tokens por tick de 1 ms', () => {
  // Con rate en 1001..2000 tocan Math.ceil(rate / 1000) = 2 tokens por tick.
  for (const rate of [1001, 2000]) {
    const { loadgen, reloj, pedidos } = crearHarness();
    const id = loadgen.start({ kind: 'reserve', rate, limit: 5, flightId: 'f1' });
    assert.deepEqual(reloj.periodos, [1], `rate ${rate}: tick de 1 ms`);

    reloj.tick();
    assert.equal(pedidos.length, 2, `rate ${rate}: dos tokens en el primer tick`);
    reloj.tick();
    assert.equal(pedidos.length, 4, `rate ${rate}: dos más en el segundo`);
    reloj.tick();
    assert.equal(pedidos.length, 5, `rate ${rate}: el último tick emite solo lo que falta`);
    assert.equal(loadgen.snapshot(id).sent, 5);
    assert.equal(reloj.activos(), 0, `rate ${rate}: se frenó al llegar al limit`);
  }
});

test('seats: dos pedidos por token y cuenta el status del pedido de asientos', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({
    kind: 'seats',
    rate: 1000,
    limit: 2,
    flightId: 'f1',
    seats: ['12A'],
  });

  // Un token: primero la reserva, y recién cuando responde, los asientos.
  reloj.tick();
  assert.deepEqual(pedidos.map((p) => p.op.kind), ['reserve']);
  assert.deepEqual(pedidos[0].op, {
    kind: 'reserve',
    flightId: 'f1',
    reservationId: `${id}-r1`,
    userId: `u-${id}-1`,
  });

  pedidos[0].resolve({ status: 201, body: { reservation_id: `${id}-r1` } });
  await drenar();
  assert.deepEqual(pedidos.map((p) => p.op.kind), ['reserve', 'seats']);
  assert.deepEqual(pedidos[1].op, {
    kind: 'seats',
    flightId: 'f1',
    reservationId: `${id}-r1`,
    userId: `u-${id}-1`,
    seats: ['12A'],
  });
  assert.equal(loadgen.snapshot(id).completed, 0, 'el token no termina hasta que vuelve el pedido de asientos');

  pedidos[1].resolve({ status: 409, body: { error: 'no_seats', available: {} } });
  await drenar();
  assert.deepEqual(loadgen.snapshot(id).byStatus, { 409: 1 }, 'solo cuenta el status de los asientos');
  assert.equal(loadgen.snapshot(id).completed, 1);
  assert.equal(loadgen.snapshot(id).errors, 0);

  // Segundo token: la reserva da 503 y aun así se manda el pedido de asientos,
  // que es el que se cuenta.
  reloj.tick();
  assert.equal(pedidos[2].op.reservationId, `${id}-r2`);
  pedidos[2].resolve({ status: 503, body: { reason: 'no_quorum' } });
  await drenar();
  assert.equal(pedidos.length, 4, 'mandó los asientos aunque la reserva dio 503');

  pedidos[3].resolve({ status: 200, body: { assigned: ['12A'] } });
  await drenar();
  const snap = loadgen.snapshot(id);
  assert.deepEqual(snap.byStatus, { 409: 1, 200: 1 }, 'el 503 de la reserva no se cuenta');
  assert.deepEqual(snap.byReason, {}, 'el reason de la reserva no se cuenta');
  assert.equal(snap.sent, 2);
  assert.equal(snap.completed, 2);
  assert.equal(snap.errors, 0);
});

test('503: cuenta ademas por reason', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 4, flightId: 'f1' });

  reloj.tick();
  reloj.tick();
  reloj.tick();
  reloj.tick();

  pedidos[0].resolve({ status: 503, body: { reason: 'no_quorum' } });
  pedidos[1].resolve({ status: 503, body: { reason: 'overloaded' } });
  pedidos[2].resolve({ status: 503, body: { reason: 'no_quorum' } });
  // Un 503 sin reason no cuenta en byReason, pero sí en byStatus.
  pedidos[3].resolve({ status: 503, body: { error: 'algo' } });
  await drenar();

  const snap = loadgen.snapshot(id);
  assert.deepEqual(snap.byStatus, { 503: 4 });
  assert.deepEqual(snap.byReason, { no_quorum: 2, overloaded: 1 });
  assert.equal(snap.errors, 0);
});

test('sender que rechaza cuenta en errors', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 2, flightId: 'f1' });

  reloj.tick();
  reloj.tick();
  pedidos[0].reject(new Error('ECONNREFUSED'));
  await drenar();

  let snap = loadgen.snapshot(id);
  assert.equal(snap.errors, 1);
  assert.equal(snap.completed, 1, 'un pedido sin respuesta también cuenta como completado');
  assert.deepEqual(snap.byStatus, {}, 'un pedido sin respuesta no tiene status');

  pedidos[1].resolve({ status: 201, body: {} });
  await drenar();
  snap = loadgen.snapshot(id);
  assert.deepEqual(snap.byStatus, { 201: 1 });
  assert.equal(snap.errors, 1);
  assert.equal(snap.completed, 2);
  assert.ok(snap.finishedAt, 'terminó cuando no quedan pedidos en vuelo');
});

test('limit: al llegar se frena solo y pone finishedAt', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 2, flightId: 'f1' });
  const snap0 = loadgen.snapshot(id);

  assert.ok(Number.isFinite(snap0.startedAt), 'startedAt es un número');
  assert.equal(snap0.finishedAt, null, 'arranca sin finishedAt');

  reloj.tick();
  reloj.tick();
  assert.equal(loadgen.snapshot(id).sent, 2, 'llegó al limit');
  assert.equal(reloj.activos(), 0, 'frenó el intervalo');
  assert.equal(loadgen.snapshot(id).finishedAt, null, 'aún hay pedidos en vuelo');

  reloj.tick();
  reloj.tick();
  assert.equal(pedidos.length, 2, 'no emite más tokens después del limit');

  pedidos[0].resolve({ status: 201, body: {} });
  await drenar();
  assert.equal(loadgen.snapshot(id).finishedAt, null, 'sigue habiendo un pedido en vuelo');

  pedidos[1].resolve({ status: 201, body: {} });
  await drenar();
  const snap = loadgen.snapshot(id);
  assert.ok(Number.isFinite(snap.finishedAt), 'terminó cuando no quedan pedidos en vuelo');
  assert.ok(snap.finishedAt >= snap.startedAt);
  assert.equal(snap.stopped, false, 'frenarse sola no es un stop');
});

test('stop: no emite mas tokens', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 5, flightId: 'f1' });

  reloj.tick();
  reloj.tick();
  assert.equal(pedidos.length, 2);

  loadgen.stop(id);
  reloj.tick();
  reloj.tick();
  assert.equal(pedidos.length, 2, 'después del stop no emite más tokens');

  const snap = loadgen.snapshot(id);
  assert.equal(snap.stopped, true);
  assert.equal(snap.sent, 2);
  assert.equal(snap.finishedAt, null, 'aún hay pedidos en vuelo');

  pedidos[0].reject(new Error('aborted'));
  pedidos[1].resolve({ status: 201, body: {} });
  await drenar();
  assert.ok(loadgen.snapshot(id).finishedAt, 'los pedidos en vuelo siguen contando hasta volver');
  assert.equal(loadgen.snapshot(id).completed, 2);
  assert.equal(loadgen.snapshot(id).errors, 1);
});

test('validación: start rechaza una config inválida antes de arrancar nada', () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const valida = { kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' };
  const casos = [
    ['kind desconocido', { ...valida, kind: 'foo' }],
    ['kind ausente', { rate: 1000, limit: 1, flightId: 'f1' }],
    ['rate 0', { ...valida, rate: 0 }],
    ['rate negativo', { ...valida, rate: -5 }],
    ['rate 2001', { ...valida, rate: 2001 }],
    ['rate fraccionario', { ...valida, rate: 12.5 }],
    ['rate como texto', { ...valida, rate: '1000' }],
    ['limit 0', { ...valida, limit: 0 }],
    ['limit fraccionario', { ...valida, limit: 2.5 }],
    ['seats ausente con kind seats', { ...valida, kind: 'seats' }],
    ['seats vacío con kind seats', { ...valida, kind: 'seats', seats: [] }],
    ['seats que no es array con kind seats', { ...valida, kind: 'seats', seats: '12A' }],
    ['config nula', null],
  ];
  for (const [nombre, config] of casos) {
    assert.throws(() => loadgen.start(config), Error, nombre);
  }
  // Y los límites válidos sí arrancan.
  for (const config of [
    valida,
    { ...valida, rate: 1 },
    { ...valida, rate: 2000, limit: 3 },
    { ...valida, kind: 'seats', seats: ['12A'] },
    // seats sobrando con kind reserve se ignora: no es un error.
    { ...valida, seats: [] },
  ]) {
    assert.equal(typeof loadgen.start(config), 'string', JSON.stringify(config));
  }
  assert.equal(reloj.activos(), 5, 'solo las configs válidas prendieron un intervalo');
  assert.equal(pedidos.length, 0, 'ninguna emitió antes del primer tick');
});

test('validación: los mensajes de error son en español y nombran el campo', () => {
  const { loadgen } = crearHarness();
  const valida = { kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' };
  const mensajes = [
    { ...valida, kind: 'foo' },
    { ...valida, rate: 0 },
    { ...valida, limit: 0 },
    { ...valida, kind: 'seats' },
  ].map((config) => {
    try {
      loadgen.start(config);
      return `(no lanzó para ${JSON.stringify(config)})`;
    } catch (error) {
      return error.message;
    }
  });
  for (const mensaje of mensajes) {
    assert.match(mensaje, /[áéíóúñ]/i, `sin tilde ni eñe: "${mensaje}"`);
  }
  assert.match(mensajes[0], /kind/);
  assert.match(mensajes[1], /rate/);
  assert.match(mensajes[2], /limit/);
  assert.match(mensajes[3], /seats/);
});

test('snapshot de un id desconocido devuelve null y stop lo ignora', () => {
  const { loadgen } = crearHarness();
  assert.equal(loadgen.snapshot('inexistente'), null);
  loadgen.stop('inexistente'); // no lanza
  assert.deepEqual(loadgen.list(), []);
});

test('list devuelve las tandas en orden de arranque y varias coexisten', () => {
  const { loadgen, reloj } = crearHarness();
  const a = loadgen.start({ kind: 'reserve', rate: 1000, limit: 2, flightId: 'f-a' });
  const b = loadgen.start({ kind: 'seats', rate: 2000, limit: 4, flightId: 'f-b', seats: ['1A'] });
  assert.notEqual(a, b, 'los ids son únicos por tanda');
  assert.deepEqual(
    loadgen.list().map((s) => [s.id, s.kind, s.flightId]),
    [
      [a, 'reserve', 'f-a'],
      [b, 'seats', 'f-b'],
    ],
  );
  assert.equal(reloj.activos(), 2, 'las dos tandas tienen su intervalo');

  reloj.tick();
  assert.equal(loadgen.snapshot(a).sent, 1, 'tanda a: 1 token por tick');
  assert.equal(loadgen.snapshot(b).sent, 2, 'tanda b: 2 tokens por tick');
  reloj.tick();
  assert.equal(loadgen.snapshot(a).sent, 2);
  assert.equal(loadgen.snapshot(b).sent, 4);
  assert.equal(reloj.activos(), 0, 'ambas llegaron a su limit y frenaron');
});

test('el snapshot es una copia: modificarlo no cambia los contadores', () => {
  const { loadgen, reloj } = crearHarness();
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' });
  reloj.tick();
  const snap = loadgen.snapshot(id);
  snap.sent = 999;
  snap.byStatus[200] = 999;
  snap.byReason.overloaded = 999;
  assert.equal(loadgen.snapshot(id).sent, 1);
  assert.deepEqual(loadgen.snapshot(id).byStatus, {});
  assert.deepEqual(loadgen.snapshot(id).byReason, {});
});

test('byStatus y byReason usan claves de texto y sobreviven a JSON', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 2, flightId: 'f1' });
  reloj.tick();
  reloj.tick();
  pedidos[0].resolve({ status: 503, body: { reason: 'no_quorum' } });
  pedidos[1].resolve({ status: 409, body: { error: 'x' } });
  await drenar();
  assert.equal(JSON.stringify(loadgen.snapshot(id).byStatus), '{"409":1,"503":1}');
  assert.equal(JSON.stringify(loadgen.snapshot(id).byReason), '{"no_quorum":1}');
});

test('un 503 sin reason, o con reason que no es texto, no cuenta en byReason', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 3, flightId: 'f1' });
  reloj.tick();
  reloj.tick();
  reloj.tick();
  pedidos[0].resolve({ status: 503, body: null });
  pedidos[1].resolve({ status: 503, body: { reason: 42 } });
  pedidos[2].resolve({ status: 503 });
  await drenar();
  const snap = loadgen.snapshot(id);
  assert.deepEqual(snap.byStatus, { 503: 3 });
  assert.deepEqual(snap.byReason, {});
  assert.equal(snap.completed, 3);
});

test('un reason en un status que no es 503 no cuenta en byReason', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' });
  reloj.tick();
  pedidos[0].resolve({ status: 500, body: { reason: 'no_quorum' } });
  await drenar();
  const snap = loadgen.snapshot(id);
  assert.deepEqual(snap.byStatus, { 500: 1 });
  assert.deepEqual(snap.byReason, {});
});

test('una respuesta sin status cuenta como completada sin romper ni contar por status', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 2, flightId: 'f1' });
  reloj.tick();
  reloj.tick();
  pedidos[0].resolve(undefined);
  pedidos[1].resolve(null);
  await drenar();
  const snap = loadgen.snapshot(id);
  assert.equal(snap.completed, 2);
  assert.deepEqual(snap.byStatus, {});
  assert.equal(snap.errors, 0);
  assert.ok(snap.finishedAt);
});

test('seats: si la reserva rechaza, el token cuenta en errors y no se piden asientos', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({ kind: 'seats', rate: 1000, limit: 2, flightId: 'f1', seats: ['12A'] });
  reloj.tick();
  reloj.tick();
  pedidos[0].reject(new Error('ECONNREFUSED'));
  await drenar();
  assert.equal(pedidos.length, 2, 'no mandó asientos para el token cuya reserva rechazó');
  let snap = loadgen.snapshot(id);
  assert.equal(snap.errors, 1);
  assert.equal(snap.completed, 1);
  assert.deepEqual(snap.byStatus, {});

  pedidos[1].resolve({ status: 201, body: {} });
  await drenar();
  assert.equal(pedidos.length, 3, 'el otro token sí sigue con sus asientos');
  pedidos[2].reject(new Error('ECONNRESET'));
  await drenar();
  snap = loadgen.snapshot(id);
  assert.equal(snap.errors, 2, 'un pedido de asientos sin respuesta también es error');
  assert.deepEqual(snap.byStatus, {});
  assert.ok(snap.finishedAt);
});

test('seats: cada token usa su propio reservationId y userId en los dos pedidos', async () => {
  const { loadgen, reloj, pedidos } = crearHarness();
  const id = loadgen.start({ kind: 'seats', rate: 1000, limit: 2, flightId: 'f1', seats: ['1A', '1B'] });
  reloj.tick();
  reloj.tick();
  pedidos[0].resolve({ status: 201, body: {} });
  pedidos[1].resolve({ status: 201, body: {} });
  await drenar();
  assert.deepEqual(
    pedidos.map((p) => [p.op.kind, p.op.reservationId, p.op.userId]),
    [
      ['reserve', `${id}-r1`, `u-${id}-1`],
      ['reserve', `${id}-r2`, `u-${id}-2`],
      ['seats', `${id}-r1`, `u-${id}-1`],
      ['seats', `${id}-r2`, `u-${id}-2`],
    ],
  );
  assert.deepEqual(pedidos[2].op.seats, ['1A', '1B']);
  assert.equal(pedidos[0].op.seats, undefined, 'el op de reserva no lleva seats');
});

test('stop inmediatamente después de start cierra la tanda sin pedidos', () => {
  const { loadgen, reloj } = crearHarness();
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 10, flightId: 'f1' });
  loadgen.stop(id);
  const snap = loadgen.snapshot(id);
  assert.equal(snap.stopped, true);
  assert.equal(snap.sent, 0);
  assert.ok(snap.finishedAt, 'no quedó nada en vuelo, así que terminó');
  assert.equal(reloj.activos(), 0);
});

test('stop frena el intervalo con clearIntervalFn y no dos veces', () => {
  const { loadgen, reloj } = crearHarness();
  const limpiados = [];
  const loadgen2 = createLoadGen({
    sender: () => new Promise(() => {}),
    setIntervalFn: reloj.setIntervalFn,
    clearIntervalFn: (fn) => {
      limpiados.push(fn);
      reloj.clearIntervalFn(fn);
    },
  });
  const id = loadgen2.start({ kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' });
  loadgen2.stop(id);
  loadgen2.stop(id);
  assert.equal(limpiados.length, 1, 'el segundo stop no vuelve a limpiar');
  assert.equal(reloj.activos(), 0);
});
