import { HttpApi, type HttpApiEndpoint, type HttpApiGroup } from "effect/http-api"
import { at } from "./indexed"

/** The `{ group, endpoint }` an HttpApi security middleware receives for one endpoint of `api`. */
export const endpointOf = <Id extends string, Groups extends HttpApiGroup.Constraint>(
	api: HttpApi.HttpApi<Id, Groups>,
	group: string,
	name: string,
) => {
	const found: Array<{ readonly group: HttpApiGroup.Top; readonly endpoint: HttpApiEndpoint.Top }> = []
	HttpApi.reflect(api, {
		predicate: (candidate) =>
			candidate.group.identifier === group && candidate.endpoint.identifier === name,
		onGroup: () => undefined,
		onEndpoint: (matched) => void found.push({ group: matched.group, endpoint: matched.endpoint }),
	})
	return at(found, 0)
}
