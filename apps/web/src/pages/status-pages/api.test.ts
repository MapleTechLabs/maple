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
			const at = (hour: number) => ({ started_at: `2026-07-15T0${hour}:00:00.000Z` })
			const latest = [incident(5, { ...at(5), resolved_at: at(6).started_at }), incident(4, at(4))]
			// Rows shift between the pages of the open list: 1 comes twice and first. 3 and 2 started together.
			const open = [
				incident(1, at(1)),
				incident(1, at(1)),
				incident(2, at(3)),
				incident(3, at(3)),
				incident(4, at(4)),
			]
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
			expect(Arr.map(incidents, (row) => row.id)).toEqual(Arr.map([5, 4, 3, 2, 1], incidentId))
		}),
	)

	it.effect("reads resolved incidents past the first page", () =>
		Effect.gen(function* () {
			const resolved = (id: number, hour: number) =>
				encodeIncident(
					incident(id, {
						started_at: `2026-07-15T0${hour}:00:00.000Z`,
						resolved_at: "2026-07-15T09:00:00.000Z",
					}),
				)
			const answer = (urlParams: UrlParams.UrlParams) => {
				if (Option.contains(UrlParams.getFirst(urlParams, "state"), "open"))
					return { data: [], has_more: false, next_cursor: null }
				return Option.isSome(UrlParams.getFirst(urlParams, "cursor"))
					? { data: [resolved(1, 1)], has_more: false, next_cursor: null }
					: { data: [resolved(2, 2)], has_more: true, next_cursor: "older" }
			}
			const http = HttpClient.make((request) =>
				Effect.succeed(
					HttpClientResponse.fromWeb(
						request,
						Response.json({ object: "list", ...answer(request.urlParams) }),
					),
				),
			)
			const client = Layer.effect(
				MapleApiV2Client,
				HttpApiClient.make(MapleApiV2, { baseUrl: "https://api.test" }),
			).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, http)))
			const incidents = yield* listPageIncidents(pageId(1)).pipe(Effect.provide(client))
			expect(Arr.map(incidents, (row) => row.id)).toEqual(Arr.map([2, 1], incidentId))
		}),
	)
})
