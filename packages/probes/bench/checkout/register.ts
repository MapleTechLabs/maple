import { installProbes } from "../../src/index.ts"

const checkout = new URL("./operations.ts", import.meta.url)
export const probes = installProbes(
	[
		{
			id: "checkout.charge",
			spanName: "payments.charge",
			module: checkout,
			name: "charge",
			parameters: ["provider"],
		},
		{
			id: "checkout.route",
			spanName: "checkout.route",
			module: checkout,
			name: "route",
			parameters: ["branch"],
		},
		{
			id: "checkout.load",
			spanName: "SELECT inventory",
			module: checkout,
			name: "load",
			parameters: ["batchSize"],
		},
	],
	{
		allowValue: ({ parameter, value }) =>
			(parameter === "provider" && (value === "orion" || value === "nova")) ||
			(parameter === "branch" && (value === "direct" || value === "deferred")) ||
			(parameter === "batchSize" && (value === 8 || value === 512)),
	},
)
