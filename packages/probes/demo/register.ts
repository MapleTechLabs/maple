import { installProbes } from "../src/index.ts"

export const probes = installProbes(
	[
		{
			id: "checkout.charge",
			spanName: "POST /checkout",
			module: new URL("./checkout.ts", import.meta.url),
			name: "charge",
			parameters: ["provider"],
		},
	],
	{ allowValue: ({ value }) => value === "stripe" || value === "offline" || value === "visa" },
)
