// Generador de carga: emite tokens a un ritmo fijo y, por cada token, llama a
// un `sender` inyectado. No sabe nada de HTTP ni usa timers reales: el
// `sender`, el `setInterval` y el `clearInterval` los pasa quien lo crea, así
// se prueba con falsos.

const RESERVE = 'reserve';
const SEATS = 'seats';
const TICK_MS = 1; // duración del tick en ms
const MS_POR_SEGUNDO = 1000;
const MAX_RATE = 2000;

// Muestra un valor en un mensaje de error sin que `undefined` o un objeto se
// vean como "[object Object]".
function mostrar(valor) {
  if (typeof valor === 'string') return `"${valor}"`;
  if (typeof valor === 'object' && valor !== null) {
    try {
      return JSON.stringify(valor);
    } catch {
      return String(valor);
    }
  }
  return String(valor);
}

// Valida la config de `start`. Lanza antes de arrancar nada.
function validarConfig(config) {
  if (typeof config !== 'object' || config === null) {
    throw new Error(`config inválida: se esperaba un objeto, llegó ${mostrar(config)}`);
  }
  const { kind, rate, limit, seats } = config;

  if (kind !== RESERVE && kind !== SEATS) {
    throw new Error(`kind inválido: debe ser "reserve" o "seats", llegó ${mostrar(kind)}`);
  }
  if (!Number.isInteger(rate) || rate < 1 || rate > MAX_RATE) {
    throw new Error(`rate inválido: debe ser un entero entre 1 y ${MAX_RATE}, llegó ${mostrar(rate)}`);
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`limit inválido: debe ser un entero mayor o igual a 1, llegó ${mostrar(limit)}`);
  }
  if (kind === SEATS && (!Array.isArray(seats) || seats.length === 0)) {
    throw new Error('seats inválido: con kind "seats" hace falta un array con al menos un asiento');
  }
}

// Crea el estado interno de una tanda.
function crearTanda(id, config, startedAt) {
  return {
    id,
    kind: config.kind,
    rate: config.rate,
    limit: config.limit,
    flightId: config.flightId,
    seats: config.seats,
    sent: 0,
    completed: 0,
    errors: 0,
    byStatus: {},
    byReason: {},
    startedAt,
    finishedAt: null,
    stopped: false,
    timer: null,
  };
}

// Snapshot público de una tanda: una copia, para que quien la lee no pueda
// modificar los contadores del generador.
function snapshotDe(tanda) {
  return {
    id: tanda.id,
    kind: tanda.kind,
    rate: tanda.rate,
    limit: tanda.limit,
    flightId: tanda.flightId,
    sent: tanda.sent,
    completed: tanda.completed,
    byStatus: { ...tanda.byStatus },
    byReason: { ...tanda.byReason },
    errors: tanda.errors,
    startedAt: tanda.startedAt,
    finishedAt: tanda.finishedAt,
    stopped: tanda.stopped,
  };
}

// Suma uno a `contador[clave]` (crea la clave si no existe).
function sumar(contador, clave) {
  contador[clave] = (contador[clave] ?? 0) + 1;
}

// Registra el resultado de un pedido en los contadores de la tanda.
function contar(tanda, respuesta) {
  const status = respuesta?.status;
  // Sin status no hay nada que contar (respuesta vacía o malformed): el token
  // ya cuenta como completed, pero no aparece en byStatus.
  if (!Number.isInteger(status)) return;
  sumar(tanda.byStatus, status);
  const reason = status === 503 ? respuesta.body?.reason : undefined;
  if (typeof reason === 'string') sumar(tanda.byReason, reason);
}

// Un token terminó: si su promesa rechazó cuenta como error (sin respuesta);
// si no, por status. Cada token cuenta una sola vez.
function cerrarToken(tanda, alTerminar, resultado) {
  if (resultado.ok) {
    contar(tanda, resultado.value);
  } else {
    tanda.errors += 1;
  }
  tanda.completed += 1;
  cerrarSiTermino(tanda, alTerminar);
}

// True si la tanda todavía puede emitir tokens: no la frenaron y no llegó al
// limit.
function vaAEmitirMas(tanda) {
  return tanda.timer !== null && tanda.sent < tanda.limit;
}

// Cierra la tanda si ya no va a emitir más y no queda ningún pedido en vuelo.
function cerrarSiTermino(tanda, alTerminar) {
  if (!vaAEmitirMas(tanda) && tanda.completed >= tanda.sent) alTerminar(tanda);
}

// Crea el generador. `sender`, `setIntervalFn` y `clearIntervalFn` se pueden
// inyectar; si no vienen, usa los globales.
export function createLoadGen({ sender, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  const tandas = new Map();

  function frenar(tanda) {
    if (tanda.timer !== null) {
      clearIntervalFn(tanda.timer);
      tanda.timer = null;
    }
  }

  function emitir(tanda) {
    const n = tanda.sent + 1;
    tanda.sent = n;
    const op = {
      kind: RESERVE,
      flightId: tanda.flightId,
      reservationId: `${tanda.id}-r${n}`,
      userId: `u-${tanda.id}-${n}`,
    };
    try {
      if (tanda.kind === RESERVE) return Promise.resolve(sender(op));
      // seats: primero la reserva; recién cuando responde, los asientos.
      return Promise.resolve(sender(op)).then(() =>
        sender({ ...op, kind: SEATS, seats: tanda.seats }),
      );
    } catch (error) {
      // Un sender que lanza es tan "sin respuesta" como uno que rechaza.
      return Promise.reject(error);
    }
  }

  function lanzarToken(tanda) {
    const promesa = emitir(tanda);
    promesa.then(
      (respuesta) => cerrarToken(tanda, finalizar, { ok: true, value: respuesta }),
      () => cerrarToken(tanda, finalizar, { ok: false }),
    );
  }

  function finalizar(tanda) {
    if (tanda.finishedAt !== null) return;
    frenar(tanda);
    tanda.finishedAt = Date.now();
  }

  function tick(tanda) {
    const porTick = Math.ceil((tanda.rate * TICK_MS) / MS_POR_SEGUNDO);
    for (let i = 0; i < porTick && tanda.sent < tanda.limit; i++) {
      lanzarToken(tanda);
    }
    if (tanda.sent >= tanda.limit) {
      frenar(tanda);
      cerrarSiTermino(tanda, finalizar);
    }
  }

  function start(config) {
    validarConfig(config);
    const id = `t${tandas.size + 1}`;
    const tanda = crearTanda(id, config, Date.now());
    tandas.set(id, tanda);
    tanda.timer = setIntervalFn(() => tick(tanda), TICK_MS);
    return id;
  }

  function stop(id) {
    const tanda = tandas.get(id);
    if (!tanda) return;
    tanda.stopped = true;
    frenar(tanda);
    // Si no queda nada en vuelo, nadie más va a cerrar la tanda.
    cerrarSiTermino(tanda, finalizar);
  }

  function snapshot(id) {
    const tanda = tandas.get(id);
    return tanda ? snapshotDe(tanda) : null;
  }

  function list() {
    return [...tandas.values()].map(snapshotDe);
  }

  return { start, stop, snapshot, list };
}
