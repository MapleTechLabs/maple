import { expect, it } from "vitest"
import { logsHrefForResource, tracesHrefForResource } from "./DetailPivots"

// Traces lists root spans unless told otherwise, and what runs on a pod seldom starts a trace.
it("lists every span of the resource, not only the traces that start on it", () => {
	const href = tracesHrefForResource([["k8s.pod.name", "api-7f"]], { timePreset: "1h" })
	const search = new URL(href, "https://maple.test").searchParams
	expect(search.get("rootOnly")).toBe("false")
	expect(search.get("whereClause")).toBe('resource.k8s.pod.name = "api-7f"')
	expect(search.get("timePreset")).toBe("1h")
})

// The page filters by the params a clause sets. The clause itself is only the text it shows.
it.each([
	["logs", logsHrefForResource],
	["traces", tracesHrefForResource],
])("filters the %s it opens by the resource", (_, hrefFor) => {
	const search = new URL(hrefFor([["k8s.pod.name", "api-7f"]], {}), "https://maple.test").searchParams
	expect(search.get("resourceAttributeFilters")).toBe('[{"key":"k8s.pod.name","value":"api-7f"}]')
})
