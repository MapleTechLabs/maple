import { VercelDeploymentSummary } from "@maple/domain/http"
import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { withOlderProduction } from "./data"

const deployment = (id: string, target: string | null) =>
	new VercelDeploymentSummary({
		id,
		projectId: "prj_web",
		url: `${id}.vercel.app`,
		target,
		state: "READY",
		branch: null,
		commitSha: null,
		commitMessage: null,
		creator: null,
		createdAt: 0,
		buildingAt: null,
		readyAt: null,
		errorCode: null,
		errorMessage: null,
		inspectorUrl: null,
	})

it("adds the production deployments that newer previews pushed out, once each", () => {
	const newest = [deployment("preview_2", null), deployment("prod_2", "production")]
	const production = [deployment("prod_2", "production"), deployment("prod_1", "production")]
	expect(Arr.map(withOlderProduction(newest, production), (d) => d.id)).toEqual([
		"preview_2",
		"prod_2",
		"prod_1",
	])
})
