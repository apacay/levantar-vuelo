defmodule LevantarVuelo.ReplicaKeeper do
  @moduledoc """
  Re-replicación (anti-entropía): completa las copias que faltan.

  Las copias de un vuelo solo se escriben cuando el vuelo cambia. Eso deja
  dos huecos:

    * Un nodo que vuelve de una caída (o uno nuevo) arranca con el
      `ReplicaStore` vacío. Recibe las copias recién con la próxima escritura
      de cada vuelo.
    * Un nodo que entra puede pasar a ser uno de los `factor` nodos de un
      vuelo (rendezvous hashing) sin tener su copia.

  Mientras tanto ese vuelo tiene una copia menos de la que debería. Si en ese
  lapso se cae otro nodo, una recuperación puede leer justo de nodos sin la
  última copia y perder lo último confirmado.

  Este proceso, uno por nodo, revisa cada `@interval` las copias que guarda
  **este** nodo y, para cada una, mira si a alguno de los nodos que deberían
  tenerla le falta. Si falta, le manda la copia con el mismo sello
  `{época, versión}`.

  Es seguro por construcción:

    * Solo reenvía copias que este nodo ya tiene, sin cambiar el sello. No es
      un cambio del vuelo: el `ReplicaStore` de destino la acepta porque no es
      más vieja que la que tiene (o no tiene ninguna).
    * No puede pisar nada: si el destino ya vio una época más nueva, rechaza
      con `:stale_epoch` y este proceso descarta esa copia (hay un primario
      más nuevo; el dato de este nodo quedó viejo).
    * Un vuelo cerrado también se re-replica: su copia final tiene que estar
      completa igual que la de uno abierto.

  No reemplaza al `FlightServer`: este proceso nunca escribe un estado nuevo,
  solo copia el que ya está confirmado.
  """
  use GenServer

  require Logger

  alias LevantarVuelo.{ReplicaStore, Replicas}

  @interval 5_000

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, nil, name: __MODULE__)
  end

  @doc """
  Revisa ahora. Devuelve cuántas copias faltaban y se completaron: 0 si no
  faltaba ninguna. Lo usan los tests y la consola.
  """
  def check, do: GenServer.call(__MODULE__, :check, :timer.seconds(30))

  @impl true
  def init(nil) do
    schedule(@interval)
    {:ok, nil}
  end

  @impl true
  def handle_call(:check, _from, nil) do
    {:reply, do_check(), nil}
  end

  @impl true
  def handle_info(:tick, nil) do
    do_check()
    schedule(@interval)
    {:noreply, nil}
  end

  defp schedule(ms), do: Process.send_after(self(), :tick, ms)

  defp do_check do
    nodes = [node() | Node.list()]

    # Con un solo nodo no hay nada que completar (y evita el log de cada tick)
    if nodes == [node()] do
      0
    else
      sent =
        ReplicaStore.copies()
        |> Enum.map(fn {flight_id, {stamp, flight}} ->
          complete(flight_id, stamp, flight, nodes)
        end)
        |> Enum.sum()

      if sent > 0, do: Logger.info("ReplicaKeeper: #{sent} copias completadas")
      sent
    end
  end

  # Completa una copia. Primero pregunta los sellos (sin traer los vuelos) y
  # recién escribe si a alguien le falta: con todo completo no escribe nada,
  # ni infla `levantar_replication_writes_total`.
  #
  # Devuelve cuántas de las copias que faltaban quedaron guardadas.
  defp complete(flight_id, stamp, flight, nodes) do
    target = Replicas.nodes_for(flight_id, nodes)

    case missing(target, flight_id, stamp) do
      [] ->
        0

      missing ->
        # La escritura va a todos los destinos, no solo a los que les falta:
        # así sigue pasando por el fencing de cada uno (una época más nueva en
        # cualquiera rechaza con :stale_epoch y esta copia se descarta).
        # Sin quórum no se completa nada: se reintenta en el próximo tick.
        case ReplicaStore.replicate(target, flight_id, stamp, flight) do
          {:ok, saved} -> Enum.count(missing, &(&1 in saved))
          _error -> 0
        end
    end
  end

  # Los destinos que no tienen esta copia (o tienen una más vieja). Un nodo que
  # no contestó cuenta como que le falta: si sigue sin contestar, la escritura
  # tampoco va a traer su ACK y no se cuenta como completada.
  defp missing(target, flight_id, stamp) do
    stamps = ReplicaStore.stamps(target, flight_id)

    Enum.reject(target, fn node ->
      case Map.fetch(stamps, node) do
        {:ok, seen} -> seen >= stamp
        :error -> false
      end
    end)
  end
end
