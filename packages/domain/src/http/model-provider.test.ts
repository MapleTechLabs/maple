import { Context } from "effect"
import { describe, expect, it } from "vitest"
import { type CalledEndpoint, decideEndpointAccess, handlerPermissions } from "./endpoint-access"
import { ModelProviderApiGroup } from "./model-provider"

const write = {
	group: ModelProviderApiGroup,
	endpoint: { method: "PUT", annotations: Context.empty() },
} as unknown as CalledEndpoint

/** An unmarked endpoint is refused at the edge whoever calls it: the bug this pins. */
describe("model provider endpoint marking", () => {
	it("marks the group, so the edge leaves the decision to the handler", () => {
		expect(decideEndpointAccess([], write)._tag).not.toBe("Unmarked")
		expect(handlerPermissions(write)).toContain("llm_keys:manage")
	})
})
