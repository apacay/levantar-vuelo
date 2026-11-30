# Valida el stack de monitoreo ANTES de levantarlo. Exit 1 si hay algo mal.
$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '..' | Resolve-Path
Set-Location $root

$files = @('-f', 'docker-compose.yml', '-f', 'monitoring/docker-compose.yml')
$problems = @()

Write-Output '--- 1. compose combinado: servicios ---'
$cfg = (& docker compose @files config --format json) | ConvertFrom-Json
foreach ($s in $cfg.services.PSObject.Properties.Name) { "  servicio: $s" }
foreach ($want in 'app', 'nginx', 'control', 'prometheus', 'grafana', 'alertmanager') {
  if ($want -notin $cfg.services.PSObject.Properties.Name) { $problems += "falta el servicio $want" }
}

Write-Output '--- 2. volumenes: que existan las carpetas del host ---'
foreach ($name in 'prometheus', 'grafana', 'alertmanager') {
  foreach ($v in $cfg.services.$name.volumes) {
    $ok = Test-Path $v.source
    $tag = if ($ok) { 'OK    ' } else { 'FALTA ' }
    "  {0,-12} {1} {2}" -f $name, $tag, $v.source.Replace("$root\", '')
    if (-not $ok) { $problems += "no existe $($v.source)" }
  }
}

Write-Output '--- 3. puertos: solo en 127.0.0.1, nunca 0.0.0.0 ---'
foreach ($name in 'prometheus', 'grafana', 'alertmanager') {
  foreach ($p in $cfg.services.$name.ports) {
    "  {0,-12} host_ip={1}  {2} -> {3}" -f $name, $p.host_ip, $p.published, $p.target
    if ($p.host_ip -ne '127.0.0.1') { $problems += "$name publica el puerto $($p.published) en $($p.host_ip)" }
  }
}

Write-Output '--- 4. que los puertos del host esten libres ---'
# Si el monitoreo ya esta levantado, los puertos los ocupa este mismo stack
# (wslrelay / com.docker.backend). Eso no es un problema: se avisa y se sigue.
$mine = @(docker ps --filter 'label=com.docker.compose.project=checkpoint-2' --format '{{.Names}}')
foreach ($port in 9090, 3000, 9093) {
  $busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $busy) { "  {0}  libre" -f $port; continue }
  $proc = (Get-Process -Id $busy.OwningProcess -ErrorAction SilentlyContinue).ProcessName
  if ($mine -match 'prometheus|grafana|alertmanager' -and $proc -match 'docker|wslrelay|vpnkit') {
    "  {0}  en uso por el propio stack de monitoreo ({1}): OK" -f $port, $proc
  } else {
    "  {0}  OCUPADO por otro proceso: {1} (PID {2})" -f $port, $proc, $busy.OwningProcess
    $problems += "el puerto $port esta ocupado por $proc (PID $($busy.OwningProcess))"
  }
}

Write-Output '--- 4b. command de Prometheus: debe incluir config.file y tsdb.path ---'
# En compose, "command" REEMPLAZA el de la imagen. Si falta --config.file,
# Prometheus arranca sin configuracion y muere. promtool no puede detectarlo
# porque valida el archivo, no como se invoca el binario.
$cmd = @($cfg.services.prometheus.command)
foreach ($flag in '--config.file=/etc/prometheus/prometheus.yml', '--storage.tsdb.path=/prometheus') {
  $has = $cmd -contains $flag
  $tag = if ($has) { 'OK    ' } else { 'FALTA ' }
  "  {0} {1}" -f $tag, $flag
  if (-not $has) { $problems += "el command de prometheus no incluye $flag" }
}

Write-Output '--- 5. configs con las herramientas oficiales ---'
# promtool y amtool escriben su veredicto en stderr. Con 'Stop' el script
# abortaria en el primer linea, antes de poder leerlo.
$ErrorActionPreference = 'Continue'
# promtool resuelve rule_files por su ruta ABSOLUTA dentro de su contenedor.
# Para que la validacion sea la misma que en produccion, la carpeta se monta
# en /etc/prometheus (la ruta real), no en /mnt: si no, no encuentra las reglas.
$mount = "$root\monitoring\prometheus:/etc/prometheus"
$prom = (& docker run --rm -v $mount --entrypoint promtool prom/prometheus:v3.5.0 check config /etc/prometheus/prometheus.yml) 2>&1
$rules = (& docker run --rm -v $mount --entrypoint promtool prom/prometheus:v3.5.0 check rules /etc/prometheus/rules.yml) 2>&1
$am = (& docker run --rm -v "$root\monitoring\alertmanager:/amt" --entrypoint amtool prom/alertmanager:v0.35.1 check-config /amt/alertmanager.yml) 2>&1
foreach ($line in @($prom) + @($rules) + @($am)) { "  $line" }
if ("$prom" -notmatch 'SUCCESS') { $problems += 'prometheus.yml no valida' }
# "promtool check config" tambien resuelve rule_files y dice cuantas reglas
# encontro. Si dice 0, el patron no resolvio ningun archivo: Prometheus
# arrancaria sin alertas y sin error. Exigir las 6.
if ("$prom" -notmatch 'SUCCESS: 6 rules found') { $problems += "prometheus.yml no resuelve las reglas desde rule_files (promtool no conto 6): $prom" }
if ("$rules" -notmatch 'SUCCESS') { $problems += 'rules.yml no valida' }
if ("$am" -notmatch 'SUCCESS') { $problems += 'alertmanager.yml no valida' }

Write-Output '--- 6. dashboard de Grafana ---'
$dash = (& node monitoring/grafana/check.mjs) 2>&1
$dashExit = $LASTEXITCODE
foreach ($line in $dash) { "  $line" }
if ($dashExit -ne 0) { $problems += 'el dashboard no valida' }

Write-Output '--- 7. las 19 consultas del dashboard, contra Prometheus de verdad ---'
# La estructura del JSON puede estar bien y el PromQL ser invalido (paso con
# dos selectores seguidos). Solo Prometheus puede decirlo. Si no esta
# levantado, se avisa: no es un error de configuracion.
$promUp = Get-NetTCPConnection -LocalPort 9090 -State Listen -ErrorAction SilentlyContinue
if ($promUp) {
  $q = (& node monitoring/grafana/check-queries.mjs) 2>&1
  $qExit = $LASTEXITCODE
  foreach ($line in $q) { "  $line" }
  if ($qExit -ne 0) { $problems += 'hay consultas del dashboard que Prometheus rechaza' }
} else {
  '  Prometheus no esta levantado: se salta (levantar el monitoreo y volver a correr)'
}

if ($problems.Count) {
  Write-Output ''
  Write-Output 'PROBLEMAS:'
  foreach ($p in $problems) { Write-Output "  - $p" }
  exit 1
}
Write-Output ''
Write-Output 'TODO OK: se puede levantar el monitoreo'
