# Simulador de carga

Genera carga sobre un vuelo del `checkpoint-2`: emite pedidos a un ritmo fijo y
cuenta qué contestó el servidor, separando los 503 por su `reason`
(`no_quorum`, `stale_epoch`, `overloaded`). Sirve para ver el límite de mailbox
y qué pasa mientras un nodo se recupera.

Sin dependencias: solo Node (18+, por `fetch`). No hay `npm install`.

## Correrlo

El vuelo tiene que existir: este comando no lo crea.

```bash
# 1. Levantar el checkpoint 2 (desde checkpoint-2/)
docker compose up -d

# 2. Publicar el vuelo
curl -X POST http://localhost:4000/flights -H 'content-type: application/json' -d '{
  "id": "AR1",
  "airline": "Aerolineas",
  "aircraft_type": "Boeing 737",
  "origin": "EZE",
  "destination": "MAD",
  "departs_at": "2026-12-20T22:00:00Z",
  "offer_ends_at": "2099-01-01T00:00:00Z",
  "capacity": { "window": 100, "aisle": 100, "middle": 100 }
}'

# 3. Generar la carga (desde simulador/)
node run.mjs --flight AR1 --rate 50 --limit 500
```

Mientras corre imprime el avance y al final el resumen:

```
enviados 500/500  completados 500  [201:487 503:13]  503 por (no_quorum:13)
Listo en 10.04 s
```

`Ctrl+C` corta la emisión y espera a los pedidos que ya salieron.

## Opciones

| Opción | Por defecto | Qué hace |
|---|---|---|
| `--flight <id>` | — | Vuelo contra el que se genera la carga (obligatorio) |
| `--url <base>` | `http://localhost:4000` | Base de la API |
| `--kind reserve\|seats` | `reserve` | `reserve` solo reserva; `seats` reserva y después elige asientos |
| `--rate <n>` | `10` | Pedidos por segundo (1 a 2000) |
| `--limit <n>` | `100` | Cuántos pedidos en total |
| `--seats <lista>` | `any` | Asientos para `--kind seats`, separados por coma |
| `--report-ms <n>` | `1000` | Cada cuánto imprime el avance |

Con `--kind seats` cada token son dos pedidos: la reserva y, cuando contesta,
los asientos. El `--rate` cuenta tokens, no pedidos.

## Cómo está armado

| Archivo | Qué es |
|---|---|
| `loadgen.mjs` | El generador. No sabe de HTTP ni usa timers reales: recibe el `sender`, el `setInterval` y el `clearInterval`, así se prueba con falsos |
| `http.mjs` | El `sender` que habla con la API. Recibe el `fetch` para probarse sin servidor |
| `run.mjs` | La línea de comandos: junta los dos e imprime el avance |

El ritmo es por deadline acumulado: el token *n* vence a los
`(n-1) * 1000 / rate` ms y cada tick emite todos los vencidos. Así la tasa
promedio es la configurada aunque el timer se demore (en Windows un
`setInterval(1)` tarda ~15 ms): un tick atrasado emite el atraso en una ráfaga.

## Tests

```bash
node --test test/
```

No necesitan servidor ni red: el `sender` y los timers se inyectan.
