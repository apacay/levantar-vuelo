defmodule LevantarVuelo.Metrics do
  @moduledoc """
  Métricas del nodo para Prometheus (texto de exposición, formato 0.0.4).

  Sin dependencias de métricas: implementación mínima hecha a mano.

    * Contadores: viven en una tabla ETS pública; cada proceso los incrementa
      con `:ets.update_counter` sin pasar por este GenServer (el router y cada
      FlightServer no tienen cuello de botella en un solo proceso).
    * Resumen: suma y cantidad de latencias por ruta.
    * Gauges: se calculan en cada scrape.

  Todo es por nodo: el total del cluster se obtiene en PromQL con `sum(...)`.
  Este proceso es el dueño de las tablas (si muere, se crean de nuevo vacías).
  """
  use GenServer

  alias LevantarVuelo.ReplicaStore

  @counters :metrics_counters
  @sums :metrics_sums

  # Las observaciones se guardan en microsegundos enteros y se exponen en
  # segundos (un millón de unidades por segundo).
  @sum_unit 1_000_000

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, nil, name: __MODULE__)
  end

  @impl true
  def init(nil) do
    for table <- [@counters, @sums] do
      :ets.new(table, [:set, :public, :named_table, read_concurrency: true, write_concurrency: true])
    end

    {:ok, nil}
  end

  @doc "Suma `n` (por defecto 1) al contador `name` para esa serie de labels."
  @spec inc(atom, keyword, non_neg_integer) :: :ok
  def inc(name, labels \\ [], n \\ 1) when is_integer(n) and n >= 0 do
    :ets.update_counter(@counters, key(name, labels), {2, n}, {key(name, labels), 0})
    :ok
  end

  @doc "Valor actual de un contador."
  @spec get(atom, keyword) :: non_neg_integer
  def get(name, labels \\ []) do
    case :ets.lookup(@counters, key(name, labels)) do
      [{_, value}] -> value
      [] -> 0
    end
  end

  @doc "Agrega `value` al resumen `name` (suma y cantidad) para esa serie."
  @spec observe(atom, number, keyword) :: :ok
  def observe(name, value, labels \\ []) when is_number(value) do
    # :ets.update_counter solo suma enteros, así que las observaciones se
    # guardan en enteros (ver @sum_unit) y se convierten al exponer.
    k = key(name, labels)
    :ets.update_counter(@sums, k, [{2, to_sum_unit(value)}, {3, 1}], {k, 0, 0})
    :ok
  end

  @doc "Suma de las observaciones de esa serie, en las unidades originales."
  @spec sum(atom, keyword) :: number
  def sum(name, labels \\ []) do
    case :ets.lookup(@sums, key(name, labels)) do
      [{_, sum, _count}] -> from_sum_unit(sum)
      [] -> 0
    end
  end

  @doc "Cantidad de observaciones de esa serie."
  @spec count(atom, keyword) :: non_neg_integer
  def count(name, labels \\ []) do
    case :ets.lookup(@sums, key(name, labels)) do
      [{_, _sum, count}] -> count
      [] -> 0
    end
  end

  @doc "Vuelve a 0 todos los contadores y resúmenes. Para tests."
  @spec reset() :: :ok
  def reset do
    Enum.each([@counters, @sums], &:ets.delete_all_objects/1)
    :ok
  end

  @doc "El texto de exposición de Prometheus con todas las métricas de este nodo."
  @spec render() :: String.t()
  def render do
    [
      render_counters(),
      render_summary(),
      render_node_gauges()
    ]
    # Cada sección termina sin salto de línea: se une con uno solo entre ellas
    |> Enum.map(&String.trim_trailing(&1, "\n"))
    |> Enum.reject(&(&1 == ""))
    |> Enum.join("\n")
    |> Kernel.<>("\n")
  end

  # Contadores: nombre interno => {nombre Prometheus, help}
  @counters_spec %{
    http_requests:
      {"levantar_http_requests_total", "Pedidos HTTP por metodo, ruta normalizada y estado de respuesta"},
    flights_closed: {"levantar_flights_closed_total", "Vuelos cerrados en este nodo, por motivo"},
    flight_operations:
      {"levantar_flight_operations_total",
       "Operaciones sobre vuelos atendidas en este nodo, por vuelo, operacion y resultado"},
    replication_writes:
      {"levantar_replication_writes_total",
       "Escrituras a las replicas iniciadas desde este nodo, por resultado"}
  }

  @summary_spec {
    "levantar_http_request_duration_seconds",
    "Latencia de los pedidos HTTP en segundos, por ruta normalizada"
  }

  # Cada contador: HELP y TYPE una sola vez, después sus series ordenadas.
  # Solo las series que existieron alguna vez: una que nunca ocurrió no se
  # exporta (Prometheus la trata como ausente, que es lo correcto).
  defp render_counters do
    @counters_spec
    |> Enum.map(fn {name, {prom_name, help}} ->
      samples =
        name
        |> series(@counters)
        |> Enum.map(fn labels -> sample(prom_name, labels, get(name, labels)) end)

      case samples do
        [] -> ""
        _ -> ["# HELP #{prom_name} #{help}", "# TYPE #{prom_name} counter" | samples] |> Enum.join("\n")
      end
    end)
    |> Enum.reject(&(&1 == ""))
    |> Enum.join("\n")
  end

  defp render_summary do
    {prom_name, help} = @summary_spec

    samples =
      :http_request_duration
      |> series(@sums)
      |> Enum.flat_map(fn labels ->
        [
          sample("#{prom_name}_sum", labels, format_number(sum(:http_request_duration, labels))),
          sample("#{prom_name}_count", labels, count(:http_request_duration, labels))
        ]
      end)

    case samples do
      [] ->
        ""

      _ ->
        ["# HELP #{prom_name} #{help}", "# TYPE #{prom_name} summary" | samples]
        |> Enum.join("\n")
    end
  end

  # Gauges del nodo: se calculan ahora, no se acumulan.
  defp render_node_gauges do
    flights = local_flights()

    [
      "# HELP levantar_flights_active Vuelos con proceso vivo en este nodo",
      "# TYPE levantar_flights_active gauge",
      "levantar_flights_active #{length(flights)}",
      "# HELP levantar_flight_mailbox_len Pedidos en cola en el mailbox de cada FlightServer de este nodo",
      "# TYPE levantar_flight_mailbox_len gauge",
      Enum.map_join(flights, "\n", fn {id, len} ->
        sample("levantar_flight_mailbox_len", [flight_id: id], len)
      end),
      "# HELP levantar_replicas_in_memory Copias guardadas en el ReplicaStore de este nodo",
      "# TYPE levantar_replicas_in_memory gauge",
      "levantar_replicas_in_memory #{map_size(ReplicaStore.copies())}",
      "# HELP levantar_nodes_connected Otros nodos del cluster visibles desde este",
      "# TYPE levantar_nodes_connected gauge",
      "levantar_nodes_connected #{length(Node.list())}"
    ]
    |> Enum.reject(&(&1 == ""))
    |> Enum.join("\n")
  end

  # Los vuelos que viven en este nodo, como {id, longitud del mailbox}.
  # El registro es distribuido: puede tener entradas de procesos de otros
  # nodos, que se filtran (cada nodo exporta los suyos).
  defp local_flights do
    # Misma forma que Registry.select/2: cada entrada es {clave, pid, valor}
    Horde.Registry.select(LevantarVuelo.Registry, [{{:"$1", :"$2", :"$3"}, [], [{{:"$1", :"$2"}}]}])
    |> Enum.filter(fn {_id, pid} -> node(pid) == node() end)
    |> Enum.map(fn {id, pid} ->
      len =
        case Process.info(pid, :message_queue_len) do
          {_, len} -> len
          nil -> 0
        end

      {id, len}
    end)
    |> Enum.sort()
  end

  # Las series de una métrica que existen en la tabla, ordenadas por labels.
  # La clave de cada fila es {métrica, labels}: el segundo elemento de la tupla
  # es el valor (o {suma, cantidad} en la tabla de resúmenes).
  # Las series de una métrica que existen en la tabla, ordenadas por labels.
  # Cada fila empieza con la clave {métrica, labels}; lo que sigue es el valor
  # (o {suma, cantidad} en la tabla de resúmenes, que tiene un elemento más).
  defp series(name, table) do
    :ets.tab2list(table)
    |> Enum.map(&elem(&1, 0))
    |> Enum.filter(fn {n, _labels} -> n == name end)
    |> Enum.map(fn {_n, labels} -> labels end)
    |> Enum.sort()
  end

  # Una muestra: nombre{labels} valor. Sin labels, sin llaves.
  defp sample(prom_name, labels, value) do
    "#{prom_name}#{label_text(labels)} #{value}"
  end

  defp label_text([]), do: ""

  defp label_text(labels) do
    inside = Enum.map_join(labels, ",", fn {k, v} -> ~s(#{k}="#{escape(to_string(v))}") end)
    "{" <> inside <> "}"
  end

  # Prometheus: escapar \, " y newline en los valores de labels
  defp escape(value) do
    value
    |> String.replace("\\", "\\\\")
    |> String.replace("\"", "\\\"")
    |> String.replace("\n", "\\n")
  end

  defp format_number(value) when is_integer(value), do: to_string(value)
  defp format_number(value) when is_float(value), do: :erlang.float_to_binary(value, [:compact, decimals: 9])

  defp key(name, labels), do: {name, Enum.sort(labels)}

  # Convierte entre la unidad en que se guarda (enteros) y la original.
  defp to_sum_unit(value) when is_integer(value), do: value * @sum_unit
  defp to_sum_unit(value) when is_float(value), do: round(value * @sum_unit)

  defp from_sum_unit(value), do: value / @sum_unit
end
