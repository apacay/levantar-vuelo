defmodule LevantarVueloTest do
  use ExUnit.Case
  doctest LevantarVuelo

  test "greets the world" do
    assert LevantarVuelo.hello() == :world
  end

  # El enunciado pide que la aerolínea informe el tipo de avión del vuelo
  test "un vuelo guarda el tipo de avión" do
    flight =
      LevantarVuelo.Flight.new(%{
        id: "fl_avion",
        airline: "AR",
        aircraft_type: "Embraer 190",
        origin: "EZE",
        destination: "MAD",
        departs_at: ~U[2026-12-20 22:00:00Z],
        offer_ends_at: ~U[2099-01-01 00:00:00Z],
        capacity: %{window: 1, aisle: 1, middle: 0}
      })

    assert flight.aircraft_type == "Embraer 190"
  end
end
