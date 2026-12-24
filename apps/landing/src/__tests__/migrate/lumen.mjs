// The adapter an agent would write for Lumen (fake-lumen.ts), from /migrate/spec.md and the template alone.

const HOUR_MS = 3_600_000

const get = async (ctx, path, query = {}) => {
	const { body } = await ctx.json(`${ctx.env.LUMEN_URL}/v3/${path}?${new URLSearchParams(query)}`, {
		headers: { "x-lumen-key": ctx.env.LUMEN_KEY },
	})
	return body
}

/** One export: start the job, wait for it, read its file. Halves the range when Lumen cut it off. */
async function* rows(ctx, kind, from, until) {
	const { body } = await ctx.json(`${ctx.env.LUMEN_URL}/v3/exports`, {
		method: "POST",
		headers: { "x-lumen-key": ctx.env.LUMEN_KEY, "content-type": "application/json" },
		body: JSON.stringify({ kind, from: from * 1000, until: until * 1000 }),
	})
	let job = await get(ctx, `exports/${body.job}`)
	while (job.state !== "ready") {
		await ctx.sleep(50)
		job = await get(ctx, `exports/${body.job}`)
	}
	if (job.cut) {
		const middle = Math.floor((from + until) / 2)
		yield* rows(ctx, kind, from, middle)
		yield* rows(ctx, kind, middle, until)
		return
	}
	const file = await ctx.fetch(`${ctx.env.LUMEN_URL}/v3/exports/${body.job}/file`, {
		headers: { "x-lumen-key": ctx.env.LUMEN_KEY },
	})
	for (const line of (await file.text()).split("\n")) if (line) yield JSON.parse(line)
}

const timeOf = (micros) =>
	new Date(micros / 1000).toISOString().replace("Z", `${String(micros % 1000).padStart(3, "0")}Z`)
const hex = (id, length) => BigInt(id).toString(16).padStart(length, "0")
const tagsOf = (tags) =>
	Object.fromEntries(tags.map((tag) => [tag.slice(0, tag.indexOf(":")), tag.slice(tag.indexOf(":") + 1)]))

const common = (row, ctx) => ({
	time: timeOf(row.ts),
	service: row.app,
	environment: row.stage === "prod" ? "production" : row.stage,
	trace_id: hex(row.trace, 32),
	attributes: ctx.attributes(tagsOf(row.tags)),
})

const logRecord = (row, ctx) => ({
	type: "log",
	...common(row, ctx),
	severity: [null, "trace", "debug", "info", "warn", "error", "fatal"][row.lvl],
	body: row.txt,
})

const spanRecord = (row, ctx) => ({
	type: "span",
	...common(row, ctx),
	span_id: hex(row.span, 16),
	parent_span_id: row.parent === "0" ? null : hex(row.parent, 16),
	name: row.op,
	duration_ms: row.nanos / 1e6,
	status: row.failed ? "error" : "ok",
})

const KINDS = { logs: "lines", traces: "spans" }

const tally = (ctx, signal, from, until) =>
	get(ctx, "tally", { kind: KINDS[signal], from: from * 1000, until: until * 1000 })

export default {
	tool: "lumen",
	name: "Lumen",
	env: {
		LUMEN_KEY: { about: "a read key" },
		LUMEN_URL: {
			about: "the address of your workspace",
			default: "https://api.lumen.example",
			public: true,
		},
	},
	access: { url: "https://lumen.example/keys", about: "New key, Read" },

	async check(ctx) {
		try {
			await get(ctx, "boards")
			return { ok: true }
		} catch (error) {
			if (error.status === 401) return { ok: false, problem: "Lumen does not accept LUMEN_KEY" }
			throw error
		}
	},

	async inventory(ctx) {
		const signals = []
		for (const signal of ["logs", "traces"]) {
			const { n, first } = await tally(ctx, signal, 0, Date.now())
			signals.push({
				signal,
				records: n,
				days: n === 0 ? 0 : Math.ceil((Date.now() - first / 1000) / 86_400_000),
			})
		}
		signals.push({ signal: "metrics", unavailable: "Lumen has no export for metrics." })
		const { boards } = await get(ctx, "boards")
		const { alarms } = await get(ctx, "alarms")
		return {
			signals,
			items: [
				...boards.map((board) => ({
					kind: "dashboard",
					source_id: board.key,
					name: board.label,
					definition: board,
					...(board.tiles.every((tile) => tile.widget === "globe") && {
						state: "cannot_move",
						reason: "Maple has no globe widget.",
					}),
				})),
				...alarms.map((alarm) => ({
					kind: "alert",
					source_id: alarm.key,
					name: alarm.label,
					definition: alarm,
				})),
			],
		}
	},

	async *read({ signal, start, end }, ctx) {
		for (let from = start.getTime(); from < end.getTime(); from += HOUR_MS) {
			const until = Math.min(from + HOUR_MS, end.getTime())
			for await (const row of rows(ctx, KINDS[signal], from, until)) {
				yield signal === "logs" ? logRecord(row, ctx) : spanRecord(row, ctx)
			}
		}
	},

	async count({ signal, start, end }, ctx) {
		return (await tally(ctx, signal, start.getTime(), end.getTime())).n
	},
}
