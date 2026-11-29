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

  @doc "Revisa ahora. Devuelve cuántas copias mandó. Lo usan los tests y la consola."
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
          target = Replicas.nodes_for(flight_id, nodes)
          # Sin quórum no se puede completar nada: se reintenta en el próximo tick
          case ReplicaStore.replicate(target, flight_id, stamp, flight) do
            {:ok, saved} -> Enum.count(target, &(&1 in saved)) - 1
            _error -> 0
          end
        end)
        |> Enum.sum()

      if sent > 0, do: Logger.info("ReplicaKeeper: #{sent} copias completadas")
      sent
    end
  end
end
