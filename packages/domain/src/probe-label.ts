import { Number as Num } from "effect"

// Shared by deployment labels in HTTP requests and the exact pair embedded in
// a report credential. "~" must remain outside the alphabet.
export const probeLabelLimit = 128
const label = String.raw`[a-zA-Z0-9_][\w./:@-]{0,${Num.decrement(probeLabelLimit)}}`
export const probeLabelPattern = new RegExp(`^${label}$`, "u")
export const probeReportScopeSource = `probe_reports~${label}~${label}:write`
