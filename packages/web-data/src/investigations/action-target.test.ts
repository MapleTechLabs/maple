import { expect, it } from "vitest"
import { classifyAction } from "./action-target"

const window = { startTime: "2026-10-01 10:10:00", endTime: "2026-10-01 10:22:00" }
const range = "startTime=2026-10-01+10%3A10%3A00&endTime=2026-10-01+10%3A22%3A00"

it("an action's link opens on the service and window that were investigated", () => {
	const context = { serviceName: "checkout-api", window }
	const href = (action: string) => classifyAction(action, context).target?.href
	const services = "services=%5B%22checkout-api%22%5D"
	expect(href("Compare the slow traces")).toBe(`/traces?${services}&${range}`)
	expect(href("Read the pool logs")).toBe(`/logs?${services}&${range}`)
	expect(href("Restart the service")).toBe(`/services/checkout-api?${range}`)
	// The chat card has a report and no investigation, so nothing to narrow to.
	expect(classifyAction("Compare the slow traces", { scope: "POST /charge" }).target?.href).toBe("/traces")
})
