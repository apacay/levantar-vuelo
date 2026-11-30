defmodule LevantarVuelo.ReplicaStore do
  @moduledoc """
  Guarda copias de vuelos, de este nodo y de otros. Hay uno por nodo y es
  pasivo: solo guarda y devuelve. Lo usa el FlightServer para que el estado de
  un vuelo sobreviva a la caída de su nodo (ver docs/plan.md, sección 3).

  Cada copia lleva un sello `{época, versión}`. La época sube cada vez que un
  FlightServer nuevo toma el control del vuelo; la versión, en cada cambio.
  Los sellos se comparan como tuplas: primero la época y después la versión.

  Fencing: si llega una copia con una época MENOR a la que ya se tiene, se
  rechaza con `:stale_epoch`. Eso deja afuera a un primario viejo que todavía
  cree que manda.
  """
  use GenServer

  alias LevantarVuelo.{Metrics, Replicas}

  # ---------------------------------------------------------------------------
  # API pública — la llama el FlightServer, desde el nodo donde esté
  # ---------------------------------------------------------------------------

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, %{}, name: __MODULE__)
  end

  @doc """
  Manda la copia al ReplicaStore de cada nodo y espera las respuestas.
  Devuelve `{:ok, nodos_que_la_guardaron}` si son al menos `write_quorum`,
  `{:error, :stale_epoch}` si alguno ya vio una época más nueva, o
  `{:error, :no_quorum}` si contestaron menos.
  """
  def replicate(nodes, flight_id, stamp, flight) do
    # multi_call manda el pedido a todos los nodos a la vez y espera hasta el
    # timeout. Los nodos caídos o sin ReplicaStore (todavía arrancando) no contestan.
    {replies, _sin_respuesta} =
      GenServer.multi_call(nodes, __MODULE__, {:put, flight_id, stamp, flight}, Replicas.timeout())

    cond do
      Enum.any?(replies, &match?({_node, {:error, :stale_epoch}}, &1)) ->
        Metrics.inc(:replication_writes, result: "stale_epoch")
        {:error, :stale_epoch}

      length(replies) >= Replicas.write_quorum() ->
        Metrics.inc(:replication_writes, result: "ok")
        {:ok, Enum.map(replies, &elem(&1, 0))}

      true ->
        Metrics.inc(:replication_writes, result: "no_quorum")
        {:error, :no_quorum}
    end
  end

  @doc """
  Pide la copia del vuelo a cada nodo. Si contestan al menos `read_quorum`,
  devuelve `{:ok, {sello, flight}}` con la más nueva, o `{:ok, nil}` si
  ninguno la tiene. Si contestan menos, `{:error, :no_quorum}`.
  """
  def fetch_latest(nodes, flight_id) do
    {replies, _sin_respuesta} =
      GenServer.multi_call(nodes, __MODULE__, {:get, flight_id}, Replicas.timeout())

    if length(replies) >= Replicas.read_quorum() do
      latest =
        for({_node, {:ok, copy}} <- replies, do: copy)
        |> Enum.max_by(fn {stamp, _flight} -> stamp end, &>=/2, fn -> nil end)

      {:ok, latest}
    else
      {:error, :no_quorum}
    end
  end

  @doc """
  Los sellos que tiene cada nodo para este vuelo, como `%{nodo => sello}`. Un
  nodo que no contestó, o que no tiene la copia, no aparece.

  Solo el sello: no copia el vuelo. La usa el `ReplicaKeeper` para saber a
  quién le falta antes de mandar nada.
  """
  def stamps(nodes, flight_id) do
    {replies, _sin_respuesta} =
      GenServer.multi_call(nodes, __MODULE__, {:stamp, flight_id}, Replicas.timeout())

    for {node, {:ok, stamp}} <- replies, into: %{}, do: {node, stamp}
  end

  @doc """
  Todas las copias que guarda este nodo, como `%{flight_id => {sello, flight}}`.
  Es una foto: la usa el `ReplicaKeeper`, que necesita los vuelos enteros para
  reenviarlos. Para preguntar por una sola clave están `has?/1` y `count/0`,
  que no copian nada.
  """
  def copies do
    GenServer.call(__MODULE__, :copies)
  end

  @doc """
  Si este nodo guarda una copia de este vuelo. Se resuelve adentro del
  GenServer: no copia el mapa (ver `copies/0`). Está en el camino de cada 404.

  Si el ReplicaStore no contesta devuelve `false`: no se puede afirmar que el
  vuelo exista, así que vale lo mismo que no tener la copia.
  """
  def has?(flight_id) do
    case LevantarVuelo.SafeCall.call(__MODULE__, {:has?, flight_id}) do
      {:error, _reason} -> false
      result -> result
    end
  end

  @doc "Cuántas copias guarda este nodo. No copia el mapa (ver `copies/0`)."
  def count do
    GenServer.call(__MODULE__, :count)
  end

  # ---------------------------------------------------------------------------
  # Callbacks
  # ---------------------------------------------------------------------------

  @impl true
  def init(copies) do
    # El estado es un mapa: %{flight_id => {{época, versión}, %Flight{}}}
    {:ok, copies}
  end

  @impl true
  def handle_call({:put, flight_id, {epoch, _version} = stamp, flight}, _from, copies) do
    case copies do
      # Ya vio un primario más nuevo para este vuelo: rechaza (fencing)
      %{^flight_id => {{seen_epoch, _}, _}} when epoch < seen_epoch ->
        {:reply, {:error, :stale_epoch}, copies}

      # Ya tiene esta copia, o una más nueva del mismo primario: no cambia nada
      %{^flight_id => {seen_stamp, _}} when stamp <= seen_stamp ->
        {:reply, :ok, copies}

      _ ->
        {:reply, :ok, Map.put(copies, flight_id, {stamp, flight})}
    end
  end

  def handle_call({:get, flight_id}, _from, copies) do
    {:reply, Map.fetch(copies, flight_id), copies}
  end

  # Solo el sello, sin el vuelo: lo que necesita el ReplicaKeeper para comparar.
  def handle_call({:stamp, flight_id}, _from, copies) do
    case copies do
      %{^flight_id => {stamp, _flight}} -> {:reply, {:ok, stamp}, copies}
      _ -> {:reply, :error, copies}
    end
  end

  def handle_call(:copies, _from, copies) do
    {:reply, copies, copies}
  end

  def handle_call({:has?, flight_id}, _from, copies) do
    {:reply, Map.has_key?(copies, flight_id), copies}
  end

  def handle_call(:count, _from, copies) do
    {:reply, map_size(copies), copies}
  end
end
