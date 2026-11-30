// Tests del generador de carga. Ni el sender ni el intervalo ni el reloj son
// reales: el sender falso anota cada pedido para que el test lo resuelva o
// rechace a mano, y el reloj falso tiene un `Date.now()` que el test avanza a
// mano antes de disparar el tick. Nada depende de timers reales.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoadGen } from '../loadgen.mjs';

// La función real, capturada antes de que ningún test la mockee.
const realNow = Date.now;

// Reloj falso: guarda el callback del intervalo de cada tanda y controla
// `Date.now()` con `t.mock.method`, que Node restaura al terminar el test.
// OJO: el mock se instala UNA sola vez por contexto de test. Si el mismo `t`
// pidiera dos relojes y cada uno instalara el suyo, Node restauraría en LIFO
// y al terminar quedaría instalado el primer fake en vez de la función real
// (y todos los tests siguientes correrían con el reloj clavado). Por eso la
// hora es una por contexto (`horasPorContexto`, un WeakMap sobre `t`): todos
// los relojes de un mismo test comparten la misma `Date.now()`.
// El generador emite por deadline acumulado: cada token tiene su hora de
// vencimiento (startedAt + n * 1000 / rate) y un tick emite todos los
// vencidos. `avanzar(ms)` mueve el reloj y dispara UN tick: si pasaron 15 ms
// y la tasa es 2000/s, ese solo tick emite los 30 tokens atrasados.
const horasPorContexto = new WeakMap();
function crearRelojFalso(t) {
  const callbacks = new Set();
  const periodos = [];
  let hora;
  if (horasPorContexto.has(t)) {
    hora = horasPorContexto.get(t);
  } else {
    hora = { ahora: 1_000_000 };
    horasPorContexto.set(t, hora);
    t.mock.method(Date, 'now', () => hora.ahora);
  }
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
    // Deja pasar `ms` de reloj sin disparar ningún tick.
    pasar(ms) {
      hora.ahora += ms;
    },
    // Un tick sin que pase tiempo.
    tick() {
      // Copia: un callback puede frenarse a sí mismo al llegar al limit.
      for (const fn of [...callbacks]) fn();
    },
    // Avanza el reloj `ms` y dispara un solo tick (lo que hace un setInterval
    // real que se demoró `ms`).
    avanzar(ms) {
      hora.ahora += ms;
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

// Un loadgen con los dos falsos ya inyectados. `t` es el contexto del test:
// hace falta para el mock de `Date.now`.
function crearHarness(t) {
  const reloj = crearRelojFalso(t);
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

test('reserve: emite un token por tick y cuenta por status', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 4, flightId: 'f1' });

  assert.deepEqual(reloj.periodos, [1], 'tick de 1 ms');
  assert.equal(loadgen.snapshot(id).sent, 0, 'no emite antes del primer tick');

  // Con rate 1000/s vence 1 token por ms. En el primer tick (t=1 ms) ya
  // vencieron dos: el de t=0 y el de t=1.
  reloj.avanzar(1);
  assert.equal(loadgen.snapshot(id).sent, 2);
  assert.deepEqual(pedidos.map((p) => p.op).slice(0, 2), [
    { kind: 'reserve', flightId: 'f1', reservationId: `${id}-r1`, userId: `u-${id}-1` },
    { kind: 'reserve', flightId: 'f1', reservationId: `${id}-r2`, userId: `u-${id}-2` },
  ]);

  reloj.avanzar(1);
  assert.equal(loadgen.snapshot(id).sent, 3, 'no espera la respuesta del anterior');

  pedidos[0].resolve({ status: 201, body: { reservation_id: `${id}-r1` } });
  await drenar();
  assert.equal(loadgen.snapshot(id).completed, 1);
  assert.deepEqual(loadgen.snapshot(id).byStatus, { 201: 1 });

  reloj.avanzar(1);
  assert.equal(pedidos.length, 4, 'llegó al limit');
  pedidos[1].resolve({ status: 409, body: { error: 'reservation_id_taken' } });
  pedidos[2].resolve({ status: 503, body: { reason: 'no_quorum' } });
  pedidos[3].resolve({ status: 201, body: {} });
  await drenar();

  const snap = loadgen.snapshot(id);
  assert.deepEqual(
    pedidos.map((p) => p.op.reservationId),
    [`${id}-r1`, `${id}-r2`, `${id}-r3`, `${id}-r4`],
    'los ids del token son únicos y llevan el id de tanda');
  assert.equal(snap.sent, 4);
  assert.equal(snap.completed, 4);
  assert.deepEqual(snap.byStatus, { 201: 2, 409: 1, 503: 1 });
  assert.equal(snap.errors, 0);
});

test('reserve: rate > 1000 emite por deadline acumulado y mantiene la tasa promedio', (t) => {
  // El token n vence a los (n-1) * 1000 / rate ms. Si pasaron `ms`, tienen
  // que haberse emitido todos los vencidos, sin importar cuántos ticks hubo.
  // Valores calculados a mano: a 15 ms, rate 1001 => 16 y rate 2000 => 31.
  const casos = [
    { rate: 1001, a15: 16, a100: 101 },
    { rate: 2000, a15: 31, a100: 201 },
  ];
  for (const { rate, a15, a100 } of casos) {
    const { loadgen, reloj, pedidos } = crearHarness(t);
    const id = loadgen.start({ kind: 'reserve', rate, limit: 1000, flightId: 'f1' });
    assert.deepEqual(reloj.periodos, [1], `rate ${rate}: tick de 1 ms`);

    // 15 ticks perfectos de 1 ms = 15 ms transcurridos.
    for (let i = 0; i < 15; i++) reloj.avanzar(1);
    assert.equal(pedidos.length, a15, `rate ${rate}: 15 ms a 1 ms por tick`);

    // Ahora un setInterval que se demoró: un solo tick a los 100 ms.
    reloj.avanzar(85);
    assert.equal(pedidos.length, a100, `rate ${rate}: un tick atrasado emite todo el atraso de una`);
    assert.equal(loadgen.snapshot(id).sent, a100, `rate ${rate}: sent coincide con los pedidos`);
    // La tasa promedio es la configurada: a100 tokens en 100 ms = rate/segundo (+-1).
    assert.ok(Math.abs(a100 - rate / 10) <= 1, `rate ${rate}: tasa promedio`);
  }
});

test('reserve: no emite antes del deadline del token', (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  loadgen.start({ kind: 'reserve', rate: 1000, limit: 10, flightId: 'f1' });

  // rate 1000/s => 1 token por ms. El token n vence a los (n-1) ms.
  reloj.tick();
  assert.equal(pedidos.length, 1, 'en t=0 vence solo el primer token');

  reloj.pasar(0.5);
  reloj.tick();
  assert.equal(pedidos.length, 1, 'a los 0.5 ms todavía no venció el segundo');

  reloj.pasar(0.5);
  reloj.tick();
  assert.equal(pedidos.length, 2, 'a los 1 ms vence el segundo');
  reloj.tick();
  assert.equal(pedidos.length, 2, 'un tick sin tiempo transcurrido no emite');
});

test('reserve: un tick atrasado emite el atraso en una ráfaga y respeta el limit', (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 2000, limit: 100, flightId: 'f1' });

  // El primer tick recién llega a los 15 ms: 31 tokens de una (t=0..30).
  reloj.avanzar(15);
  assert.equal(pedidos.length, 31, 'el atraso se emite entero en un solo tick');
  assert.deepEqual(
    pedidos.slice(0, 3).map((p) => p.op.reservationId),
    [`${id}-r1`, `${id}-r2`, `${id}-r3`],
  );
  assert.equal(loadgen.snapshot(id).sent, 31);

  // La ráfaga nunca pasa el limit: a los 115 ms habría 231, salen 69 y listo.
  reloj.avanzar(100);
  assert.equal(pedidos.length, 100, 'aunque el atraso sea mayor, no emite más que el limit');
  assert.equal(reloj.activos(), 0, 'frenó al llegar al limit');
  reloj.avanzar(100);
  assert.equal(pedidos.length, 100, 'no emite más después del limit');
});

test('seats: dos pedidos por token y cuenta el status del pedido de asientos', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'seats', rate: 1000, limit: 2, flightId: 'f1', seats: ['12A'] });

  // rate 1000/s: el primer tick (t=1 ms) ya trae los dos tokens (t=0 y t=1).
  reloj.avanzar(1);
  assert.deepEqual(
    pedidos.map((p) => p.op.kind),
    ['reserve', 'reserve'],
    'cada token arranca con su reserva',
  );
  assert.deepEqual(pedidos[0].op, {
    kind: 'reserve',
    flightId: 'f1',
    reservationId: `${id}-r1`,
    userId: `u-${id}-1`,
  });
  assert.equal(loadgen.snapshot(id).sent, 2);

  // El token 1 sigue cuando responde su reserva.
  pedidos[0].resolve({ status: 201, body: { reservation_id: `${id}-r1` } });
  await drenar();
  assert.deepEqual(pedidos.map((p) => p.op.kind), ['reserve', 'reserve', 'seats']);
  assert.deepEqual(pedidos[2].op, {
    kind: 'seats',
    flightId: 'f1',
    reservationId: `${id}-r1`,
    userId: `u-${id}-1`,
    seats: ['12A'],
  });
  assert.equal(loadgen.snapshot(id).completed, 0, 'el token no termina hasta que vuelve el pedido de asientos');

  pedidos[2].resolve({ status: 409, body: { error: 'no_seats', available: {} } });
  await drenar();
  assert.deepEqual(loadgen.snapshot(id).byStatus, { 409: 1 }, 'solo cuenta el status de los asientos');
  assert.equal(loadgen.snapshot(id).completed, 1);
  assert.equal(loadgen.snapshot(id).errors, 0);

  // Segundo token: la reserva da 503 y aun así se manda el pedido de asientos,
  // que es el que se cuenta.
  pedidos[1].resolve({ status: 503, body: { reason: 'no_quorum' } });
  await drenar();
  assert.equal(pedidos.length, 4, 'mandó los asientos aunque la reserva dio 503');
  assert.equal(pedidos[3].op.reservationId, `${id}-r2`);

  pedidos[3].resolve({ status: 200, body: { assigned: ['12A'] } });
  await drenar();
  const snap = loadgen.snapshot(id);
  assert.deepEqual(snap.byStatus, { 409: 1, 200: 1 }, 'el 503 de la reserva no se cuenta');
  assert.deepEqual(snap.byReason, {}, 'el reason de la reserva no se cuenta');
  assert.equal(snap.sent, 2);
  assert.equal(snap.completed, 2);
  assert.equal(snap.errors, 0);
});

test('503: cuenta ademas por reason', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 4, flightId: 'f1' });

  reloj.avanzar(1);
  reloj.avanzar(1);
  reloj.avanzar(1);
  assert.equal(pedidos.length, 4, 't=0,1,2,3 ms');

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

test('sender que rechaza cuenta en errors', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 2, flightId: 'f1' });

  reloj.avanzar(1);
  assert.equal(pedidos.length, 2, 'el limit es 2: salen los dos en el primer tick');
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

test('limit: al llegar se frena solo y pone finishedAt', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 3, flightId: 'f1' });
  const snap0 = loadgen.snapshot(id);

  assert.ok(Number.isFinite(snap0.startedAt), 'startedAt es un número');
  assert.equal(snap0.finishedAt, null, 'arranca sin finishedAt');

  reloj.avanzar(1);
  assert.equal(loadgen.snapshot(id).sent, 2, 't=0 y t=1');
  assert.equal(reloj.activos(), 1, 'todavía no llegó al limit');
  reloj.avanzar(1);
  assert.equal(loadgen.snapshot(id).sent, 3, 'llegó al limit');
  assert.equal(reloj.activos(), 0, 'frenó el intervalo');
  assert.equal(loadgen.snapshot(id).finishedAt, null, 'aún hay pedidos en vuelo');

  reloj.avanzar(1);
  reloj.avanzar(1);
  assert.equal(pedidos.length, 3, 'no emite más tokens después del limit');

  pedidos[0].resolve({ status: 201, body: {} });
  await drenar();
  assert.equal(loadgen.snapshot(id).finishedAt, null, 'sigue habiendo pedidos en vuelo');

  pedidos[1].resolve({ status: 201, body: {} });
  pedidos[2].resolve({ status: 201, body: {} });
  await drenar();
  const snap = loadgen.snapshot(id);
  assert.ok(Number.isFinite(snap.finishedAt), 'terminó cuando no quedan pedidos en vuelo');
  assert.ok(snap.finishedAt >= snap.startedAt);
  assert.equal(snap.stopped, false, 'frenarse sola no es un stop');
});

test('stop: no emite mas tokens', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 5, flightId: 'f1' });

  reloj.avanzar(1);
  assert.equal(pedidos.length, 2, 't=0 y t=1');

  loadgen.stop(id);
  reloj.avanzar(1);
  reloj.avanzar(1);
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

test('validación: start rechaza una config inválida antes de arrancar nada', (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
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
    ['flightId ausente', { kind: 'reserve', rate: 1000, limit: 1 }],
    ['flightId vacío', { ...valida, flightId: '' }],
    ['flightId con solo espacios', { ...valida, flightId: '   ' }],
    ['flightId que no es texto', { ...valida, flightId: 42 }],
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

test('validación: los mensajes de error son en español y nombran el campo', (t) => {
  const { loadgen } = crearHarness(t);
  const valida = { kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' };
  const mensajes = [
    { ...valida, kind: 'foo' },
    { ...valida, rate: 0 },
    { ...valida, limit: 0 },
    { ...valida, kind: 'seats' },
    { ...valida, flightId: '' },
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
  assert.match(mensajes[4], /flightId/);
});

test('snapshot de un id desconocido devuelve null y stop lo ignora', (t) => {
  const { loadgen } = crearHarness(t);
  assert.equal(loadgen.snapshot('inexistente'), null);
  loadgen.stop('inexistente'); // no lanza
  assert.deepEqual(loadgen.list(), []);
});

test('list devuelve las tandas en orden de arranque y varias coexisten', (t) => {
  const { loadgen, reloj } = crearHarness(t);
  const a = loadgen.start({ kind: 'reserve', rate: 1000, limit: 3, flightId: 'f-a' });
  const b = loadgen.start({ kind: 'seats', rate: 2000, limit: 5, flightId: 'f-b', seats: ['1A'] });
  assert.notEqual(a, b, 'los ids son únicos por tanda');
  assert.deepEqual(
    loadgen.list().map((s) => [s.id, s.kind, s.flightId]),
    [
      [a, 'reserve', 'f-a'],
      [b, 'seats', 'f-b'],
    ],
  );
  assert.equal(reloj.activos(), 2, 'las dos tandas tienen su intervalo');

  // A los 2 ms: a (1000/s) tiene los de t=0,1,2 => 3; b (2000/s) los de
  // t=0, 0.5, 1, 1.5, 2 => 5. Ambas llegan a su limit en el mismo tick.
  reloj.avanzar(2);
  assert.equal(loadgen.snapshot(a).sent, 3, 'tanda a: 1000/s');
  assert.equal(loadgen.snapshot(b).sent, 5, 'tanda b: 2000/s');
  assert.equal(reloj.activos(), 0, 'ambas llegaron a su limit y frenaron');
});

test('el snapshot es una copia: modificarlo no cambia los contadores', (t) => {
  const { loadgen, reloj } = crearHarness(t);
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

test('byStatus y byReason usan claves de texto y sobreviven a JSON', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 2, flightId: 'f1' });
  reloj.avanzar(1);
  assert.equal(pedidos.length, 2);
  pedidos[0].resolve({ status: 503, body: { reason: 'no_quorum' } });
  pedidos[1].resolve({ status: 409, body: { error: 'x' } });
  await drenar();
  assert.equal(JSON.stringify(loadgen.snapshot(id).byStatus), '{"409":1,"503":1}');
  assert.equal(JSON.stringify(loadgen.snapshot(id).byReason), '{"no_quorum":1}');
});

test('un 503 sin reason, o con reason que no es texto, no cuenta en byReason', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 3, flightId: 'f1' });
  reloj.avanzar(1);
  reloj.avanzar(1);
  assert.equal(pedidos.length, 3);
  pedidos[0].resolve({ status: 503, body: null });
  pedidos[1].resolve({ status: 503, body: { reason: 42 } });
  pedidos[2].resolve({ status: 503 });
  await drenar();
  const snap = loadgen.snapshot(id);
  assert.deepEqual(snap.byStatus, { 503: 3 });
  assert.deepEqual(snap.byReason, {});
  assert.equal(snap.completed, 3);
});

test('un reason en un status que no es 503 no cuenta en byReason', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' });
  reloj.tick();
  pedidos[0].resolve({ status: 500, body: { reason: 'no_quorum' } });
  await drenar();
  const snap = loadgen.snapshot(id);
  assert.deepEqual(snap.byStatus, { 500: 1 });
  assert.deepEqual(snap.byReason, {});
});

test('una respuesta sin status cuenta como completada sin romper ni contar por status', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 2, flightId: 'f1' });
  reloj.avanzar(1);
  assert.equal(pedidos.length, 2);
  pedidos[0].resolve(undefined);
  pedidos[1].resolve(null);
  await drenar();
  const snap = loadgen.snapshot(id);
  assert.equal(snap.completed, 2);
  assert.deepEqual(snap.byStatus, {});
  assert.equal(snap.errors, 0);
  assert.ok(snap.finishedAt);
});

test('un reason que choca con una clave de Object.prototype se cuenta como clave propia', async (t) => {
  // `reason` lo elige el servidor: puede ser "constructor", "__proto__",
  // "toString"... Tienen que contarse como claves propias y serializarse
  // como número, sin pisar ni heredar nada del prototipo.
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 5, flightId: 'f1' });
  // t=0,1,2,3,4 ms => 5 tokens.
  reloj.avanzar(1);
  reloj.avanzar(1);
  reloj.avanzar(1);
  reloj.avanzar(1);
  assert.equal(pedidos.length, 5);
  const reasons = ['constructor', '__proto__', 'constructor', 'toString', 'hasOwnProperty'];
  pedidos.forEach((p, i) => p.resolve({ status: 503, body: { reason: reasons[i] } }));
  await drenar();

  const snap = loadgen.snapshot(id);
  const esperado = JSON.parse(
    '{"constructor":2,"__proto__":1,"toString":1,"hasOwnProperty":1}',
  );
  assert.deepEqual(snap.byReason, esperado);
  assert.equal(
    JSON.stringify(snap.byReason),
    '{"constructor":2,"__proto__":1,"toString":1,"hasOwnProperty":1}',
    'se serializa como números',
  );
  for (const clave of reasons) {
    assert.equal(Object.hasOwn(snap.byReason, clave), true, `"${clave}" es clave propia`);
    assert.equal(typeof snap.byReason[clave], 'number', `"${clave}" vale un número`);
  }
  assert.equal(Object.getPrototypeOf(snap.byReason), Object.prototype, 'el prototipo no cambia');
  assert.equal(snap.byStatus[503], 5);
});

test('seats: si la reserva rechaza, el token cuenta en errors y no se piden asientos', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'seats', rate: 1000, limit: 2, flightId: 'f1', seats: ['12A'] });
  reloj.avanzar(1);
  assert.equal(pedidos.length, 2, 'los dos tokens salen en el primer tick');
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

test('seats: cada token usa su propio reservationId y userId en los dos pedidos', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'seats', rate: 1000, limit: 2, flightId: 'f1', seats: ['1A', '1B'] });
  reloj.avanzar(1);
  assert.equal(pedidos.length, 2);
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

test('stop inmediatamente después de start cierra la tanda sin pedidos', (t) => {
  const { loadgen, reloj } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 10, flightId: 'f1' });
  loadgen.stop(id);
  const snap = loadgen.snapshot(id);
  assert.equal(snap.stopped, true);
  assert.equal(snap.sent, 0);
  assert.ok(snap.finishedAt, 'no quedó nada en vuelo, así que terminó');
  assert.equal(reloj.activos(), 0);
});

test('stop frena el intervalo con clearIntervalFn y no dos veces', (t) => {
  const { loadgen, reloj } = crearHarness(t);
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

test('stop sobre una tanda ya terminada no la marca como stopped', async (t) => {
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' });
  reloj.tick();
  pedidos[0].resolve({ status: 201, body: {} });
  await drenar();
  const terminada = loadgen.snapshot(id);
  assert.ok(terminada.finishedAt, 'la tanda terminó sola por el limit');
  assert.equal(terminada.stopped, false);

  loadgen.stop(id);
  const snap = loadgen.snapshot(id);
  assert.equal(snap.stopped, false, 'una tanda que terminó por el limit no pasa a stopped');
  assert.equal(snap.finishedAt, terminada.finishedAt, 'finishedAt no cambia');
});

test('si setIntervalFn lanza, start propaga el error y no deja una tanda zombi', (t) => {
  const { reloj } = crearHarness(t);
  const limpiados = [];
  const loadgen = createLoadGen({
    sender: () => new Promise(() => {}),
    setIntervalFn: () => {
      throw new Error('no hay timers');
    },
    clearIntervalFn: (fn) => {
      limpiados.push(fn);
      reloj.clearIntervalFn(fn);
    },
  });
  assert.throws(
    () => loadgen.start({ kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' }),
    /no hay timers/,
    'el error del setIntervalFn se propaga tal cual',
  );
  assert.deepEqual(loadgen.list(), [], 'no queda ninguna tanda en la lista');
  assert.equal(reloj.activos(), 0, 'no quedó ningún intervalo activo');
});

test('el reloj falso no deja Date.now mockeado al terminar el test', (t) => {
  // Dos harness sobre el MISMO contexto (el patrón del test de rate). Si cada
  // uno instalara su mock, Node restauraría en LIFO y quedaría el primer fake.
  const { loadgen: lg1, reloj: reloj1, pedidos: pedidos1 } = crearHarness(t);
  const { loadgen: lg2, reloj: reloj2, pedidos: pedidos2 } = crearHarness(t);
  assert.notEqual(reloj1, reloj2, 'son dos relojes distintos');
  assert.ok(lg1 && lg2);

  // Los dos relojes del mismo test comparten la hora (un solo Date.now()).
  // Cada reloj dispara los callbacks que él registró, pero la hora es la misma.
  lg1.start({ kind: 'reserve', rate: 1000, limit: 10, flightId: 'f1' });
  lg2.start({ kind: 'reserve', rate: 1000, limit: 10, flightId: 'f2' });
  reloj1.avanzar(1);
  assert.equal(pedidos1.length, 2, 'el reloj 1 emite para su tanda');
  assert.equal(pedidos2.length, 0, 'el reloj 2 no disparó sus callbacks');
  reloj2.tick();
  assert.equal(pedidos2.length, 2, 'pero al disparar ve la hora que avanzó el reloj 1');
  assert.equal(pedidos1.length, 2, 'y no vuelve a emitir la tanda del reloj 1');

  reloj2.avanzar(1);
  assert.equal(pedidos2.length, 3, 'avanzar el reloj 2 mueve la hora compartida');
  reloj1.tick();
  assert.equal(pedidos1.length, 3, 'así que el reloj 1 ve el avance del reloj 2');

  // Restaurar tiene que devolver la función REAL, no el primer fake.
  t.mock.restoreAll();
  assert.equal(Date.now, realNow, 'tras restoreAll, Date.now es la función real del sistema');
});

test('después del test de rate, Date.now vuelve a ser la función real', () => {
  // Este test corre después del de rate (que usa dos harness). Si el mock se
  // filtrara, Date.now seguiría clavado en un valor del reloj falso.
  assert.equal(Date.now, realNow, 'Date.now no quedó mockeado por un test anterior');
  const a = Date.now();
  const b = Date.now();
  assert.ok(b >= a, 'y el reloj avanza');
  assert.ok(Math.abs(a - realNow()) < 5000, 'da la hora real del sistema');
});

test('reserve: el deadline no se corre por acumulación de flotante (rate 1500, t=22 ms exacto)', (t) => {
  // 1000/1500 no es exacto en binario. El deadline del token 34 es la suma de
  // 33 incrementos de 1000/1500 y da 22.000000000000004, así que un tick que
  // cae exactamente en t=22 ms no lo emitía (quedaba para el tick siguiente).
  // Con el deadline derivado del índice (33 * 1000 / 1500 = 22) sí se emite.
  const { loadgen, reloj, pedidos } = crearHarness(t);
  const id = loadgen.start({ kind: 'reserve', rate: 1500, limit: 1000, flightId: 'f1' });

  reloj.avanzar(22);
  // Vencen los tokens n con (n-1) * 1000 / 1500 <= 22  =>  n <= 34.
  assert.equal(pedidos.length, 34, 'a los 22 ms exactos vencen 34 tokens, ni 33 ni 35');
  assert.equal(loadgen.snapshot(id).sent, 34);

  // Un tick después (t=23): vence solo el 35 (22.67 ms); el 36 vence a 23.33.
  reloj.avanzar(1);
  assert.equal(pedidos.length, 35, 'a los 23 ms vence uno más');
  assert.deepEqual(
    pedidos.slice(32, 35).map((p) => p.op.reservationId),
    [`${id}-r33`, `${id}-r34`, `${id}-r35`],
  );
});

test('los ids de tanda no se repiten después de un start que falló', (t) => {
  const { reloj } = crearHarness(t);
  let falla = true;
  const loadgen = createLoadGen({
    sender: () => new Promise(() => {}),
    setIntervalFn: (fn, ms) => {
      if (falla) throw new Error('no hay timers');
      return reloj.setIntervalFn(fn, ms);
    },
    clearIntervalFn: reloj.clearIntervalFn,
  });
  assert.throws(() => loadgen.start({ kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' }), /no hay timers/);
  falla = false;

  const a = loadgen.start({ kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' });
  const b = loadgen.start({ kind: 'reserve', rate: 1000, limit: 1, flightId: 'f1' });
  assert.equal(a, 't2', 'el start fallido consumió el id t1; no se reutiliza');
  assert.equal(b, 't3', 'el contador es monótono');
  assert.deepEqual(
    loadgen.list().map((s) => s.id),
    ['t2', 't3'],
  );
});
