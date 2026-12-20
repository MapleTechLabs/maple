import type { MapleInternalApi } from "@maple/domain/http"
import { Effect } from "effect"
import type { HttpApiClient } from "effect/http-api"
import { MapleInternalHttp } from "./warehouse-services"
import { runWarehouseQuery, type BackendError, type WarehouseApiError } from "./effect-utils"

type InternalClient = HttpApiClient.ForApi<typeof MapleInternalApi>

/** Runs one call against `MapleInternalHttp` with standard span and error normalization. */
export function runInternalHttp<A, E>(
	operation: string,
	call: (client: InternalClient) => Effect.Effect<A, E>,
): Effect.Effect<A, WarehouseApiError | BackendError, MapleInternalHttp> {
	return runWarehouseQuery(operation, () => Effect.flatMap(MapleInternalHttp, call))
}

/** Builds a `{ data }` warehouse adapter for a direct `client.queryEngine.<op>` request class. */
export function queryEngineEndpoint<Input, Payload, A, E>(
	operation: string,
	RequestClass: new (input: Input) => Payload,
	call: (qe: InternalClient["queryEngine"], payload: Payload) => Effect.Effect<A, E>,
): ({ data }: { data: Input }) => Effect.Effect<A, WarehouseApiError | BackendError, MapleInternalHttp> {
	return ({ data }) =>
		runInternalHttp(operation, (client) => call(client.queryEngine, new RequestClass(data)))
}
