import { Schema } from "effect"
import { warehouseQueries } from "../warehouse-queries"
import { WireValue } from "../wire"

// The warehouse error classes live in the pure `./warehouse-errors` module (no
// HttpApi dependency) so non-HTTP consumers can import them. Re-export them here
// so `@maple/domain/http` and `@maple/domain/http/warehouse` both surface every
// class from a single definition site (keeps `instanceof` identity-safe across
// import paths) while keeping this module free of `effect/http-api`.
export * from "./warehouse-errors"

const WarehouseQueryNameSchema = Schema.Literals(warehouseQueries)

const UnknownRecord = Schema.Record(Schema.String, Schema.Unknown)

export class WarehouseQueryRequest extends Schema.Class<WarehouseQueryRequest>("WarehouseQueryRequest")({
	pipeName: WarehouseQueryNameSchema,
	params: Schema.optionalKey(UnknownRecord),
}) {}

export class WarehouseQueryResponse extends Schema.Class<WarehouseQueryResponse>("WarehouseQueryResponse")({
	data: Schema.Array(WireValue),
}) {}
