defmodule LevantarVuelo.MetricsTest do
  use ExUnit.Case, async: false

  alias LevantarVuelo.{FlightServer, Metrics}

  # Las tablas son por nodo (un solo dueño: el proceso Metrics), así que cada
  # test arranca con todos los contadores en cero.
  setup do
    Metrics.reset()
    :ok
  end

  # ---------------------------------------------------------------------------
  # Contadores
  # ---------------------------------------------------------------------------

  test "un contador empieza en 0 y suma de a 1" do
    labels = [method: "GET", route: "/flights/:id", status: 200]
    assert Metrics.get(:http_requests, labels) == 0

    Metrics.inc(:http_requests, labels)
    Metrics.inc(:http_requests, labels)
    assert Metrics.get(:http_requests, labels) == 2
  end

  test "un contador distingue por el valor de sus labels" do
    Metrics.inc(:http_requests, method: "GET", route: "/flights/:id", status: 200)
    Metrics.inc(:http_requests, method: "GET", route: "/flights/:id", status: 404)
    Metrics.inc(:http_requests, method: "POST", route: "/flights", status: 201)

    assert Metrics.get(:http_requests, method: "GET", route: "/flights/:id", status: 200) == 1
    assert Metrics.get(:http_requests, method: "GET", route: "/flights/:id", status: 404) == 1
    assert Metrics.get(:http_requests, method: "GET", route: "/flights/:id", status: 500) == 0
    assert Metrics.get(:http_requests, method: "POST", route: "/flights", status: 201) == 1
  end

  test "un contador no cambia aunque cambie el orden de los labels" do
    Metrics.inc(:http_requests, status: 200, method: "GET", route: "/flights/:id")
    assert Metrics.get(:http_requests, method: "GET", route: "/flights/:id", status: 200) == 1
  end

  test "inc acepta un valor distinto de 1" do
    Metrics.inc(:http_requests, [method: "GET", route: "/x", status: 200], 5)
    assert Metrics.get(:http_requests, method: "GET", route: "/x", status: 200) == 5
  end

  test "reset vuelve a cero todos los contadores" do
    Metrics.inc(:http_requests, method: "GET", route: "/x", status: 200)
    Metrics.reset()
    assert Metrics.get(:http_requests, method: "GET", route: "/x", status: 200) == 0
  end

  # ---------------------------------------------------------------------------
  # Resumen (suma y cantidad, para el promedio de latencia)
  # ---------------------------------------------------------------------------

  test "un resumen acumula suma y cantidad por separado" do
    Metrics.observe(:http_request_duration, 0.5, route: "/flights")
    Metrics.observe(:http_request_duration, 1.5, route: "/flights")
    Metrics.observe(:http_request_duration, 9.0, route: "/flights/:id")

    assert Metrics.sum(:http_request_duration, route: "/flights") == 2.0
    assert Metrics.count(:http_request_duration, route: "/flights") == 2
    assert Metrics.sum(:http_request_duration, route: "/flights/:id") == 9.0
    assert Metrics.count(:http_request_duration, route: "/flights/:id") == 1
  end

  # ---------------------------------------------------------------------------
  # Formato de exposición
  # ---------------------------------------------------------------------------

  test "render devuelve texto de Prometheus con TYPE, HELP y una muestra por serie" do
    Metrics.inc(:http_requests, method: "GET", route: "/flights/:id", status: 200)
    Metrics.inc(:http_requests, method: "POST", route: "/flights", status: 201)
    Metrics.observe(:http_request_duration, 0.25, route: "/flights")

    text = Metrics.render()

    assert text =~ "# TYPE levantar_http_requests_total counter"

    assert text =~
             "# HELP levantar_http_requests_total Pedidos HTTP por metodo, ruta normalizada y estado de respuesta"

    assert text =~
             ~S(levantar_http_requests_total{method="GET",route="/flights/:id",status="200"} 1)

    assert text =~ ~S(levantar_http_requests_total{method="POST",route="/flights",status="201"} 1)
    # El resumen se exporta como suma y cantidad
    assert text =~ ~S(levantar_http_request_duration_seconds_sum{route="/flights"} 0.25)
    assert text =~ ~S(levantar_http_request_duration_seconds_count{route="/flights"} 1)
  end

  test "render ordena las series para que el texto sea estable entre scrapear y scrapear" do
    Metrics.inc(:http_requests, method: "POST", route: "/flights", status: 201)
    Metrics.inc(:http_requests, method: "GET", route: "/flights/:id", status: 200)

    [a, b] =
      Metrics.render()
      |> String.split("\n", trim: true)
      |> Enum.filter(&String.starts_with?(&1, "levantar_http_requests_total{"))

    assert a < b
  end

  test "render escapa los valores de labels" do
    Metrics.inc(:http_requests, method: "GET", route: ~S(/a"b), status: 200)
    assert Metrics.render() =~ ~S(route="/a\"b")
  end

  test "un valor desconocido para una serie no aparece en render (no se exporta 0 por error)" do
    Metrics.inc(:http_requests, method: "GET", route: "/x", status: 200)
    refute Metrics.render() =~ ~S(status="500")
  end

  # ---------------------------------------------------------------------------
  # Gauges calculados en el momento del scrape
  # ---------------------------------------------------------------------------

  test "los gauges del nodo se calculan en cada render" do
    Metrics.inc(:http_requests, method: "GET", route: "/x", status: 200)

    text = Metrics.render()

    assert text =~ "levantar_nodes_connected 0"
    assert text =~ ~r/^levantar_flights_active \d+$/m
    assert text =~ ~r/^levantar_replicas_in_memory \d+$/m
  end

  test "levantar_flights_active cuenta los vuelos con proceso vivo en este nodo" do
    attrs = %{
      id: "fl_metrics",
      airline: "AR",
      aircraft_type: "A320",
      origin: "EZE",
      destination: "MAD",
      departs_at: ~U[2026-12-20 22:00:00Z],
      offer_ends_at: ~U[2099-01-01 00:00:00Z],
      capacity: %{window: 1, aisle: 1, middle: 1}
    }

    {:ok, _pid} = FlightServer.start_link(attrs)

    assert Metrics.render() =~ ~r/^levantar_flights_active 1$/m
    assert Metrics.render() =~ ~S(levantar_flight_mailbox_len{flight_id="fl_metrics"} 0)
  end

  # ---------------------------------------------------------------------------
  # Poda y resistencia
  # ---------------------------------------------------------------------------

  test "forget_flight borra las series de ese vuelo y no toca las demás" do
    Metrics.inc(:flight_operations, flight_id: "fl_uno", op: "get", result: "ok")
    Metrics.inc(:flight_operations, flight_id: "fl_dos", op: "get", result: "ok")
    Metrics.observe(:una_latencia, 0.5, flight_id: "fl_uno")
    Metrics.inc(:http_requests, method: "GET", route: "/flights/:id", status: 200)

    assert Metrics.forget_flight("fl_uno") == :ok

    assert Metrics.get(:flight_operations, flight_id: "fl_uno", op: "get", result: "ok") == 0
    assert Metrics.count(:una_latencia, flight_id: "fl_uno") == 0
    # El otro vuelo y las series sin flight_id quedan intactas
    assert Metrics.get(:flight_operations, flight_id: "fl_dos", op: "get", result: "ok") == 1
    assert Metrics.get(:http_requests, method: "GET", route: "/flights/:id", status: 200) == 1
    refute Metrics.render() =~ ~S(flight_id="fl_uno")
  end

  # Una métrica no puede voltear al proceso que cuenta: si eso pasara, un
  # FlightServer se caería sin contestarle al cliente después de haber
  # replicado el cambio (ver el moduledoc de Metrics).
  test "sin las tablas, contar y exponer no fallan" do
    # Matar al dueño de las tablas las borra con él. terminate_child no lo
    # reinicia, así que el lapso sin tablas es determinístico.
    :ok = Supervisor.terminate_child(LevantarVuelo.Supervisor, Metrics)
    on_exit(fn -> Supervisor.restart_child(LevantarVuelo.Supervisor, Metrics) end)

    assert Metrics.inc(:http_requests, route: "/x") == :ok
    assert Metrics.observe(:http_request_duration, 0.1, route: "/x") == :ok
    assert Metrics.get(:http_requests, route: "/x") == 0
    assert Metrics.sum(:http_request_duration, route: "/x") == 0
    assert Metrics.count(:http_request_duration, route: "/x") == 0
    assert Metrics.forget_flight("fl_uno") == :ok
    assert Metrics.reset() == :ok
    # /metrics sigue contestando: sin contadores, pero con los gauges del nodo
    assert Metrics.render() =~ "levantar_nodes_connected"
  end
end
