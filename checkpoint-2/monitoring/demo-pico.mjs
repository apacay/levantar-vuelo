// Demo del monitoreo: genera un pico de demanda sobre un vuelo y lo sostiene
// el tiempo suficiente para verlo en Grafana y para que disparen las alertas.
//
//   node monitoring/demo-pico.mjs            (usa el generador del simulador)
//
// Manda los pedidos a nginx (localhost:4000), igual que un cliente real.
import { createLoadGen } from '../../simulador/loadgen.mjs'

const BASE = process.env.BASE ?? 'http://localhost:4000'
const RATE = Number(process.env.RATE ?? 800)
const SEGUNDOS = Number(process.env.SEGUNDOS ?? 60)
const FLIGHT = process.env.FLIGHT ?? 'mon-pico'
const DESDE = new Date(Date.now() + 7 * 86400_000).toISOString()
// La oferta tiene que sobrevivir a la demo: si se vence a mitad del pico, el
// vuelo se cierra y responde 410, que no es saturacion.
const HASTA = new Date(Date.now() + 24 * 3600_000).toISOString()

async function api(method, path, body) {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  let json = null
  try { json = await r.json() } catch { /* 204 o vacio */ }
  return { status: r.status, body: json }
}

// El "sender" que le inyecta al generador: cada token es una reserva.
const sender = (op) => api('POST', `/flights/${op.flightId}/reservations`, {
  reservation_id: op.reservationId, user_id: op.userId,
})

async function main() {
  console.log(`vuelo ${FLIGHT} | ${RATE} pedidos/s durante ${SEGUNDOS}s -> ${BASE}`)

  // Crea el vuelo si no existe. Capacidad alta para que no se agote y el
  // rechazo venga solo por saturacion del mailbox.
  const f = await api('POST', '/flights', {
    id: FLIGHT, airline: 'MON', aircraft_type: 'A320', origin: 'EZE', destination: 'MAD',
    departs_at: DESDE, offer_ends_at: HASTA,
    capacity: { window: 100_000, aisle: 100_000, middle: 100_000 },
  })
  console.log(`  crear vuelo: ${f.status} ${f.status === 201 ? 'ok' : (f.body?.error ?? '')}`)
  if (![201, 409].includes(f.status)) process.exit(1)

  const gen = createLoadGen({ sender })
  const id = gen.start({ kind: 'reserve', rate: RATE, limit: RATE * SEGUNDOS, flightId: FLIGHT })
  console.log(`  tanda ${id} arrancada`)

  // Un estado por segundo, para ver el pico en la terminal.
  const timer = setInterval(() => {
    const s = gen.snapshot(id)
    if (!s) return
    const st = Object.entries(s.byStatus).map(([k, v]) => `${k}:${v}`).join(' ')
    const rz = Object.entries(s.byReason).map(([k, v]) => `${k}:${v}`).join(' ')
    console.log(`  ${String(s.sent).padStart(6)} enviados | ${st}${rz ? ` | ${rz}` : ''}`)
    if (s.finishedAt !== null) clearInterval(timer)
  }, 1000)
}

main().catch((e) => { console.error(e); process.exit(1) })
