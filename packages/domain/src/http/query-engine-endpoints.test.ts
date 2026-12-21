import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Context, Order, Record as Rec, Schema, String as Str } from "effect"
import { HttpApi, OpenApi } from "effect/http-api"
import { AuditedRead } from "./audit-log"
import { requiredPermissions, ScopedTelemetry } from "./endpoint-access"
import { QueryEngineApiGroup } from "./query-engine"

const group = QueryEngineApiGroup
const spec = OpenApi.fromApi(HttpApi.make("QueryEngineEndpoints").add(group))

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The schemas an OpenAPI fragment refers to, by name. */
const refsIn = (fragment: unknown): ReadonlyArray<string> =>
	Arr.dedupe(
		Arr.map(
			Arr.fromIterable(
				Str.matchAll(/#\/components\/schemas\/(?:_maple_http_[\w-]+?_)?([\w-]+?)(?:Encoded)?"/g)(
					encodeJson(fragment ?? null),
				),
			),
			([, name]) => name ?? "",
		),
	)

const listed = (names: ReadonlyArray<string>): string => Arr.join(Arr.sort(names, Order.String), ", ")

const rows = Arr.map(Rec.values(group.endpoints), (endpoint) => {
	const operation = spec.paths[endpoint.path]?.[endpoint.method === "GET" ? "get" : "post"]
	const { "200": success, ...failures } = operation?.responses ?? {}
	const schemas = `${listed(refsIn(operation?.requestBody)) || "no body"} -> ${listed(refsIn(success))}`
	const access = listed(requiredPermissions({ group, endpoint }))
	const scoped = Context.get(endpoint.annotations, ScopedTelemetry) ? " (or namespace-scoped)" : ""
	return {
		endpoint: `  ${endpoint.identifier}: ${endpoint.method} ${endpoint.path}, ${schemas}, ${access}${scoped}\n`,
		errors: Arr.join(
			Arr.map(
				Rec.toEntries(failures),
				([status, response]) => `${status}: ${listed(refsIn(response))}\n`,
			),
			"",
		),
	}
})

// Endpoints that answer with the same errors are listed under them.
const sections = Arr.map(Rec.toEntries(Arr.groupBy(rows, (row) => row.errors)), ([errors, group]) =>
	Arr.join(
		[
			errors,
			...Arr.sort(
				Arr.map(group, (row) => row.endpoint),
				Order.String,
			),
		],
		"",
	),
)
const table = Arr.join(Arr.sort(sections, Order.String), "\n")

describe("the query engine's endpoints", () => {
	// `ScopedTelemetry` decides whether a role limited to namespaces may call an endpoint, so a
	// changed permission is an access-control change. Update with `vitest run -u` and review it.
	it("keep their names, paths, schema names, errors and access", async () => {
		expect(Context.get(group.annotations, AuditedRead)).toBe("telemetry.read")
		await expect(table).toMatchFileSnapshot("./__snapshots__/query-engine-endpoints.txt")
	})
})
