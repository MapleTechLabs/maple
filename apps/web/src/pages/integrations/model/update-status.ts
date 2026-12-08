import type { Model, Statuses } from "./model"

/** The reads the page makes for this viewer: data sources only behind their flag. */
export const statusNamesOf = (model: Pick<Model, "hasDataSources">): ReadonlyArray<keyof Statuses> =>
	model.hasDataSources ? [...STATUS_NAMES, "dataSources"] : STATUS_NAMES

/** Every always-on status read; `dataSources` waits on its flag (`statusNamesOf`). */
export const STATUS_NAMES: ReadonlyArray<keyof Statuses> = [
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
]
