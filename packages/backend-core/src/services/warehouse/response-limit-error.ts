import { WarehouseResponseLimitError } from "@maple/query-engine/execution"

// `rowBytes` is the native client's per-row ceiling (16 MiB unless a caller
// sets one). Raw SQL caps total bytes at 5 MB, so only a trusted query can
// reach it; it keeps the `bytes` kind but must not be described as the total.
export const responseLimitError = (kind: "rows" | "bytes" | "rowBytes", limit: number) =>
	new WarehouseResponseLimitError({
		kind: kind === "rows" ? "rows" : "bytes",
		message:
			kind === "rowBytes"
				? `A single result row exceeded ${limit} encoded bytes`
				: `Raw SQL results may contain at most ${limit} ${kind === "rows" ? "rows" : "encoded bytes"}`,
	})
