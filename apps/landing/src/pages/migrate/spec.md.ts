/** `/migrate/spec.md`: how to write a migration adapter for a tool Maple has none for. */
import type { APIRoute } from "astro"
import { migrationSpecMarkdown } from "../../lib/migration-spec"
import { markdown } from "../../lib/page-markdown"

export const GET: APIRoute = () => markdown(migrationSpecMarkdown())
