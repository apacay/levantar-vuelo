import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSender } from '../http.mjs';

// Un fetch falso que registra los pedidos y contesta lo que se le diga
function fetchFalso(respuestas = [{ status: 201, json: { reservation_id: 'r1' } }]) {
  const pedidos = [];
  let i = 0;

  const fetchFn = async (url, opciones) => {
    pedidos.push({ url, ...opciones, body: JSON.parse(opciones.body) });
    const respuesta = respuestas[Math.min(i, respuestas.length - 1)];
    i += 1;
    return {
      status: respuesta.status,
      json: async () => {
        if (respuesta.json === undefined) throw new SyntaxError('no es JSON');
        return respuesta.json;
      },
    };
  };

  return { fetchFn, pedidos };
}

const OP_RESERVE = { kind: 'reserve', flightId: 'AR1', reservationId: 't1-r1', userId: 'u-t1-1' };

test('createSender valida la baseUrl y el fetchFn', () => {
  assert.throws(() => createSender(), /baseUrl inválido/);
  assert.throws(() => createSender({ baseUrl: '   ' }), /baseUrl inválido/);
  assert.throws(() => createSender({ baseUrl: 'http://x', fetchFn: 'no' }), /fetchFn inválido/);
});

test('reserve va a POST /flights/:id/reservations con el body de la API', async () => {
  const { fetchFn, pedidos } = fetchFalso();
  const sender = createSender({ baseUrl: 'http://localhost:4000', fetchFn });

  const respuesta = await sender(OP_RESERVE);

  assert.equal(pedidos.length, 1);
  assert.equal(pedidos[0].url, 'http://localhost:4000/flights/AR1/reservations');
  assert.equal(pedidos[0].method, 'POST');
  assert.equal(pedidos[0].headers['content-type'], 'application/json');
  assert.deepEqual(pedidos[0].body, { reservation_id: 't1-r1', user_id: 'u-t1-1' });
  assert.deepEqual(respuesta, { status: 201, body: { reservation_id: 'r1' } });
});

test('seats va a POST /flights/:id/reservations/:rid/seats con los asientos', async () => {
  const { fetchFn, pedidos } = fetchFalso([{ status: 200, json: { assigned: ['window'] } }]);
  const sender = createSender({ baseUrl: 'http://localhost:4000', fetchFn });

  const respuesta = await sender({ ...OP_RESERVE, kind: 'seats', seats: ['window', 'aisle'] });

  assert.equal(pedidos[0].url, 'http://localhost:4000/flights/AR1/reservations/t1-r1/seats');
  assert.deepEqual(pedidos[0].body, { seats: ['window', 'aisle'] });
  assert.deepEqual(respuesta, { status: 200, body: { assigned: ['window'] } });
});

test('la barra final de la baseUrl no se duplica', async () => {
  const { fetchFn, pedidos } = fetchFalso();
  const sender = createSender({ baseUrl: 'http://localhost:4000///', fetchFn });

  await sender(OP_RESERVE);

  assert.equal(pedidos[0].url, 'http://localhost:4000/flights/AR1/reservations');
});

test('los ids se escapan en la ruta', async () => {
  const { fetchFn, pedidos } = fetchFalso();
  const sender = createSender({ baseUrl: 'http://localhost:4000', fetchFn });

  await sender({ ...OP_RESERVE, kind: 'seats', flightId: 'AR 1/2', reservationId: 'r#1', seats: ['any'] });

  assert.equal(pedidos[0].url, 'http://localhost:4000/flights/AR%201%2F2/reservations/r%231/seats');
});

// El 503 de la API trae {"error": ..., "reason": "no_quorum"}, que es lo que el
// generador cuenta en byReason
test('un 503 llega con su reason para que el generador lo cuente', async () => {
  const { fetchFn } = fetchFalso([
    { status: 503, json: { error: 'servicio no disponible, reintentá', reason: 'no_quorum' } },
  ]);
  const sender = createSender({ baseUrl: 'http://localhost:4000', fetchFn });

  assert.deepEqual(await sender(OP_RESERVE), {
    status: 503,
    body: { error: 'servicio no disponible, reintentá', reason: 'no_quorum' },
  });
});

test('una respuesta que no es JSON no rompe: queda el status', async () => {
  const { fetchFn } = fetchFalso([{ status: 502, json: undefined }]);
  const sender = createSender({ baseUrl: 'http://localhost:4000', fetchFn });

  assert.deepEqual(await sender(OP_RESERVE), { status: 502, body: undefined });
});

test('un kind desconocido falla antes de pedir nada', async () => {
  const { fetchFn, pedidos } = fetchFalso();
  const sender = createSender({ baseUrl: 'http://localhost:4000', fetchFn });

  await assert.rejects(() => sender({ ...OP_RESERVE, kind: 'otro' }), /kind inválido/);
  assert.equal(pedidos.length, 0);
});
