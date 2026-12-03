import { AppRoute, hrefOf } from "../../../../route/index"

// The Supabase pages' panel header link, row skeleton and load states.

/** Where a project's Metrics and Logs switches live. */
export const MANAGE_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "supabase" } }))
