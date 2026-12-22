import { describe, it } from "@effect/vitest"
import { MapleApiV2, V2StatusPageComponent, V2StatusPageIncident } from "@maple/domain/http/v2"
import { Number as Num, Effect, Layer, Option, Ref, Schema, Array as Arr } from "effect"
import { HttpClient, HttpClientResponse, UrlParams } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { expect } from "vitest"
import { MapleApiV2Client } from "../../platform/api-clients"
import { listComponents, listPageIncidents } from "./api"
import { component, componentId, incident, incidentId, pageId } from "./model/shared/test-pages"

const encode = Schema.encodeSync(V2StatusPageComponent)
const encodeIncident = Schema.encodeSync(V2StatusPageIncident)

describe("listComponents", () => {
	it.effect("follows next_cursor until the last page", () =>
		Effect.gen(function* () {
			const cursors = yield* Ref.make<ReadonlyArray<string | null>>([])
			const pages = [
				{ data: [encode(component(1))], has_more: true, next_cursor: "page-2" },
				{ data: [encode(component(2))], has_more: false, next_cursor: null },
			]
			const http = HttpClient.make((request) =>
				Ref.modify(cursors, (seen) => [
					seen.length,
					[...seen, Option.getOrNull(UrlParams.getFirst(request.urlParams, "cursor"))],
				]).pipe(
					Effect.map((index) =>
						HttpClientResponse.fromWeb(
							request,
							Response.json({
								object: "list",
								...pages[Num.ReducerMin.combine(index, pages.length - 1)],
							}),
						),
					),
				),
			)
			const client = Layer.effect(
				MapleApiV2Client,
				HttpApiClient.make(MapleApiV2, { baseUrl: "https://api.test" }),
			).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, http)))
			const components = yield* listComponents(pageId(1)).pipe(Effect.provide(client))
			expect(Arr.map(components, (row) => row.id)).toEqual([componentId(1), componentId(2)])
			expect(yield* Ref.get(cursors)).toEqual([null, "page-2"])
		}),
	)
})

describe("listPageIncidents", () => {
	it.effect("keeps an open incident that is older than the latest page", () =>
		Effect.gen(function* () {
			const latest = [incident(3, { resolved_at: incident(3).started_at }), incident(2)]
			// Rows shift between the pages of the open list: 2 comes again, and 1 out of order.
			const open = [incident(1), incident(2), incident(2)]
			const http = HttpClient.make((request) =>
				Effect.succeed(
					HttpClientResponse.fromWeb(
						request,
						Response.json({
							object: "list",
							data: Arr.map(
								Option.contains(UrlParams.getFirst(request.urlParams, "state"), "open")
									? open
									: latest,
								(row) => encodeIncident(row),
							),
							has_more: false,
							next_cursor: null,
						}),
					),
				),
			)
			const client = Layer.effect(
				MapleApiV2Client,
				HttpApiClient.make(MapleApiV2, { baseUrl: "https://api.test" }),
			).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, http)))
			const incidents = yield* listPageIncidents(pageId(1)).pipe(Effect.provide(client))
			expect(Arr.map(incidents, (row) => row.id)).toEqual([incidentId(3), incidentId(2), incidentId(1)])
		}),
	)
})
