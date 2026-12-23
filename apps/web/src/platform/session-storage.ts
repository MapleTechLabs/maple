import { Effect } from "effect"
import { KeyValueStore } from "effect/persistence"

/** Provides a `KeyValueStore` over this tab's sessionStorage; an unreadable store fails, never throws. */
export const withSessionStorage = Effect.provide(KeyValueStore.layerStorage(() => globalThis.sessionStorage))
