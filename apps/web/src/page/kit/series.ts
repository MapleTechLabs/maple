import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { SeriesData } from "../../native/model/kit/series"

export * from "../../native/model/kit/series"

export const SeriesSlot = KeyedSchema(SeriesData, LoadFailure)

export type SeriesSlot = typeof SeriesSlot.Type
