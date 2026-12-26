// An adapter reads one tool and hands out Maple's migration records. Copy this file next to run.mjs,
// name it after the tool and fill in the five parts: env, check, inventory, read, count.
// The records and rules: https://maple.dev/migrate/spec.md

/** One request to the tool. `ctx.json` waits for rate limits and tries again after errors. */
const get = async (ctx, path, query = {}) => {
	const { body } = await ctx.json(`${ctx.env.TOOLNAME_URL}/api/${path}?${new URLSearchParams(query)}`, {
		headers: { authorization: `Bearer ${ctx.env.TOOLNAME_API_KEY}` },
	})
	return body
}

// Every level the tool has, as one of trace, debug, info, warn, error and fatal.
const SEVERITY = { DEBUG: "debug", INFO: "info", NOTICE: "info", WARNING: "warn", ERROR: "error", CRITICAL: "fatal" }

const logRecord = (line, ctx) => ({
	type: "log",
	time: new Date(line.timestamp).toISOString(),
	// Every record needs one.
	service: line.app?.slice(0, 500) || "unknown_service",
	environment: line.env?.slice(0, 500) || null,
	severity: SEVERITY[line.level],
	// The spec has the longest length of each text.
	body: line.message.slice(0, 256_000),
	// Flat keys, scalar values: { user: { id: 7 } } becomes { "user.id": 7 }.
	attributes: ctx.attributes(line.fields),
	source_id: String(line.id),
})

export default {
	// Lowercase letters, digits and dashes. The same name as in report_migration_tools.
	tool: "toolname",
	name: "Tool Name",

	// 1. What the adapter needs from the environment or .maple-migration/keys.env, as ctx.env.
	// With a `default` it is optional. The runner hides every value from its output unless it is
	// `public`: only addresses and names are, never a key.
	env: {
		TOOLNAME_API_KEY: { about: "API key that may read logs and dashboards" },
		TOOLNAME_URL: { about: "the address of your server", default: "https://toolname.example", public: true },
	},
	// Where the person creates that access. Shown to them in Maple.
	access: { url: "https://toolname.example/settings/keys", about: "New key, role Viewer" },

	// 2. One small request for each kind of data. Name what is missing.
	async check(ctx) {
		try {
			await get(ctx, "logs", { limit: 1 })
			return { ok: true }
		} catch (error) {
			if (error.status === 401) return { ok: false, problem: "The key is not accepted" }
			if (error.status === 403) return { ok: false, problem: "The key may not read logs" }
			throw error
		}
	},

	// 3. What the tool holds, counted by the tool, and every dashboard, alert, SLO, monitor and whatever else it holds.
	async inventory(ctx) {
		const { total, oldest } = await get(ctx, "logs/stats")
		const dashboards = await get(ctx, "dashboards")
		return {
			signals: [
				// days: how far back it goes. bytes: leave it out when the tool doesn't tell.
				{ signal: "logs", days: Math.ceil((Date.now() - new Date(oldest)) / 86_400_000), records: total },
				// Data the tool has and can't hand out is named with the reason.
				{ signal: "traces", unavailable: "Tool Name has no export for traces." },
			],
			items: dashboards.map((dashboard) => ({
				kind: "dashboard", // or alert, slo, monitor
				// Anything else is "other", with what the tool calls it: kind_name: "Contact points".
				source_id: dashboard.id,
				source_url: dashboard.url,
				name: dashboard.title,
				detail: `${dashboard.panels.length} panels`, // One line that tells it apart. Optional.
				// Saved as a file next to the script, for building it again in Maple.
				definition: dashboard,
				// When it is already clear that it can't move:
				// state: "cannot_move", reason: "Maple has no map widget.",
			})),
		}
	},

	// 4. The records of one signal and one UTC day. `start` and `end` are Dates, `end` not included.
	// Yield page by page, so a large day never sits in memory.
	// With more than one signal, look at `signal` first. Issues come all at once, those seen last first.
	async *read({ signal, start, end }, ctx) {
		if (signal !== "logs") return
		let cursor
		do {
			const page = await get(ctx, "logs", {
				from: start.toISOString(),
				to: end.toISOString(),
				limit: 1000,
				...(cursor && { cursor }),
			})
			for (const line of page.lines) yield logRecord(line, ctx)
			cursor = page.next
		} while (cursor)
	},

	// 5. How many records the tool itself counts for that day, or null when it can't tell.
	async count({ start, end }, ctx) {
		const { total } = await get(ctx, "logs/stats", { from: start.toISOString(), to: end.toISOString() })
		return total
	},
}
