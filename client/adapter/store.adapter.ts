import { Layer } from "effect"
import { KeyValueStore } from "effect/persistence"

/** What the browser keeps, or memory in one that keeps nothing: asking for its storage throws there. */
export const StoreFrom = (storage: () => Storage) =>
  KeyValueStore.layerStorage(storage).pipe(Layer.catchCause(() => KeyValueStore.layerMemory))
