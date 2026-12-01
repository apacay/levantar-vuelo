// Valida el JSON del dashboard generado. Exit 1 si hay algo mal.
import { readFileSync } from 'node:fs'

const d = JSON.parse(readFileSync(new URL('./dashboards/picos.json', import.meta.url)))
const p = d.panels
const problems = []

if (p.length !== 8) problems.push(`se esperaban 8 paneles, hay ${p.length}`)
if (new Set(p.map((x) => x.id)).size !== p.length) problems.push('hay ids de panel repetidos')
if (new Set(p.map((x) => x.title)).size !== p.length) problems.push('hay titulos repetidos')

for (const x of p) {
  const g = x.gridPos
  if (!g || g.w > 24 || g.x + g.w > 24 || g.h < 1 || g.y < 0) problems.push(`gridPos invalido en "${x.title}"`)
  if (!x.targets?.length) problems.push(`panel sin target: "${x.title}"`)
  for (const t of x.targets || []) {
    if (!t.expr?.trim()) problems.push(`target sin expr en "${x.title}"`)
    // La llaves tienen que estar balanceadas: una Plantilla PromQL rota da un panel vacio.
    const open = (t.expr.match(/\{/g) || []).length
    const close = (t.expr.match(/\}/g) || []).length
    if (open !== close) problems.push(`llaves desbalanceadas en "${x.title}": ${t.expr}`)
    if ((t.expr.match(/\{/g) || []).length !== (t.expr.match(/\}/g) || []).length) problems.push(`parentesis desbalanceados en "${x.title}": ${t.expr}`)
    // Dos selectores seguidos ("{...}{...}") no son PromQL valido: los filtros
    // van dentro de un mismo bloque. Este error paso desapercibido porque las
    // llaves quedan balanceadas igual.
    if (/\}\s*\{/.test(t.expr)) problems.push(`dos bloques de llaves seguidos en "${x.title}": ${t.expr}`)
  }
}

// Ningun panel se puede superponer con otro.
for (let i = 0; i < p.length; i++) {
  for (let j = i + 1; j < p.length; j++) {
    const a = p[i].gridPos, b = p[j].gridPos
    if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) problems.push(`superpuestos: "${p[i].title}" y "${p[j].title}"`)
  }
}

const v = d.templating.list[0]
if (v?.name !== 'instance' || v.allValue !== '.*') problems.push('la variable de nodo no esta bien definida')
if (!p.some((x) => x.targets.some((t) => t.expr.includes('$instance')))) problems.push('ningun panel usa la variable $instance')

console.log(`uid ${d.uid} | ${p.length} paneles | ${p.reduce((n, x) => n + x.targets.length, 0)} consultas`)
for (const x of p) console.log(`  #${x.id} ${x.type.padEnd(10)} y=${String(x.gridPos.y).padStart(2)} h=${x.gridPos.h}  ${x.title}`)

if (problems.length) {
  console.error('\nPROBLEMAS:')
  for (const q of problems) console.error('  - ' + q)
  process.exit(1)
}
console.log('\nOK: el dashboard es valido')
