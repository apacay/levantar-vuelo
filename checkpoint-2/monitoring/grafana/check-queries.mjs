// Corre cada consulta del dashboard contra Prometheus y dice cuales fallan.
// El check.mjs solo valida la estructura del JSON: esto valida el PromQL.
import { readFileSync } from 'node:fs'

const PROM = process.env.PROM ?? 'http://127.0.0.1:9090'
const d = JSON.parse(readFileSync(new URL('./dashboards/picos.json', import.meta.url)))
// El mismo rango que uso para mirar el pico de la demo.
const end = Math.floor(Date.parse('2026-11-30T13:57:30Z') / 1000)
let bad = 0

for (const p of d.panels) {
  for (const t of p.targets) {
    // Las consultas usan el rango fijo de 30s, no de la ventana del panel.
    const expr = t.expr.replaceAll('$instance', '.*')
    const url = `${PROM}/api/v1/query_range?query=${encodeURIComponent(expr)}&start=${end - 60}&end=${end}&step=15`
    const r = await fetch(url)
    const j = await r.json()
    const points = j.status === 'success' ? j.data.result.length : 0
    const ok = j.status === 'success'
    if (!ok) bad++
    const tag = ok ? `OK   ${String(points).padStart(2)} series` : 'FALLA       '
    console.log(`  #${p.id} ${tag} ${t.legendFormat ?? t.refId}`)
    if (!ok) console.log(`        ${j.error}`)
  }
}

console.log(bad ? `\n${bad} consulta(s) INVALIDA(S)` : '\nOK: las 19 consultas son PromQL valido')
process.exit(bad ? 1 : 0)
