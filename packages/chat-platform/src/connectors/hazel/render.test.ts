import { expect, it } from "vitest"
import { renderHazelMessage } from "./render"

it("gives a wide alert field its own line and lets the others share one", () => {
	const message = renderHazelMessage([
		{
			kind: "alert",
			color: "#e01e5a",
			title: "checkout: database 12x slower than usual",
			summary: "Database p90 latency is **1,031ms**.",
			fields: [
				{ label: "Severity", value: "x" },
				{ label: "Slowest queries", value: "y", wide: true },
			],
			imageUrl: null,
			imageAlt: "",
			links: [{ label: "Open in Maple", url: "https://app.maple.dev/alerts/1", primary: true }],
			footer: [],
			sentAtMs: null,
		},
	])
	expect(message.embeds?.[0]?.fields).toEqual([
		{ name: "Severity", value: "x", inline: true },
		{ name: "Slowest queries", value: "y", inline: false },
		{ name: "Links", value: "[Open in Maple](https://app.maple.dev/alerts/1)", inline: false },
	])
})
