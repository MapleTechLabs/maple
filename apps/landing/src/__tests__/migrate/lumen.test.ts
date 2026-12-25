import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { LUMEN_KEY, lumenLine, lumenSpan, makeFakeLumen } from "./fake-lumen"
import { CODE, makeFakeMaple } from "./fake-maple"
import { daysSince, here, repository, serve } from "./kit"

it("moves a tool Maple has never heard of", { timeout: 60_000 }, async () => {
	const noon = new Date(`${new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)}T12:00:00Z`)
	const lumen = makeFakeLumen({
		lines: Arr.makeBy(250, (index) => lumenLine(new Date(noon.getTime() + index * 10_000), index)),
		spans: Arr.makeBy(5, (index) => lumenSpan(noon, index)),
	})
	const maple = makeFakeMaple({ days: 2, services: ["cart"] })
	const repo = repository([here("lumen.mjs")])
	const env = { LUMEN_KEY, LUMEN_URL: await serve(lumen.fetch) }
	await repo.run(["connect", CODE, "--api", await serve(maple.handler)])

	const sampled = await repo.run(["sample", "--adapter", "lumen.mjs", "--signal", "logs"], env)
	expect(sampled.output).toContain(
		"not among the services reported to Maple: shop. If one has another name in Maple",
	)
	repo.write(".maple-migration/services.json", '{"shop":"cart"}')

	for (const command of ["check", "inventory", "sample", "upload"]) {
		const ran = await repo.run([command, "--adapter", "lumen.mjs"], env)
		expect(ran.code, ran.output).toBe(0)
		expect(ran.output).not.toContain(LUMEN_KEY)
		expect(ran.output).not.toContain("DIFFERS")
	}

	expect(maple.tools.get("lumen")).toMatchObject({
		adapter: "written",
		signals: [
			{ signal: "logs", days: daysSince(noon), records: 250 },
			{ signal: "traces", days: daysSince(noon), records: 5 },
			{ signal: "metrics", unavailable: "Lumen has no export for metrics." },
		],
	})
	expect(Arr.map([...maple.items.values()], (item) => [item.source_id, item.state])).toEqual([
		["b-1", "found"],
		["b-2", "cannot_move"],
		["a-1", "found"],
	])
	expect(maple.recordsOf("lumen", "logs")).toHaveLength(250)
	expect(maple.recordsOf("lumen", "logs")[1]).toMatchObject({
		time: `${noon.toISOString().slice(0, 17)}10.000001Z`,
		service: "cart",
		severity: "info",
		attributes: { region: "eu-1", order: "1" },
	})
	expect(maple.recordsOf("lumen", "traces")[1]).toMatchObject({
		trace_id: "00000000000000000001081a75815957",
		span_id: "000000e8d4a51001",
		parent_span_id: "000000e8d4a51000",
		duration_ms: 1.5,
		status: "ok",
	})
})

it(
	"names a service Maple does not know after the first day that holds it, and once",
	{ timeout: 60_000 },
	async () => {
		const noon = new Date(`${new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)}T12:00:00Z`)
		const dayBefore = new Date(noon.getTime() - 86_400_000)
		const lumen = makeFakeLumen({ lines: [lumenLine(noon, 1), lumenLine(dayBefore, 2)], spans: [] })
		const maple = makeFakeMaple({ days: 2, services: ["cart"] })
		const repo = repository([here("lumen.mjs")])
		const env = { LUMEN_KEY, LUMEN_URL: await serve(lumen.fetch) }
		await repo.run(["connect", CODE, "--api", await serve(maple.handler)])
		await repo.run(["inventory", "--adapter", "lumen.mjs"], env)

		const { code, output } = await repo.run(["upload", "--adapter", "lumen.mjs"], env)
		expect(code, output).toBe(0)
		const parts = output.split("note: not among the services reported to Maple: shop")
		expect(parts, output).toHaveLength(2)
		expect(parts[0]).toContain(`lumen logs ${noon.toISOString().slice(0, 10)} sent`)
		expect(parts[1]).toContain(`lumen logs ${dayBefore.toISOString().slice(0, 10)} sent`)
	},
)
