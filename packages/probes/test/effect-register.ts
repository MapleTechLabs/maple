import { installEffectProbes } from "../src/effect.ts"

export const probes = installEffectProbes({
	modules: [new URL("./effect-app.ts", import.meta.url)],
	allow: ({ spanName, parameter }) => !spanName.startsWith("Denied.") && parameter !== "orderId",
	allowValue: ({ target, value }) => {
		if (value === "throw") throw new Error("broken policy")
		return target !== "Pricing.quote" || value === "free" || value === "pro"
	},
})
