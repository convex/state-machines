import { v } from "convex/values";
import { machinesFor } from "../lib/machine";
import fixtureSchema from "./schema.fixture";

// Machines on the fixture tables (schema.fixture.ts), bound to the fixture
// schema. Two dots in the name, so none of this deploys.
const fixtures = machinesFor(fixtureSchema);

// Two independent machines on one row: `lamps.power` and `lamps.color`.
export const lampPower = fixtures
  .defineMachine({
    id: "lampPower",
    table: "lamps",
    field: "power",
    initial: "off",
    events: { TURN_ON: {}, TURN_OFF: {} },
    effects: { switchOn: { returns: "on", description: "Notes when it came on." } },
    states: {
      off: { on: { TURN_ON: { to: "on", effect: "switchOn" } } },
      on: { on: { TURN_OFF: { to: "off" } } },
    },
  })
  .implement({ effects: { switchOn: async () => ({ since: Date.now() }) } });

export const lampColor = fixtures
  .defineMachine({
    id: "lampColor",
    table: "lamps",
    field: "color",
    initial: "white",
    events: { PAINT: { hue: v.number() }, RESET: {} },
    effects: { paint: { returns: "colored", description: "Sets the hue." } },
    states: {
      white: { on: { PAINT: { to: "colored", effect: "paint" } } },
      colored: {
        on: { PAINT: { to: "colored", effect: "paint" }, RESET: { to: "white" } },
      },
    },
  })
  .implement({ effects: { paint: async (_ctx, { event }) => ({ hue: event.hue }) } });

// The row is the union: `title` and `rev` are shared, the rest is per state.
export const ticket = fixtures
  .defineMachine({
    id: "ticket",
    table: "tickets",
    rev: "rev",
    initial: "open",
    events: { CLOSE: { resolution: v.string() }, REOPEN: { by: v.string() } },
    effects: {
      close: { returns: "closed", description: "Records the resolution." },
      reopen: { returns: "open", description: "Records who reopened it." },
    },
    states: {
      open: { on: { CLOSE: { to: "closed", effect: "close" } } },
      closed: { on: { REOPEN: { to: "open", effect: "reopen" } } },
    },
  })
  .implement({
    effects: {
      close: async (_ctx, { event }) => ({ resolution: event.resolution }),
      reopen: async (_ctx, { event }) => ({ openedBy: event.by }),
    },
  });

export const guardFixtureWrites = fixtures.guardWrites([lampPower, lampColor, ticket]);
