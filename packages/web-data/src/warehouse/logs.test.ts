import { describe, expect, it } from "@effect/vitest"
import { MapleInternalApi } from "@maple/domain/http"
import { Effect, Layer, Array as Arr } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { decodeLogsCursor, listLogs } from "./logs"
import { MapleInternalHttp } from "./warehouse-services"

const AT = "2026-11-16 10:00:00.123000000"
const row = (recordIdentity: string) => ({
	timestamp: "2026-11-16T10:00:00.123Z",
	exactTimestamp: AT,
	severityText: "INFO",
	severityNumber: 9,
	serviceName: "api",
	body: `log ${recordIdentity}`,
	traceId: "",
	spanId: "",
	recordIdentity,
	logAttributes: "{}",
	resourceAttributes: "{}",
})

/** The API stub answers every list with `rows` and keeps each request body it was sent. */
const recordingApi = (rows: ReadonlyArray<ReturnType<typeof row>>) => {
	const sent: Array<unknown> = []
	const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		sent.push(await new Request(input, init).json())
		return Response.json({ data: rows })
	}
	const layer = Layer.effect(
		MapleInternalHttp,
		HttpApiClient.make(MapleInternalApi, { baseUrl: "https://api.test" }),
	).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)))
	return { sent, layer }
}

const window = { startTime: "2026-11-16 10:00:00", endTime: "2026-11-16 11:00:00" }

describe("listLogs paging", () => {
	it.effect("asks for the page after the last record, not after its timestamp", () => {
		const api = recordingApi(Arr.map(["a", "b"], row))
		return Effect.gen(function* () {
			const first = yield* listLogs({ data: { ...window, limit: 2 } })
			const after = yield* decodeLogsCursor(first.meta.cursor ?? "")
			yield* listLogs({ data: { ...window, limit: 2, ...after } })
			expect(api.sent[1]).toMatchObject({
				cursor: AT,
				cursorIdentity: { timestamp: AT, serviceName: "api", recordIdentity: "b" },
			})
		}).pipe(Effect.provide(api.layer))
	})

	it.effect("has no next page when one came back short", () =>
		Effect.gen(function* () {
			const page = yield* listLogs({ data: { ...window, limit: 2 } })
			expect(page.meta.cursor).toBeNull()
		}).pipe(Effect.provide(recordingApi([row("a")]).layer)),
	)
})
