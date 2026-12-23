import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { uptimeTracesHref } from "./commands"
import { byStatus, formatShare } from "./derive"
import { downMonitor, httpMonitor, monitorId, pausedMonitor } from "./test-monitors"

it("a share with a failed check in it never reads 100%", () => {
	expect(formatShare(2879 / 2880)).toBe("99.96%")
	expect(formatShare(99_999 / 100_000)).toBe("99.99%")
	expect(formatShare(1)).toBe("100%")
	expect(formatShare(11 / 20)).toBe("55%")
	expect(formatShare(null)).toBe("–")
})

it("monitors that are down lead, paused ones close, the rest keep their order", () => {
	const degraded = httpMonitor({
		id: monitorId(5),
		name: "search-api",
		state: { ...httpMonitor().state, consecutive_failures: 1 },
	})
	const second = httpMonitor({ id: monitorId(6), name: "auth-api" })
	const sorted = Arr.sort([pausedMonitor(), httpMonitor(), second, degraded, downMonitor()], byStatus)
	expect(Arr.map(sorted, (monitor) => monitor.name)).toEqual([
		"payments-api",
		"search-api",
		"checkout-api",
		"auth-api",
		"legacy-api",
	])
})

it("a monitor's traces link keeps to its own checks and the window on screen", () => {
	const search = new URL(uptimeTracesHref(monitorId(1), "7d"), "https://app.test").searchParams
	expect(search.get("whereClause")).toBe(`resource.maple.uptime.monitor_id = "${monitorId(1)}"`)
	expect(search.get("timePreset")).toBe("7d")
})
