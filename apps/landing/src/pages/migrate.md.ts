/**
 * `/migrate.md`: the guide a coding agent follows to move an organization from its current
 * observability tools to Maple. It comes with `/migrate/spec.md` and `/migrate/scripts/*`.
 */
import type { APIRoute } from "astro"
import guide from "../../../../skills/maple-migrate/SKILL.md?raw"
import { markdown } from "../lib/page-markdown"

export const GET: APIRoute = () => markdown(guide)
