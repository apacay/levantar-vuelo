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
  const { kind, rate, limit, flightId, seats } = config;

  if (kind !== RESERVE && kind !== SEATS) {
    throw new Error(`kind inválido: debe ser "reserve" o "seats", llegó ${mostrar(kind)}`);
  }
  if (!Number.isInteger(rate) || rate < 1 || rate > MAX_RATE) {
    throw new Error(`rate inválido: debe ser un entero entre 1 y ${MAX_RATE}, llegó ${mostrar(rate)}`);
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`limit inválido: debe ser un entero mayor o igual a 1, llegó ${mostrar(limit)}`);
  }
  if (typeof flightId !== 'string' || flightId.trim() === '') {
    throw new Error(`flightId inválido: debe ser un texto no vacío, llegó ${mostrar(flightId)}`);
  }
  if (kind === SEATS && (!Array.isArray(seats) || seats.length === 0)) {
    throw new Error('seats inválido: con kind "seats" hace falta un array con al menos un asiento');
  }
}

// Crea el estado interno de una tanda. `nextDue` es, en ms desde `startedAt`,
// el deadline del próximo token a emitir: el token n vence a los
// (n-1) * 1000 / rate, así que el primero vence en t=0.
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
    nextDue: 0,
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

// Suma uno a `contador[clave]`. Las claves vienen del servidor (`body.reason`)
// y pueden chocar con el prototipo: "constructor" ya existe heredada (por eso
// se mira `Object.hasOwn`) y "__proto__" al asignarse con `=` no crea una
// propiedad propia sino que dispara el setter del prototipo (por eso se usa
// `defineProperty`, que en las demás claves es equivalente a asignar).
function sumar(contador, clave) {
  const valor = Object.hasOwn(contador, clave) ? contador[clave] + 1 : 1;
  Object.defineProperty(contador, clave, {
    value: valor,
    enumerable: true,
    writable: true,
    configurable: true,
  });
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
  let siguienteId = 0;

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

  // Deadline acumulado: cada token tiene su hora de vencimiento y el tick
  // emite todos los vencidos. Así la tasa promedio es la configurada aunque
  // el timer se demore (en Windows un setInterval(1) tarda ~15 ms): un tick
  // atrasado emite el atraso entero en una ráfaga.
  // El deadline se deriva del índice del token y no se acumula sumando: con
  // rate 1500 el deadline del token 34 (33 incrementos de 1000/1500) daría
  // 22.000000000000004 y un tick que cae exacto en t=22 ms lo perdería.
  function tick(tanda) {
    const transcurrido = Date.now() - tanda.startedAt;
    while (tanda.nextDue <= transcurrido && tanda.sent < tanda.limit) {
      lanzarToken(tanda);
      tanda.nextDue = (tanda.sent * MS_POR_SEGUNDO) / tanda.rate;
    }
    if (tanda.sent >= tanda.limit) {
      frenar(tanda);
      cerrarSiTermino(tanda, finalizar);
    }
  }

  function start(config) {
    validarConfig(config);
    // Contador monótono: un start que falla no hace que se repita un id.
    siguienteId += 1;
    const id = `t${siguienteId}`;
    const tanda = crearTanda(id, config, Date.now());
    tandas.set(id, tanda);
    try {
      tanda.timer = setIntervalFn(() => tick(tanda), TICK_MS);
    } catch (error) {
      // Sin timer la tanda nunca emitiría: no la dejamos en la lista.
      tandas.delete(id);
      throw error;
    }
    return id;
  }

  function stop(id) {
    const tanda = tandas.get(id);
    // Una tanda que ya terminó (por el limit) no pasa a stopped.
    if (!tanda || tanda.finishedAt !== null) return;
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
