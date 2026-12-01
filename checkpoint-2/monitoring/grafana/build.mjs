// Genera el dashboard de Grafana:  node monitoring/grafana/build.mjs
// Arma el JSON por codigo para que no haya que escribirlo a mano. El JSON
// generado (dashboards/picos.json) es el que Grafana carga: se commitea, y no
// hace falta Node para levantar el stack.
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const ds = { type: 'prometheus', uid: 'prometheus' }
let id = 0
const ref = (i) => String.fromCharCode(65 + i)

// Un numero grande con el ultimo valor de la consulta.
function stat(title, expr, unit, steps, x, w) {
  return {
    id: ++id, title, type: 'stat', datasource: ds,
    gridPos: { h: 5, w, x, y: 0 },
    fieldConfig: {
      defaults: {
        unit, decimals: 1,
        color: { mode: 'thresholds' },
        thresholds: { mode: 'absolute', steps }
      },
      overrides: []
    },
    options: {
      reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
      graphMode: 'area', colorMode: 'value', textMode: 'value', justifyMode: 'auto'
    },
    targets: [{ datasource: ds, editorMode: 'code', expr, range: true, refId: 'A' }]
  }
}

// Una serie de tiempo con una o mas consultas: [[leyenda, expr], ...].
function serie(title, queries, unit, y, h = 7) {
  return {
    id: ++id, title, type: 'timeseries', datasource: ds,
    gridPos: { h, w: 24, x: 0, y },
    fieldConfig: {
      defaults: {
        unit, decimals: 2, min: 0,
        custom: {
          drawStyle: 'line', lineInterpolation: 'smooth', lineWidth: 2,
          fillOpacity: 12, showPoints: 'never', spanNulls: true
        }
      },
      overrides: []
    },
    options: {
      legend: { displayMode: 'table', placement: 'right', showLegend: true },
      tooltip: { mode: 'multi', sort: 'desc' }
    },
    targets: queries.map(([legend, expr], i) => ({
      datasource: ds, editorMode: 'code', expr, legendFormat: legend, range: true, refId: ref(i)
    }))
  }
}

// El filtro de nodo: "Todos" agrega el cluster, o un nodo por su IP.
const variable = {
  name: 'instance', label: 'Nodo', type: 'query', datasource: ds,
  define: { query: 'label_values(levantar_http_requests_total, instance)', refresh: 2 },
  includeAll: true, allValue: '.*', multi: true, current: { text: 'Todos', value: '$__all' }
}

// La historia de un pico, en orden: sube el trafico, se llena la cola,
// empiezan los rechazos y sube la latencia.
// Un solo selector por metrica: PromQL no acepta dos bloques de llaves
// seguidos ("{...}{...}"), los filtros van todos dentro del mismo.
const sel = (metric, extra = '') => `${metric}{instance=~"$instance"${extra ? `,${extra}` : ''}}`
const req = 'levantar_http_requests_total'
const ops = 'levantar_flight_operations_total'
const dur = 'levantar_http_request_duration_seconds'
const rate30 = (s) => `sum(rate(${s}[30s]))`

const panels = [
  stat('Pedidos por segundo', rate30(sel(req)), 'reqps',
    [{ color: 'green', value: null }, { color: 'orange', value: 300 }, { color: 'red', value: 500 }], 0, 8),
  stat('Rechazados por saturacion (por segundo)', rate30(sel(ops, 'result="overloaded"')), 'reqps',
    [{ color: 'green', value: null }, { color: 'red', value: 0.01 }], 8, 8),
  stat('Alertas activas', 'count(ALERTS{alertstate="firing", servicio="levantar"})', 'short',
    [{ color: 'green', value: null }, { color: 'red', value: 1 }], 16, 8),

  serie('1. Trafico: pedidos por segundo y estado', [
    ['2xx', rate30(sel(req, 'status=~"2.."'))],
    ['4xx', rate30(sel(req, 'status=~"4.."'))],
    ['5xx', rate30(sel(req, 'status=~"5.."'))]
  ], 'reqps', 5),

  serie('2. Cola: pedidos esperando en el mailbox del vuelo mas cargado', [
    ['Maximo', `max(levantar_flight_mailbox_len{instance=~"$instance"})`],
    ['Total', `sum(levantar_flight_mailbox_len{instance=~"$instance"})`]
  ], 'short', 12),

  serie('3. Rechazos: operaciones por resultado', [
    ['ok', rate30(sel(ops, 'result="ok"'))],
    ['overloaded', rate30(sel(ops, 'result="overloaded"'))],
    ['no_quorum', rate30(sel(ops, 'result="no_quorum"'))],
    ['stale_epoch', rate30(sel(ops, 'result="stale_epoch"'))],
    ['error', rate30(sel(ops, 'result="error"'))]
  ], 'ops', 19),

  serie('4. Latencia: promedio por ruta (segundos)', [
    ['/flights/:id', `sum by (route) (rate(${dur}_sum{route="/flights/:id"}[30s])) / sum by (route) (rate(${dur}_count{route="/flights/:id"}[30s]))`],
    ['/flights/:id/reservations', `sum by (route) (rate(${dur}_sum{route="/flights/:id/reservations"}[30s])) / sum by (route) (rate(${dur}_count{route="/flights/:id/reservations"}[30s]))`],
    ['/flights/:id/reservations/:rid/seats', `sum by (route) (rate(${dur}_sum{route="/flights/:id/reservations/:rid/seats"}[30s])) / sum by (route) (rate(${dur}_count{route="/flights/:id/reservations/:rid/seats"}[30s]))`]
  ], 's', 26),

  serie('Cluster: vuelos activos, copias en memoria y nodos conectados', [
    ['Vuelos activos', `sum(levantar_flights_active{instance=~"$instance"})`],
    ['Copias en memoria', `sum(levantar_replicas_in_memory{instance=~"$instance"})`],
    ['Nodos visibles', `count(up{job="levantar"})`]
  ], 'short', 33)
]

const dashboard = {
  uid: 'levantar-picos',
  title: 'Levantar Vuelo: picos de demanda',
  tags: ['levantar'], timezone: 'browser', schemaVersion: 39, version: 1,
  refresh: '1s', time: { from: 'now-5m', to: 'now' },
  graphTooltip: 1, editable: true,
  templating: { list: [variable] },
  annotations: { list: [] },
  links: [{ title: 'Alertas en Prometheus', type: 'link', url: 'http://localhost:9090/alerts', targetBlank: true }],
  panels
}

const out = fileURLToPath(new URL('./dashboards/picos.json', import.meta.url))
writeFileSync(out, JSON.stringify(dashboard, null, 2) + '\n')
console.log(`ok: ${panels.length} paneles -> ${out}`)
