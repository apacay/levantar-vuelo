// Puente entre el generador (loadgen.mjs, que no sabe nada de HTTP) y la API
// del checkpoint 2: devuelve el `sender` que espera `createLoadGen`.
//
// Recibe una operación y devuelve `{status, body}`, que es lo que el generador
// cuenta en `byStatus` y, para los 503, en `byReason` (la API manda
// `{"error": ..., "reason": "no_quorum"}` en las fallas transitorias).
//
// `fetchFn` se inyecta para probarlo sin servidor.

const RESERVE = 'reserve';
const SEATS = 'seats';
const JSON_HEADERS = { 'content-type': 'application/json' };

export function createSender({ baseUrl, fetchFn = fetch } = {}) {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw new Error(`baseUrl inválido: debe ser un texto no vacío, llegó ${JSON.stringify(baseUrl)}`);
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('fetchFn inválido: debe ser una función');
  }
  // Sin la barra final, así las rutas se pegan sin duplicarla
  const raiz = baseUrl.replace(/\/+$/, '');

  return async function sender(op) {
    const { url, body } = pedido(raiz, op);

    const respuesta = await fetchFn(url, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    });

    return { status: respuesta.status, body: await cuerpo(respuesta) };
  };
}

// La ruta y el body de cada operación. Los ids van escapados: el generador los
// arma solo, pero el flightId lo elige quien corre la carga.
function pedido(raiz, op) {
  const flightId = encodeURIComponent(op.flightId);

  if (op.kind === RESERVE) {
    return {
      url: `${raiz}/flights/${flightId}/reservations`,
      body: { reservation_id: op.reservationId, user_id: op.userId },
    };
  }

  if (op.kind === SEATS) {
    const reservationId = encodeURIComponent(op.reservationId);
    return {
      url: `${raiz}/flights/${flightId}/reservations/${reservationId}/seats`,
      body: { seats: op.seats },
    };
  }

  throw new Error(`kind inválido: debe ser "${RESERVE}" o "${SEATS}", llegó ${JSON.stringify(op.kind)}`);
}

// El cuerpo puede no ser JSON (un 502 de un proxy, un 204 sin cuerpo). No es
// un error: el token igual cuenta por su status.
async function cuerpo(respuesta) {
  try {
    return await respuesta.json();
  } catch {
    return undefined;
  }
}
