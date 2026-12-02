import { Schema } from "effect"

export const StatusName = Schema.Literals([
	"cloudflare",
	"railway",
	"vercel",
	"planetscale",
	"planetscaleDatabases",
	"gcp",
	"aws",
	"supabase",
	"linear",
	"github",
	"searchConsole",
	"fleet",
	"chat",
	"scrapeTargets",
	"dataSources",
])

export type StatusName = typeof StatusName.Type
