import { describe, expect, it } from "vitest"
import { TemplateMiner, TemplateMinerConfig } from "./index"

describe("Drain TemplateMiner", () => {
	it("clusters identical messages into one template", () => {
		const tm = new TemplateMiner()
		tm.addLogMessage("user 12 logged in")
		tm.addLogMessage("user 99 logged in")
		tm.addLogMessage("user 4321 logged in")
		expect(tm.drain.clusterCount).toBe(1)
		const [cluster] = tm.drain.clusters()
		expect(cluster?.size).toBe(3)
		expect(cluster?.getTemplate()).toContain("logged")
	})

	it("respects custom masking instructions", () => {
		const cfg = new TemplateMinerConfig()
		cfg.maskingInstructions = [{ pattern: "\\d+\\.\\d+\\.\\d+\\.\\d+", maskWith: "ip" }]
		const tm = new TemplateMiner(cfg)
		const result = tm.addLogMessage("client 192.168.1.1 connected")
		expect(result.templateMined).toContain("<ip>")
	})
})
