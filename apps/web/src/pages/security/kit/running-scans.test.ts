import { REPO_SCAN_ABANDONED_AFTER_MS } from "@maple/domain/repo-scan"
import { expect, it } from "vitest"
import { runningKeyOf } from "./running-scans"

it("waits for a running scan as long as the server does", () => {
	const repositories = [{ latestScan: { id: "scan", status: "running", startedAt: 0 } }]
	expect(runningKeyOf(repositories, 20 * 60_000)).toBe("scan")
	expect(runningKeyOf(repositories, REPO_SCAN_ABANDONED_AFTER_MS)).toBe("")
})
