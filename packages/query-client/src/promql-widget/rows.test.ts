import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { promqlRowsForDisplay } from "./rows"

it("a table shows the series the query returns now, a chart every series of the range", () => {
	const series = (sku: string, ...times: ReadonlyArray<number>) => ({
		labels: { sku },
		points: Arr.map(times, (t) => ({ t, v: t })),
	})
	const result = {
		resultType: "matrix" as const,
		result: [series("a", 1000, 2000, 3000), series("b", 1000, 2000), series("c", 3000)],
		warnings: [],
	}
	expect(promqlRowsForDisplay(result, { displayType: "table", legendFormat: "{{sku}}" })).toEqual([
		{ sku: "a", name: "a", value: 3000 },
		{ sku: "c", name: "c", value: 3000 },
	])
	expect(promqlRowsForDisplay(result, { displayType: "line", legendFormat: "{{sku}}" })[0]).toMatchObject({
		a: 1000,
		b: 1000,
	})
})
