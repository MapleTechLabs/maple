/**
 * Lumen, a tool that does not exist, with the habits of tools we have no adapter for: exports are jobs to
 * poll, cover at most an hour and stop at 100 rows, times are microseconds, ids are decimal, levels are
 * numbers and tags are `key:value` strings.
 */
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import { Array as Arr } from "effect"

export const LUMEN_KEY = "lumen-key-that-must-never-be-printed"
const HOUR_US = 3_600_000_000

interface Entry {
	/** Microseconds. */
	readonly ts: number
}
const micros = (at: Date) => at.getTime() * 1000

export const lumenLine = (at: Date, index: number) => ({
	ts: micros(at) + index,
	lvl: index % 10 === 0 ? 5 : 3,
	app: "shop",
	stage: "prod",
	txt: `order ${index} accepted`,
	tags: ["region:eu-1", `order:${index}`],
	trace: "290384710293847",
})

export const lumenSpan = (at: Date, index: number) => ({
	ts: micros(at) + index,
	trace: "290384710293847",
	span: String(1_000_000_000_000 + index),
	parent: index === 0 ? "0" : "1000000000000",
	op: index === 0 ? "GET /cart" : "SELECT carts",
	app: "shop",
	stage: "prod",
	nanos: 1_500_000,
	failed: index === 3,
	tags: ["db:postgres"],
})

export const makeFakeLumen = (data: {
	readonly lines: ReadonlyArray<ReturnType<typeof lumenLine>>
	readonly spans: ReadonlyArray<ReturnType<typeof lumenSpan>>
}) => {
	const jobs: Array<{ readonly rows: ReadonlyArray<Entry>; polls: number }> = []
	const within = (kind: string | null, from: number, until: number) =>
		Arr.filter<Entry>(kind === "spans" ? data.spans : data.lines, ({ ts }) => ts >= from && ts < until)
	const range = (search: URLSearchParams) =>
		[Number(search.get("from")), Number(search.get("until"))] as const
	let isFirstPoll = true

	return VendorFake.make({
		routes: [
			{
				respond: (request) =>
					request.headers.get("x-lumen-key") === LUMEN_KEY
						? undefined
						: VendorFake.json({ err: "bad key" }, 401),
			},
			{
				method: "POST",
				path: "/v3/exports",
				respond: (request) => {
					const { kind, from, until } = JSON.parse(request.body)
					if (until - from > HOUR_US) return VendorFake.json({ err: "range over one hour" }, 422)
					jobs.push({ rows: within(kind, from, until), polls: 0 })
					return VendorFake.json({ job: jobs.length - 1 }, 201)
				},
			},
			{
				path: /^\/v3\/exports\/\d+$/,
				respond: (request) => {
					const job = jobs[Number(request.path.split("/")[3])]
					if (isFirstPoll) {
						isFirstPoll = false
						return VendorFake.json({ err: "calm down" }, 429, { "ratelimit-reset": "1" })
					}
					job.polls += 1
					return job.polls === 1
						? VendorFake.json({ state: "working" })
						: VendorFake.json({
								state: "ready",
								rows: Math.min(100, job.rows.length),
								cut: job.rows.length > 100,
							})
				},
			},
			{
				path: /^\/v3\/exports\/\d+\/file$/,
				respond: (request) => {
					const { rows } = jobs[Number(request.path.split("/")[3])]
					return VendorFake.text(
						Arr.join(
							Arr.map(Arr.take(rows, 100), (row) => JSON.stringify(row)),
							"\n",
						),
					)
				},
			},
			{
				path: "/v3/tally",
				respond: (request) => {
					const [from, until] = range(request.search)
					const rows = within(request.search.get("kind"), from, until)
					return VendorFake.json({
						n: rows.length,
						first: Math.min(...Arr.map(rows, ({ ts }) => ts)),
					})
				},
			},
			{
				path: "/v3/boards",
				respond: () =>
					VendorFake.json({
						boards: [
							{ key: "b-1", label: "Cart", tiles: [{ q: "count where app=shop" }] },
							{ key: "b-2", label: "Map of visitors", tiles: [{ widget: "globe" }] },
						],
					}),
			},
			{
				path: "/v3/alarms",
				respond: () => VendorFake.json({ alarms: [{ key: "a-1", label: "Cart fails", over: 5 }] }),
			},
		],
	})
}
