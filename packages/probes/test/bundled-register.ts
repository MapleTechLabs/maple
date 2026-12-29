import { bundledEffectProbes } from "../src/bundled.ts"

// Stands in for effect-register.ts inside a bundle, with the same value policy.
export const probes = bundledEffectProbes({
	allowValue: ({ target, value }) => {
		if (value === "throw") throw new Error("broken policy")
		return target !== "Pricing.quote" || value === "free" || value === "pro"
	},
})
