// A tool that makes its records up. What it does is set through its environment.
/** Fits by its texts only in ASCII. */
const WIDE = Object.fromEntries(
	Array.from({ length: 900 }, (_, index) => [`key.${index}`, "界".repeat(1000)]),
)
const HUGE = [
	{ attributes: Object.fromEntries(Array.from({ length: 1500 }, (_, index) => [`key.${index}`, index])) },
	{
		source_id: "i".repeat(500),
		body: "b".repeat(200_000),
		attributes: {
			payload: "ü".repeat(600_000),
			list: Array.from({ length: 300_000 }, () => "1"),
			route: "/orders",
		},
	},
	{ attributes: WIDE },
]

export default {
	tool: "toy",
	name: "Toy",
	env: {
		TOY_KEY: { about: "any key" },
		TOY_RECORDS: { about: "records per day", default: "3", public: true },
		TOY_HANGS_AT: { about: "the record at which it stops answering", default: "none", public: true },
		TOY_ASKS_AT: { about: "the record at which it asks the server again", default: "none", public: true },
		TOY_BREAKS_AT: { about: "the record that is wrong", default: "none", public: true },
		TOY_SKIPS: { about: "records that came too late to be listed", default: "0", public: true },
		TOY_HUGE: { about: "yes for records over Maple's limits", default: "no", public: true },
		TOY_ISSUES: { about: "number of issues", default: "0", public: true },
		TOY_URL: { about: "a server to ask before each day", default: "none", public: true },
		TOY_ADDRESS: { about: "where its alert calls", default: "none", public: true },
		TOY_TALKS: { about: "yes to print the key", default: "no", public: true },
		TOY_LEAKS: { about: "yes for records with the key in them", default: "no", public: true },
	},
	async check() {
		return { ok: true }
	},
	async inventory(ctx) {
		return {
			signals: [
				{ signal: "logs", days: 30, records: 30 * Number(ctx.env.TOY_RECORDS) },
				...(ctx.env.TOY_ISSUES === "0"
					? []
					: [{ signal: "issues", days: 90, records: Number(ctx.env.TOY_ISSUES) }]),
			],
			items: [
				{
					kind: "alert",
					source_id: "a-1",
					name: `Calls ${ctx.env.TOY_ADDRESS}`,
					state: "cannot_move",
					reason: `It sends ${ctx.env.TOY_KEY} along.`,
				},
			],
		}
	},
	async *read({ signal, start }, ctx) {
		if (signal === "issues") {
			for (let index = 0; index < Number(ctx.env.TOY_ISSUES); index++) {
				yield {
					type: "issue",
					source_id: String(index),
					title: "Error",
					service: "api",
					status: "open",
					first_seen: "2026-12-01T00:00:00Z",
					last_seen: "2026-12-01T00:00:00Z",
					count: 1,
					exception: { type: "Error" },
				}
			}
			return
		}
		if (ctx.env.TOY_URL !== "none") {
			await ctx.json(ctx.env.TOY_URL, { headers: { authorization: `Bearer ${ctx.env.TOY_KEY}` } })
		}
		if (ctx.env.TOY_TALKS === "yes") {
			ctx.log(`the key is ${ctx.env.TOY_KEY}`)
			throw new Error(`failed with ${ctx.env.TOY_KEY}`)
		}
		for (let index = 0; index < Number(ctx.env.TOY_RECORDS); index++) {
			if (String(index) === ctx.env.TOY_HANGS_AT) await ctx.sleep(600_000)
			if (String(index) === ctx.env.TOY_ASKS_AT) await ctx.json(ctx.env.TOY_URL)
			const isWrong = String(index) === ctx.env.TOY_BREAKS_AT
			yield {
				type: "log",
				time: new Date(start.getTime() + (isWrong ? -1 : index)).toISOString(),
				service: "api",
				severity: null,
				body: isWrong ? "x".repeat(500) : `line ${index + Number(ctx.env.TOY_SKIPS)}`,
				...(ctx.env.TOY_HUGE === "yes" ? HUGE[index] : undefined),
				...(ctx.env.TOY_LEAKS === "yes"
					? { attributes: { url: `/?key=${ctx.env.TOY_KEY}` } }
					: undefined),
			}
		}
	},
	async count({ signal }, ctx) {
		if (signal === "issues") return null
		return Number(ctx.env.TOY_RECORDS)
	},
}
