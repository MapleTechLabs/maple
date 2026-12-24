/** `/migrate/scripts/*.mjs`: the runner, its adapters and the template for new ones, as they are in the repo. */
import type { APIRoute } from "astro"
import { Array as Arr, Record as Rec } from "effect"
import template from "../../../../../../skills/maple-migrate/scripts/adapters/TEMPLATE.mjs?raw"
import datadog from "../../../../../../skills/maple-migrate/scripts/adapters/datadog.mjs?raw"
import posthog from "../../../../../../skills/maple-migrate/scripts/adapters/posthog.mjs?raw"
import sentry from "../../../../../../skills/maple-migrate/scripts/adapters/sentry.mjs?raw"
import signoz from "../../../../../../skills/maple-migrate/scripts/adapters/signoz.mjs?raw"
import run from "../../../../../../skills/maple-migrate/scripts/run.mjs?raw"

const SCRIPTS = {
	run,
	"adapters/TEMPLATE": template,
	"adapters/datadog": datadog,
	"adapters/posthog": posthog,
	"adapters/sentry": sentry,
	"adapters/signoz": signoz,
}

export const getStaticPaths = () =>
	Arr.map(Rec.toEntries(SCRIPTS), ([script, source]) => ({ params: { script }, props: { source } }))

export const GET: APIRoute<{ readonly source: string }> = ({ props }) =>
	new Response(props.source, { headers: { "Content-Type": "text/javascript; charset=utf-8" } })
