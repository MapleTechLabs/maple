import { expect, it } from "vitest"
import { TemplateMiner, TemplateMinerConfig } from "./index"

it("Drain TemplateMiner", () => {
	{
		// clusters identical messages into one template
		const tm = new TemplateMiner()
		tm.addLogMessage("user 12 logged in")
		tm.addLogMessage("user 99 logged in")
		tm.addLogMessage("user 4321 logged in")
		expect.soft(tm.drain.clusterCount).toBe(1)
		const [cluster] = tm.drain.clusters()
		expect.soft(cluster?.size).toBe(3)
		expect.soft(cluster?.getTemplate()).toContain("logged")
	}
	{
		// respects custom masking instructions
		const cfg = new TemplateMinerConfig()
		cfg.maskingInstructions = [{ pattern: "\\d+\\.\\d+\\.\\d+\\.\\d+", maskWith: "ip" }]
		const tm = new TemplateMiner(cfg)
		const result = tm.addLogMessage("client 192.168.1.1 connected")
		expect.soft(result.templateMined).toContain("<ip>")
	}
})
