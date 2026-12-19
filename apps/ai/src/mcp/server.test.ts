import { expect, it } from "vitest"
import { failureGroupMessage } from "./server"

it("failureGroupMessage", () => {
	// masks the per-call values so one cause reads the same every time
	const at = (start: string, now: string) =>
		failureGroupMessage(
			`Invalid input (\`start_time\`): start_time (${start}) is not in the past: server now is ${now} UTC.`,
		)
	expect
		.soft(at("2026-11-03 05:40:00", "2026-11-03 05:35:40"))
		.toBe(at("2026-10-30 17:20:00", "2026-10-30 17:11:46"))
	expect.soft(at("2026-11-03 05:40:00", "2026-11-03 05:35:40")).toContain("start_time (<time>)")

	// masks ids and counts but keeps the words that name the cause
	expect
		.soft(
			failureGroupMessage(
				"Breakdown would scan too many spans\nThis window holds about 956M spans for issue iss_01JABCDEFGHJK and trace 0af7651916cd43dd8448eb211c80319c",
			),
		)
		.toBe(
			"Breakdown would scan too many spans\nThis window holds about <n>M spans for issue <id> and trace <id>",
		)
})
