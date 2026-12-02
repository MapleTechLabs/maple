import { Array as Arr, String as Str } from "effect"
/**
 * The catalogue of dev-only lab surfaces under `/lab`.
 *
 * Two families live here: **labs** are visual galleries that render a component
 * family over fixture data (widgets, provenance nodes, trace views), **benches**
 * are synthetic perf harnesses. Each has a lazy module in `entries/`, so none of
 * them reaches the startup bundle.
 *
 * `registry.test.ts` asserts this list and `entries/` agree, so adding an entry
 * module without a line here fails the test rather than silently missing from
 * the `/lab` index page.
 */
export const LAB_ROOT = "/lab"

export type LabPath = `${typeof LAB_ROOT}/${string}`

export interface LabEntry {
	path: LabPath
	title: string
	description: string
	/** Gallery of a component family (`lab`) or a perf harness (`bench`). */
	kind: "lab" | "bench"
	/**
	 * `none`: renders from fixtures with no API and no session, so the auth gate
	 * lets it through. `required`: reads real org data and goes through sign-in.
	 */
	session: "none" | "required"
}

export const LAB_ENTRIES: ReadonlyArray<LabEntry> = [
	{
		path: "/lab/infra-vercel-project",
		title: "Infra Vercel project",
		description:
			"One Vercel project (Effect UI) inside the real shell over fixture reads: every tab (traffic, functions, builds, real users, AI Gateway), each section loaded, empty, failing and with its drain off, a breakdown narrowed by status or a row, a route picked, an unknown project, a custom range, charts or reads loading, the status failing and loading (`?item=`); `data=worst` gives the project a long name.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-vercel",
		title: "Infra Vercel",
		description:
			"The Vercel list (Effect UI) inside the real shell over fixture projects: loaded, scoped to a health, searched, searched empty, traces only, panels failing or empty, a custom range, no data yet, charts or reads loading, projects failing or loading, not connected, the status failing and loading (`?item=`); `data=worst` gives the team and projects long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-railway",
		title: "Infra Railway",
		description:
			"The Railway list (Effect UI) inside the real shell over fixture services: loaded, searched, filtered empty, a custom range, the token rejected, a sync failing or pending, uniform limits, empty and syncing, not connected, loading and failing (`?item=`); `data=worst` lists long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-railway-service",
		title: "Infra Railway service",
		description:
			"One Railway service (Effect UI) inside the real shell over fixture rows and buckets: loaded, untraced, traces loading, no row yet, no limits, unnamed, no buckets, the series failing, a custom range, charts loading and loading (`?item=`); `data=worst` gives it long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-supabase",
		title: "Infra Supabase",
		description:
			"The Supabase list (Effect UI) inside the real shell over fixture projects: loaded, revoked, panels loading or failing, no logs, quiet, an orphaned project, a custom range, no projects, not connected or configured, metrics loading or failing, loading and failing (`?item=`); `data=worst` gives the projects long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-supabase-project",
		title: "Infra Supabase project",
		description:
			"One Supabase project (Effect UI) inside the real shell over fixture reads: loaded, saturated, quiet, logs or metrics off, no metrics, slowest queries failing, panels or metrics failing, an unknown project, a custom range, charts loading, reads loading, the status failing and loading (`?item=`); `data=worst` gives it long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-planetscale-database",
		title: "Infra PlanetScale database",
		description:
			"One PlanetScale database (Effect UI) inside the real shell over fixture reads: loaded, one or two branches picked, filtered, an unknown or quiet branch, never collected, revoked, metrics failing, the reads failing, Query Insights off, quiet, an unknown database, a custom range, charts or reads loading, not connected and loading (`?item=`); `data=worst` gives it a dozen long branch names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-overview",
		title: "Infra overview",
		description:
			"The `/infra` overview (Effect UI) inside the real shell: a seven-source fleet, loaded, loading, partly loaded, all clear, one source failing or unreadable, every source failing for one reason, nothing reporting, the probe pending or failing, a custom range and the install modal (`?item=`); `data=worst` adds a long host finding.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-hosts",
		title: "Infra hosts",
		description:
			"The hosts list (Effect UI) inside the real shell over fixture hosts: loaded, scoped to saturated, searched, filtered empty, a custom range, the setup empty state, loading and failing (`?item=`); `data=worst` lists the worst-case hosts.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-k8s-nodes",
		title: "Infra Kubernetes nodes",
		description:
			"The Kubernetes nodes list (Effect UI) inside the real shell over fixture nodes: loaded, scoped to ended, searched, filtered, searched and scoped empty, filtered to none, the facets failing, a custom range, the setup empty state, loading and failing (`?item=`); `data=worst` lists long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-k8s-node",
		title: "Infra Kubernetes node",
		description:
			"One Kubernetes node (Effect UI) inside the real shell: loaded, without kubelet or runtime, no data, the summary, pods or series failing, pods loading, a custom range and loading (`?item=`); `data=worst` gives it long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-k8s-pods",
		title: "Infra Kubernetes pods",
		description:
			"The Kubernetes pods list (Effect UI) inside the real shell over fixture pods: loaded, a pod peeked (and its reads failing), the first of many pages, filtered, searched, the Ended and an empty scope, filtered empty, nothing running, the summary or facets failing, a custom range, the setup empty state, loading and failing (`?item=`); `data=worst` lists long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-k8s-pod",
		title: "Infra Kubernetes pod",
		description:
			"One Kubernetes pod (Effect UI) inside the real shell: loaded with a restarted container, without a namespace, quiet containers, restarts unreported or failing, no data, the summary or series failing, a custom range and loading (`?item=`); `data=worst` gives it long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-k8s-workloads",
		title: "Infra Kubernetes workloads",
		description:
			"The Kubernetes workloads list (Effect UI) inside the real shell over fixture workloads: loaded, StatefulSets and Jobs, scoped, searched, filtered, filtered empty or to none, the facets failing, an empty kind in a reporting cluster, the presence probe pending, the setup empty state, a custom range, loading and failing (`?item=`); `data=worst` lists long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-k8s-workload",
		title: "Infra Kubernetes workload",
		description:
			"One Kubernetes workload (Effect UI) inside the real shell: a Deployment and a StatefulSet, without a namespace or CPU usage, no data, the summary, pods or series failing, pods loading, a custom range and loading (`?item=`); `data=worst` gives it long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-k8s-services",
		title: "Infra Kubernetes services",
		description:
			"The Kubernetes service lens (Effect UI) inside the real shell: a picked service with its verdict, strips, pods and node spread; nothing picked, no linked services, no workload, the service series, pods or CPU failing, no pods, the top of many, one node, the rail failing, a custom range and loading (`?item=`); `data=worst` gives it long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-containers",
		title: "Infra containers",
		description:
			"The containers list (Effect UI) inside the real shell over fixture containers: loaded, filtered, searched, the first of many pages, filtered and scoped empty, the summary or facets failing, a custom range, the setup empty state, loading and failing (`?item=`); `data=worst` lists long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-container",
		title: "Infra container",
		description:
			"One container (Effect UI) inside the real shell over fixture stats and series: loaded, scoped to a host, quiet (with and without a wider range on offer), the series failing or loading, loading and failing (`?item=`); `data=worst` gives it long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/infra-host",
		title: "Infra host",
		description:
			"One host (Effect UI) inside the real shell over fixture stats and five metric strips: loaded, quiet (with and without a wider range on offer), some strips failing or loading, a host with no cloud, loading and failing (`?item=`); `data=worst` gives it long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/cloudflare-list",
		title: "Cloudflare list",
		description:
			"The Cloudflare list (Effect UI) inside the real shell over a copy of production data, one state per `?item=`: zones, Workers and queues, scopes and searches, three accounts (all and one), each ingest phase, the connect on-ramp, missing scopes, loading and a failed status.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/cloudflare-worker",
		title: "Cloudflare Worker",
		description:
			"One Cloudflare Worker (Effect UI) inside the real shell over a copy of production data, one state per `?item=`: traced and untraced, the trace gap, Durable Objects, two accounts, an unknown Worker, loading, a failed detail and charts still loading.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/cloudflare-zone",
		title: "Cloudflare zone",
		description:
			"One Cloudflare zone (Effect UI) inside the real shell over a copy of production data, one state per `?item=`: traffic with its breakdown, DNS and security tabs, filters and a path search, a custom range, loading, failed detail, DNS and breakdown reads, and charts still loading.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/uptime",
		title: "Uptime monitor",
		description:
			"The uptime monitor page (Effect UI) inside the real shell over checks shaped like production: HTTP over 1h, 24h and 7d, down with its incident, paused, TCP, a heartbeat, a certificate near expiry, the failed checks, failed stats and charts, no checks, a member without the right, loading and an unknown monitor (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/heartbeat",
		title: "Heartbeat monitor",
		description:
			"A nightly job's heartbeat monitor page (Effect UI) with its Ping URL panel; its form is `/lab/uptime-form?item=heartbeat`.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/uptime-form",
		title: "Uptime monitor form",
		description:
			"The uptime monitor form (Effect UI) inside the real shell: new, ready, a test run passed or failed, TCP, DNS, a nightly cron heartbeat, the plan's allowance (billed, last, trial), a failed save, editing, and a member without the right (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/dashboard-templates",
		title: "Dashboard templates",
		description:
			"The template gallery (Effect UI) in the real shell, one state at a time, over the fixtures its parity test holds to the Foldkit baselines: loading, failed, readiness, a reader, the filters and search, a selection with its preview loading, answered and failed, the parameter form, creating, and the sheet below lg (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/dashboard-widget",
		title: "Dashboard widget editor",
		description:
			"The widget editor (Effect UI) in the real shell, one state at a time, over the fixtures its parity test holds to the Foldkit baselines: loading, missing, a chart for an editor and a reader, its preview answered and failed, dirty, the leave dialog, saving, Raw SQL, PromQL, and every display type (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/share-page",
		title: "Share page",
		description:
			"The public share page (Effect UI) over the fixtures its parity test holds to the Foldkit baselines: resolving, the six refusal cards, tiles loading, answered and failed, groups and a picked tab, the refresh cadence, a range, a single chart, embeds, an unembeddable framed link and the dark theme (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/dashboards-list",
		title: "Dashboards list",
		description:
			"The dashboards list (Effect UI) in the real shell, one state at a time, over the fixtures its parity test holds to the Foldkit baselines: rows, a reader, read-only, the snapshot and failure states, search, tags, favorites, sorts, the focused row and each dialog (`?item=`). Its row keys work: J / K / arrows move the focus, Enter opens, Escape clears.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/alerts-hub",
		title: "Alerts hub",
		description:
			"The alerts hub (Effect UI) inside the real shell: every section loading, failing, empty and populated, a member, an analyst, the Anomalies view, and each dialog (delete confirmations, the destination, silence and maintenance window forms), over the answers its parity baselines are drawn from (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/ingest-rules",
		title: "Ingest rules",
		description:
			"The ingest rule editor (Effect UI) inside the real shell: a saved rule's Impact panel (drop, sampling, redact, idle, a week) and a new rule's 24 hour estimate (`?item=`). The Ingestion tab's rule list is in /lab/settings-native-ingestion.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/traces",
		title: "Traces",
		description:
			"The `/traces` page (Effect UI) inside the real shell: loaded, loading, empty, never received, failed, filtered, the peek sheet and the advanced filter (`?item=`), over demo or worst-case fixtures (`?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/trace",
		title: "Trace",
		description:
			"One trace's page (Effect UI) inside the real shell: the Timeline, Waterfall and Flow tabs, a selected span's panel, loading, failed, not found and an invalid id (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/account",
		title: "Account",
		description:
			"The account page (Effect UI) inside the real shell: each tab loaded, a name edit, the delete, add-email, two-factor and passkey dialogs, a failed sessions read and email preferences (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/role-editor",
		title: "Role editor",
		description:
			"A role's editor (Effect UI) inside the real shell: a custom role with unsaved changes compared with Member, the built-in Engineer role read-only, a role nobody holds, a limited role and a limit just turned on (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/alert-rule",
		title: "Alert rule",
		description:
			"The alert rule page (Effect UI) inside the real shell: healthy, firing, held, disabled, grouped, a raw SQL rule's query time, the checks panel paged and filtered, a rail bucket, silenced, locked for an analyst, the History tab with times to acknowledge, and an anomaly rule (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/incident",
		title: "Incident",
		description:
			"The alert incident page (Effect UI) inside the real shell: open, acknowledged, asking before a resolve, resolved, locked for an analyst, silenced, escalating, paged, an anomaly's evidence and the managed kinds (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/slos",
		title: "SLOs",
		description:
			"The SLOs section (Effect UI) populated, empty, loading and failed (`?item=`); the SLO page is `/lab/slo`.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/slo",
		title: "SLO page",
		description:
			"The SLO page (Effect UI) inside the real shell: healthy, loading, burning, only the slow tier firing, a capped low target, holding, sparse, no data, out of budget with and without its incident, a failed status or history read, incidents unavailable, alerting off, a member without the right, the delete confirm and an unknown SLO (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/slo-form",
		title: "SLO form",
		description:
			"The SLO form (Effect UI) inside the real shell: new, a capped low target, invalid, editing, and a member without the right (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/escalation",
		title: "Escalation chains",
		description:
			"The Routing section's escalation chains (Effect UI) empty, populated, for a member and their delete confirm (`?item=`); a rule tier's chain picker is `/lab/rule-editor?item=edit-open`.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/ingest-rule",
		title: "Ingest rule editor",
		description:
			"The ingest rule editor (Effect UI) inside the real shell building a parse rule over fixture logs: JSON with severity, grok on access logs, and several steps (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/escalation-editor",
		title: "Escalation chain editor",
		description:
			"The escalation chain editor (Effect UI) inside the real shell: populated, new, picked, a step inserted, invalid, a refused save, asking to delete (in use and unused) or to leave, read-only, a long chain, paging someone whose role cannot respond, a failed read and a malformed id (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/schedule-form",
		title: "Schedule form",
		description:
			"The on-call schedule form (Effect UI) inside the real shell: new, covered, weeknight gaps, a rotation already under way, a saved schedule with an override, editing, a tried save, a refused save, and a member without the right (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/oncall",
		title: "On-call schedules",
		description:
			"The On-call section (Effect UI) empty and populated, the Inbox's who-is-on-call strip and a schedule's delete confirm (`?item=`); a schedule's page is `/lab/schedule`, its form `/lab/schedule-form`.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/schedule",
		title: "On-call schedule page",
		description:
			"The on-call schedule page (Effect UI) inside the real shell: loaded, loading, a DST week, a participant who left, nobody on call, four weeks, failed shift and override reads, the override dialog and its missing-person error, the delete confirm, the calendar feed on, just made and asking to replace, a member without the right, and an unknown schedule (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/maintenance",
		title: "Maintenance windows",
		description:
			"Maintenance windows (Effect UI): the section populated and empty, the window dialog new and editing, a delete, and the Silences section unfiltered and filtered to one window (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/anomaly-alerts",
		title: "Anomaly alerts",
		description:
			"The Overview's alert banner with open anomalies. The Inbox's Anomalies view is `/lab/alerts-hub?item=inbox-anomalies`, anomaly rules in the editor `/lab/rule-editor?item=anomaly-new|edit-anomaly-scoped|edit-anomaly-default`, an anomaly rule's incident `/lab/incident` and its rule page `/lab/alert-rule?item=anomaly`.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/ai-credits",
		title: "AI credits",
		description:
			"The AI credits page under Settings › Billing: spend by feature and model, and code review by repository and pull request (`?item=` code-review, chat, empty, loading, error).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/gcp",
		title: "Google Cloud log filter",
		description:
			"The Google Cloud configuration's Log filter for a new connection and an existing sink, with what each choice asks the setup script for.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/gcp-connect",
		title: "Google Cloud connect",
		description:
			"Every step and run state of the Google Cloud connect dialog over fixture connectors, no API needed.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/gcp-connections",
		title: "Google Cloud connections",
		description:
			"A Google Cloud connection in each state, healthy to failing, over fixture connectors, no API needed.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/cost",
		title: "Cloud cost",
		description:
			"The Cost page (Effect UI) inside the real shell over synthetic cost: populated, filtered, every source status, the on-ramp, the first-sync wait, an empty window, failing and loading, each add-source step, the remove and link dialogs, a member's locked page (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/code-review-analytics",
		title: "Code Review analytics",
		description:
			"The Review & CI Analytics tab (Effect UI) inside the real shell over fixture reviews: loaded, filtered by repository and author, a custom range, empty, filtered empty, loading, failing, and the GitHub status failing (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/code-review-ci",
		title: "Code Review CI",
		description:
			"The Review & CI CI tab (Effect UI) inside the real shell over fixture runs: loaded with failing workflows, filtered by workflow, branch and result, a second runs page and its failure, the runs failing or filtered empty, the on-ramp without CI traces, empty, filtered empty, loading and failing (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/code-review-issues",
		title: "Code Review issues",
		description:
			"The Review & CI Issues tab (Effect UI) inside the real shell over fixture findings: loaded, every filter, more to load, capped, a review open in the sheet, empty, filtered empty, loading and failing (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/code-review-pull-requests",
		title: "Code Review pull requests",
		description:
			"The Review & CI Pull requests tab (Effect UI) inside the real shell over fixture reviews: every outcome (polling while one is queued or running), settled, sorted, every filter, more to load, capped, the AI card notice, a review open in the sheet, empty, filtered empty, loading and failing (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/cost-budgets",
		title: "Cloud cost budgets",
		description:
			"The Budgets list (Effect UI) inside the real shell over fixture budgets: on track, over, off, empty, failing, loading, a member's locked list, before the session answers, a save in flight and the delete dialog (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/cost-budget-form",
		title: "Cloud cost budget form",
		description:
			"The budget editor (Effect UI) inside the real shell over fixture budgets: new, prefilled from a slice of spend, editing, invalid, one currency, waiting for and failing to read the options, saving, a refused save, a member without the right, and the edit's loading, failed and missing reads (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/integration-features",
		title: "Integration features",
		description:
			"The Supabase and GitHub cards with their feature switches, over fixture statuses, no API needed.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/vercel",
		title: "Vercel integration",
		description:
			"Integrations → Vercel not connected, the connect steps, and a connected team healthy, with a broken drain and with a rejected token, over fixtures.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/dashboard-view",
		title: "Dashboard view",
		description:
			"One dashboard (Effect UI) in the real shell, one state at a time, over the fixtures its parity test holds to the Foldkit baselines: loading, the snapshot and failure states, a blank board, tiles loading, answered and failed, groups and tabs, edit mode, variables, the import notice, each menu and dialog (Share, tags, picker) and a reader's view (`?item=`). Grips, keys and menus work; writes land nowhere.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/ios-app-prompt",
		title: "iPhone app prompt",
		description:
			"The sidebar's card that points a signed-in user at the iPhone app: App Store badge, a QR code on desktop, and a dismiss that sticks per user.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/trial-banners",
		title: "Trial banners",
		description:
			"The no-card trial's banners over fixtures: signals at their cap, the last days, a cap coming up, and the trial ended.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/analytics-search",
		title: "Web analytics: Search",
		description:
			"The Search tab (Effect UI) over a young site's Search Console data; sorting and the tiles work. Conversions, loading, an empty window, failing (all reads, or some), importing, revoked, no property and not connected too, and the Overview tab's pointer to Search. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/fleet",
		title: "Fleet",
		description:
			"The Fleet card from the connect form to a rejected token, an admin-role token and the read-only view, over fixtures, no API needed.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/search-console",
		title: "Google Search Console",
		description:
			"The Google Search Console card from connect to revoked, the connecting states included, over fixtures, no API needed.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/planetscale",
		title: "PlanetScale",
		description:
			"The PlanetScale list (Effect UI) inside the real shell over fixture databases: loaded, stats loading or failing, never collected, revoked, metrics failing, a stale or failing inventory, a custom range, no databases, not connected, the inventory loading or failing, loading and failing (`?item=`); `data=worst` gives the databases long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/gcp-infra",
		title: "Google Cloud infrastructure",
		description:
			"The Google Cloud list (Effect UI) inside the real shell over fixtures that reproduce the Paper artboards, one state per `?item=`: three projects, problems first, every view, filters, the resource inventory, each connection state, loading and failed reads.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/gcp-workload",
		title: "Google Cloud workload",
		description:
			"One Google Cloud workload (Effect UI) inside the real shell over fixture series, one state per `?item=`: a Cloud Run 5xx burst at peak instances (traced and not), a Cloud SQL instance with its statements and the query peek, failed and empty reads, charts loading and a custom range.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/onboarding",
		title: "Onboarding",
		description:
			"The quick-start screen (Effect UI) over fake requests, one step at a time (`?step=org|region|plan|stack|connect|live|team`, `&agent=` for the connect step's agent run, `&data=arriving`). No account changes.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/onboarding-screens",
		title: "Onboarding screens",
		description:
			"The onboarding screens the root draws outside the shell (Effect UI) over fake requests, one at a time (`?item=`): unsubscribe, MCP and CLI consent (self-hosted and with the Clerk switcher), Clerk sign-in and sign-up, and the wrong-region notice.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/onboarding-checklist",
		title: "Onboarding checklist",
		description:
			"The top bar's credits pill and its checklist panel in progress, claimable and claimed, over fixtures.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/anomaly",
		title: "Anomaly",
		description:
			"The anomaly page (Effect UI) inside the real shell, one state at a time (`?item=`): open, linked, an error spike, resolved, stale, both dialogs, loading, failed and not found, over demo or worst-case fixtures (`?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/overview",
		title: "Overview",
		description:
			"The engineers' Overview (Effect UI) inside the real shell, one state at a time (`?item=`): loaded, all clear, many rules firing, alerts unavailable, sampled, the setup card waiting and celebrating, failures, never received and loading.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/mcp",
		title: "MCP",
		description:
			"The MCP page (Effect UI) beside the settings nav, one state at a time (`?item=`): loaded, loading, failed, empty, the revoke confirm, the create-key dialog and a created key in the snippets.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/investigations",
		title: "Investigations",
		description:
			"The `/investigations` list (Effect UI) inside the real shell, one state at a time (`?item=`): loaded, history, the first run with and without traces, the card gate, an analyst, the paused triage budget, more pages, a filtered empty, loading and failed, over demo or worst-case fixtures (`?data=worst`). The list keys work on the loaded states.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/recommendation",
		title: "Recommendation",
		description:
			"The recommendation page, the first Effect UI page, inside the real shell, one state at a time (`?item=`) over demo or worst-case fixtures (`?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/sign-in",
		title: "Sign-in",
		description:
			"The self-hosted sign-in form (Effect UI) over a fake login that never answers, accepts, rejects or cannot reach the server (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/log",
		title: "Log",
		description:
			"One log's page (Effect UI) inside the real shell: loaded, loading, failed, aged out and an unreadable link (`?item=`), over demo or worst-case fixtures (`?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/logs-list",
		title: "Logs",
		description:
			"The `/logs` page (Effect UI) inside the real shell: loaded, loading, empty, never received, failed, filtered, the sheet, the advanced filter and the paused live tail (`?item=`), over demo or worst-case fixtures (`?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/empty-states",
		title: "Empty states",
		description:
			"Empty, load-more and inline-failure states one at a time (`?item=`), over static fixtures.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/loaders",
		title: "Chat loaders",
		description:
			"Every dot-matrix loader in the chat's pool, inline at both sizes it is used at, against real text.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/crash",
		title: "Crash page",
		description:
			"A button that crashes a real Foldkit program, so the crash page renders the way it does when the app dies.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/gcp-dashboard",
		title: "Google Cloud dashboard",
		description:
			"The Google Cloud template as a board: tabs, Project / Region / Workload filters over fixture series, and the variables dialog.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/widgets",
		title: "Widgets",
		description:
			"Every dashboard widget renderer over its bundled sample data: the fastest way to eyeball a chart change without a backend.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/nodes",
		title: "Provenance nodes",
		description: "Every provenance-canvas node and edge state, in the production renderer, at 1:1.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/timeline",
		title: "Trace timeline",
		description:
			"The trace view tabs over a synthetic trace with a wide dynamic range: a 2s root down to sub-millisecond spans that only resolve at deep zoom, with span event markers and the events panel.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/agent-session",
		title: "Agent session detail",
		description:
			"The session detail page (Effect UI) in the real shell over a fourteen-turn fixture that ends in a context-window failure: every view, the open span popover, the clean and capture-off sessions, and the loading, failed, too-large and not-found frames. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/verdict",
		title: "Investigation verdict",
		description:
			"The verdict card and the run-progress feed in every state: diagnosed, headline-less, running, stalled, pre-first-step, inconclusive, failed.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/investigation",
		title: "Investigation",
		description:
			"The investigation page over the diagnosed fixture, with one connected repository: the Fix in Claude Code button, its agent menu and the action sheet's handoff.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/filter-rail",
		title: "Filter rail",
		description:
			"The `/replays` page (Effect UI) over a day of facets: the rail's list, range and identity sections, to judge their density (`?item=rail|filtered`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/flow",
		title: "Trace flow",
		description:
			"One synthetic trace exercising every Flow view card variant: server, edge, HTTP client, db, cache hit/miss, messaging, orphan.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/service-map-3d",
		title: "Service map 3D",
		description:
			"Two 3D perspectives over one sample topology: Atlas groups infrastructure by namespace; Cascade follows dependency depth.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/service-map-tiles",
		title: "Service map tiles",
		description:
			"The service map as a landscape of hex tiles: touching tiles share a road, the rest go by rail. Deal the tiles and place them, or rearrange the automatic layout.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/agent-sessions",
		title: "Agent sessions list",
		description:
			"The `/agent-sessions` list (Effect UI) in the real shell over rows that break its lanes: a nameless session, an unidentified vendor, ms next to hours, no usage at all, both kinds of failure; a full page, empty, no traces, failed and loading. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/replays",
		title: "Session replays list",
		description:
			"The `/replays` list (Effect UI) over a day of mostly bots, bounces and idle tabs, with an errored bot and a live bounce that must not fold into a low-signal run; one state at a time (`?item=list|has-more|next-failed|filtered|empty|no-telemetry|loading|failed`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/replay",
		title: "Session replay",
		description:
			"The `/replays/$sessionId` studio (Effect UI) inside the shell on fixture reads: player, timeline and rail, and its entry states (`?item=studio|loading|failed|missing|unrecorded`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/users",
		title: "Users",
		description:
			"The `/users` directory (Effect UI) over a fixture week: an id-only user, a backend-only service account, a very long email, no requests; one state at a time (`?item=list|groups|one-group|filtered|filtered-empty|empty|no-telemetry|loading|failed`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/user",
		title: "User",
		description:
			"One user's page (Effect UI) over the fixture week: each tab, a namespace pick, the solo founder, an unindexed warehouse, not found, loading and failed (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/sources",
		title: "Sources",
		description:
			"The connect page (Effect UI) inside the real shell: the picker and its search, a push source's form, saving and token, a member without `sources:manage`, and each data integration's Connect, Choose data and Go live steps (`?item=`); the list is `/lab/sources-list`, one source `/lab/source-detail`.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/source-detail",
		title: "Source detail",
		description:
			"One source (Effect UI) inside the real shell: every tab of a push, default and integration source, paused, expired and refused sources, a member, roll and delete dialogs, retention loaded, failed and read-only, and the Cloudflare, Prometheus and AWS Connection tabs (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/sources-list",
		title: "Sources list",
		description:
			"The `/sources` list (Effect UI) inside the real shell: every group with volumes, a member without `sources:manage`, volumes loading and failed, one source, the empty state for an engineer and a member, a search and one that matches nothing, a Resume in flight, loading and a failed read (`?item=`, `?data=worst`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/integrations-hub",
		title: "Integrations hub",
		description:
			"The `/integrations` hub (Effect UI) inside the real shell: Linear, Prometheus and a data source connected, nothing connected, a member and the data sources flag off, a capability filter, a failing source under Needs attention, a failed status read, loading and partly loaded (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/integrations",
		title: "Integration detail",
		description:
			"One `/integrations?integration=` page (Effect UI) inside the real shell: every provider connected (Cloudflare, Prometheus, WarpStream, PlanetScale, Google Cloud, AWS, Railway, Supabase, Vercel, Linear, GitHub, Search Console, Fleet, chat), then failures: a failed AWS read, failing Google Cloud pushes, revoked Cloudflare access, failing PlanetScale webhooks, Fleet auth failing and GitHub discovery failing (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/agent-tools",
		title: "Agent tools",
		description:
			"The `/agent-sessions/tools` tab (Effect UI) in the real shell over a synthetic week: a dominant tool that never fails, one that fails half the time, a p95 thirty times its p50, and a tool that regresses through the back half; no tool calls, failed reads and loading. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/agent-tool",
		title: "Agent tool",
		description:
			"One `/agent-sessions/tools/$tool` page (Effect UI) and its error modal in the real shell, over the synthetic week's failure groups: loaded, errors failed, sessions failed, loading and failed. Pick one with ?item=; a row opens its group.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/agent-evals",
		title: "Agent evals",
		description:
			"The `/agent-sessions/evals` tab (Effect UI) in the real shell: four evaluators over a fixture week, none yet, loading and failed. Pick one with ?item=, and ?data=worst for thirty long-named evaluators.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/agent-evaluator",
		title: "Agent evaluator",
		description:
			"The faithfulness evaluator's page (Effect UI) in the real shell: regressing with eval errors, its failing scores, no scores in the window, loading and failed. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/mcp-servers",
		title: "MCP servers",
		description:
			"The MCP server list (Effect UI) in the real shell: two servers, none yet (the on-ramp), loading and failed. Pick one with ?item=, and ?data=worst for a long list of long names.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/mcp-server",
		title: "MCP server",
		description:
			"One MCP server's tools page (Effect UI) in the real shell: each chart metric, the clientInfo view, filtered to nothing, a quiet window, loading and failed. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/mcp-sessions",
		title: "MCP sessions",
		description:
			"One MCP server's sessions (Effect UI) in the real shell: listed, a server that names no user, a quiet window, loading and failed. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/mcp-session",
		title: "MCP session",
		description:
			"One MCP session (Effect UI) in the real shell: an issued session, a user session read in part, one not found in the window, loading and failed. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/mcp-tool",
		title: "MCP tool",
		description:
			"One MCP tool's page (Effect UI) in the real shell: the slowest and failed calls, a tool with no failures, loading and an error. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/logs",
		title: "Logs stream",
		description:
			"The `/logs` stream over a production-like fixture: access lines, slow queries, a payment outage with stack traces, JSON bodies. Toggles for wrap, density, search and pinned columns.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/code-review-repos",
		title: "Code review repositories",
		description:
			"The Review & CI Settings tab (Effect UI) inside the real shell over 246 fixture repositories: all of them, the reviewed ones, a search with no match (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/code-review-rules",
		title: "Code review rules",
		description:
			"The Review & CI Settings tab's review rules (Effect UI) inside the real shell as an engineer (automatic approval locked while off) and an admin see them, an engineer with approval saved on, and a private or public repository's rules over them (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/code-review-team",
		title: "Code review team",
		description:
			"The Code Review Team tab (Effect UI) inside the real shell over a month of a seven-person fixture team: KPIs, highlights, the activity calendar, the scorecard against the team median and the Ranked view, the on-ramp, loading and failing (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/service-api",
		title: "Service API tab",
		description:
			"The service page's API tab (Effect UI) over 12 hours of the ingest service: KPI strip, responses by status, the non-2xx breakdown and the endpoint table; one state at a time (`?item=table|endpoint|failed`): `endpoint` opens the POST /v1/traces drawer, `failed` fails the endpoints read.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/service-runtimes",
		title: "Service runtimes",
		description:
			"The service page (Effect UI) for fleet-api, a Google Cloud Run service with no Kubernetes workloads, over one hour, with a deploy that raised errors; one state at a time (`?item=overview|operations|dependencies|deploy`): `deploy` opens that deploy's drawer.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/service-profiles",
		title: "Service profiles",
		description:
			"The service page's Profiles tab (Effect UI) over one hour of checkout-api: the flame chart and the top functions from 31 hand-written stacks; one state at a time (`?item=loaded|empty|failed`): `empty` is a service that sent no profiles, `failed` a failed read.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/services",
		title: "Services",
		description:
			"The `/services` list (Effect UI) over fixture services: namespaces, deploys mid-rollout and with errors since, sampling, an unnamed service, alert and anomaly health; `&data=worst` is long names in many environments; one state at a time (`?item=list|releases|by-environment|unhealthy|health-gap|pinned|empty|never-received|loading|failed`). Its rows take the list keys.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/metrics",
		title: "Metrics",
		description:
			"The `/metrics` explorer (Effect UI) over a fixture catalog: every metric type, a metric on two services, one with no service; `&data=worst` is forty long names on long service names; one state at a time (`?item=grid|grid-paged|table|filtered|empty|never-received|loading|failed`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/metric-exemplars",
		title: "Metric exemplars",
		description:
			"The metric page (Effect UI) for a latency histogram over one hour with a slow dependency at 0:38, with its PromQL names and example query: exemplar dots on the p95 line and the Exemplars table (`?item=line`), the bucket heatmap whose cells narrow the table (`?item=distribution`), no exemplars (`?item=empty`), both reads failing (`?item=failed`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/service-map-runtimes",
		title: "Service map runtimes",
		description:
			"The service map (Effect UI) over a small fleet topology, in every state its parity test holds (?item=loaded, selected-service, selected-service-infrastructure, selected-database, namespaces, empty-absent, view-3d, view-tiles, ...).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/settings-native",
		title: "Settings (Effect UI), General",
		description:
			"The Effect UI /settings page on its General tab inside the real shell (`?item=`): an admin, a member, an unsaved name and the delete confirm.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/settings-native-keys",
		title: "Settings (Effect UI), Keys",
		description:
			"The Effect UI /settings page on its Keys tab inside the real shell (`?item=`): an admin, a member, syncing, sync failed, the revoke, roll and create dialogs.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/settings-native-members",
		title: "Settings (Effect UI), Members",
		description:
			"The Effect UI /settings page on its Members tab inside the real shell (`?item=`): an admin, a member, the make-admin confirm strip and the invite dialog.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/settings-native-roles",
		title: "Settings (Effect UI), Roles",
		description:
			"The Effect UI /settings page on its Roles tab inside the real shell (`?item=`): an admin, a member, the create dialog and deleting a role people hold.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/settings-native-audit-log",
		title: "Settings (Effect UI), Audit log",
		description:
			"The Effect UI /settings page on its Audit log tab inside the real shell (`?item=`): entries, one expanded, none yet, loading and failing.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/settings-native-billing",
		title: "Settings (Effect UI), Billing",
		description:
			"The Effect UI /settings page on its Billing tab inside the real shell (`?item=`): a standalone org, a billing org paying for others, a member org and a trial.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/settings-native-automation",
		title: "Settings (Effect UI), Automation",
		description:
			"The Effect UI /settings page on its Automation tab inside the real shell (`?item=`): the escalation policy and grouping rules as an admin, as a member, with no rules, and loading.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/settings-native-retention",
		title: "Settings (Effect UI), Retention",
		description:
			"The Effect UI /settings page on its Retention tab inside the real shell (`?item=`): the stored periods, a longer one picked and unsaved, a member, and the org's own warehouse.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/settings-native-sso",
		title: "Settings (Effect UI), SSO & SCIM",
		description:
			"The Effect UI /settings page on its SSO & SCIM tab inside the real shell (`?item=`): fully set up, no add-on, empty, a pending domain, OIDC, a member, the enforce confirm and the one-time SCIM token.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/settings-native-ingestion",
		title: "Settings (Effect UI), Ingestion",
		description:
			"The Effect UI /settings page on its Ingestion tab inside the real shell (`?item=`): keys, recommendations, mappings and rules as an admin, as a member, with no rules, and loading.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/settings-native-domains",
		title: "Settings (Effect UI), Domains",
		description:
			"The Effect UI /settings page on its Verified domains tab inside the real shell (`?item=`): domains in each enrollment mode, none yet, and the verify dialog's code step.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/aws-connection",
		title: "AWS connection",
		description:
			"AWS's connected card (Effect UI) inside the real shell around its modules (Cost, audit log, security): offered and granted, waiting for the stack update, the stack's setup, every stream condition, a refused first delivery, removed stacks, no account and a failed read (`?item=`). The connect flow's steps are on `/lab/sources`.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/aws-resource",
		title: "AWS resource",
		description:
			"One AWS resource (Effect UI) inside the real shell over fixture series, one state per `?item=`: every kind, traced, untraced and a failed traced read, the console link with and without an account, no region, no data, an unknown kind, loading, failing and charts still loading.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/aws",
		title: "AWS infrastructure",
		description:
			"The AWS list (Effect UI) inside the real shell over fixture accounts and resources, one state per `?item=`: every kind tab, a band scope, a region, a search, untraced rows, a failed kind, loading and failing reads, and each connection empty state (no account, unavailable, metrics off, waiting).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-code",
		title: "Security code audit",
		description:
			"Security > Code security audit (Effect UI) inside the real shell: Overview, Findings and Runs over the answers their parity baselines are drawn from, Add target and its errors, Spend & models, not enabled, empty and an engineer's refused findings (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-finding",
		title: "Security finding",
		description:
			"Security > Code security audit > one finding (Effect UI) inside the real shell: a confirmed critical, its triage refused without a reason, an engineer's refusal and a lead still to validate (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-run",
		title: "Security run",
		description:
			"Security > Code security audit > one run (Effect UI) inside the real shell: live, stopped at the spend limit, failed, cancelled, a deep run stopped for several reasons and a deep run still hunting (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-audit-log",
		title: "Security audit log",
		description:
			"Security > Audit log (Effect UI) inside the real shell, over the answers its parity baselines are drawn from: every platform's events with their sources, an open event, none yet, filters that match nothing, an engineer's refusal, a failed read and a filtered list (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-detection-form",
		title: "Security detection editor",
		description:
			"Security > Detections > New detection (Effect UI) inside the real shell, over the answers its parity baselines are drawn from: a blank detection, one from a template, an edit and a save the API refused (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-cloud",
		title: "Security cloud",
		description:
			"Security > Cloud (Effect UI) inside the real shell, over the answers its parity baselines are drawn from: AWS, Google Cloud and both, every setup and service state, all clear, a failed read and a finding of each cloud (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-detections",
		title: "Security detections",
		description:
			"Security > Detections (Effect UI) inside the real shell, over the answers its parity baselines are drawn from: five detections, none yet (the templates), an engineer's refusal and a failed read (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-devices",
		title: "Security devices",
		description:
			"Security > Devices (Effect UI) inside the real shell over Fleet fixtures: a Premium and a Free fleet, two sources, not connected, first sync, token rejected, sync error, all clear (and stale), forbidden, error and loading. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-telemetry",
		title: "Security telemetry",
		description:
			"Security > Exposure and Runtimes (Effect UI) inside the real shell, over the answers their parity baselines are drawn from: a week of scanner traffic, no scanner traffic and the runtimes table (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-dependencies",
		title: "Security dependencies",
		description:
			"Security > Dependencies (Effect UI) inside the real shell, over the answers its parity baselines are drawn from: the matrix, a finding's sheet, one repository, the advisories and repositories tabs, 300 repositories, clean, never scanned, no GitHub, a failed read and loading (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-findings",
		title: "Security findings",
		description:
			"Security > All findings (Effect UI) over fixtures: every source ranked together, a partial read (Cloud unavailable, Devices not connected), all clear, a filter that matches nothing, not enabled, forbidden, error and loading. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-compliance",
		title: "Security compliance",
		description:
			"Security > Compliance (Effect UI) over fixtures: SOC 2 readiness with failing, passing, no-evidence and outside-Maple controls, a partial read (Cloud unavailable), CIS AWS with earlier versions only, nothing connected, not enabled, forbidden, error and loading. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/security-repo-scan",
		title: "Security repository scans",
		description:
			"Security > Secrets and Infrastructure as code (Effect UI) over fixtures: populated, all clean, partial history, no sandbox, never scanned and a failed scan, not connected, not enabled, forbidden, error and loading. Pick one with ?item=<secret|misconfiguration>-<state>.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/product-analytics",
		title: "Product analytics",
		description:
			"The Events, Funnels and Paths tabs (Effect UI) over fixture events: populated, empty, loading, a new funnel's suggestions, a failed funnel, a breakdown by a user property, bars and drop-off views, and a paths anchor. Pick one with ?item=.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/errors",
		title: "Errors list",
		description:
			"The `/errors` list (Effect UI) in the real shell, one state at a time: loaded rows with a surging critical, an open incident, a diagnosed investigation, comments and PRs; loading, failed, empty, no traces yet, filtered and search empties, load more and its failure, a selection with the bulk bar, and a row's status picker open (`?item=`, `&data=worst` for long names and huge counts).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/errors-analyst",
		title: "Errors list (analyst)",
		description:
			"The `/errors` list as an analyst reads it, in the analyst's shell: no checkbox, picker or bulk bar (`?item=` as on /lab/errors).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/error-issue",
		title: "Error issue",
		description:
			"The error issue page (Effect UI) in the real shell over one surging, regressed high-severity TypeError, one state at a time (?item=loaded|occurrences|activity|grouping|grouping-long|stack-resolved|stack-partial|stack-missing-map|no-context|alert-kind|merged|held|pull-request|verification|investigation|anomalies|attach-dialog|severity-confirm|loaded-analyst|activity-analyst|loading|failed|not-found).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/alerts",
		title: "Alerts",
		description:
			"The `/alerts` Inbox, Rules and Routing sections (Effect UI) over one fixture org, as an admin, a member or an analyst, who gets no Acknowledge, and the Anomalies view (`?item=`); every hub state is `/lab/alerts-hub`, the incident page `/lab/incident`.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/worst-case",
		title: "Worst case",
		description:
			"Existing components over worst-case fixture data (long names, extreme numbers, unbroken URLs, 8KB messages) behind a Demo data / Worst case toggle, for before and after screenshots.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/status-pages",
		title: "Status pages",
		description:
			"The status page editor (Effect UI) in the real shell, one state at a time (?item=<state>): the live page, the published screen, incidents and maintenance with their sheet and dialogs, and every Settings section, for an admin, a member, an engineer or an analyst. The states are `EDITOR_STATES` in `native/pages/status-pages/editor-states.ts`.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/status-pages-list",
		title: "Status pages list",
		description:
			"The status pages list (Effect UI) in the real shell, one state at a time (?item=pages|pages-member|favicons|empty|empty-member|no-org-key|delete-open|delete-pending|loading|failed).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/status-page-new",
		title: "New status page",
		description:
			"The new status page builder (Effect UI) in the real shell, one state at a time (?item=choose|choose-member|agent|loading|failed|seeded|many|no-monitors|member|named|bad-slug|bad-domain|row-open|add-sheet|publishing|slug-taken).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/status-page-view",
		title: "Status page preview",
		description:
			"The status page viewer (Effect UI): the page full screen in its sandboxed frame as members read it, one state at a time (?item=public|password|internal|all-clear|outage|maintenance|mobile|auto-light|auto-dark|loading|bad-id|not-found|failed).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/status-page-settings",
		title: "Status page settings",
		description:
			"The status page editor (Effect UI): Basic settings with Who can view under the custom domain, and Appearance with logo and favicon uploads and colour pickers (?item=public|password|set-password|internal|member|domain-pending|appearance|appearance-dark|appearance-empty).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/condition-builder",
		title: "Condition builder",
		description:
			"The query panel's where clause as field, operator and value rows: empty, populated, a clause the rows can't show, and text mode.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/rule-editor",
		title: "Rule editor",
		description:
			"The alert rule editor (Effect UI) inside the real shell: a saved two-tier rule (closed and every card open, its chain picker), changed with its before and after, a new rule (templates, blank, a template, a service, a chart prefill), anomaly rules (new, scoped, the protected default), raw SQL timed too slow, a blocked save, saving, a dry run, a failed or loading preview, failed chains, an analyst, and a sync that failed or a rule this build cannot read (`?item=`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/time-range",
		title: "Time range picker",
		description:
			"The header time range picker over local state, with the timezone selector and a strip of timestamps that re-render in the chosen zone.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/kit/buttons",
		title: "Kit: buttons",
		description:
			"Every @maple/ui button variant and size, icon buttons, toggles, toggle groups, copy and refresh buttons, filter chips, badges, status dots, kbd and inline code.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/kit/forms",
		title: "Kit: forms",
		description:
			"Inputs in every size and state, textarea, input group, field with description and error, checkbox, radio, switch, native select, closed pickers and the OTP field.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/kit/overlays",
		title: "Kit: overlays",
		description:
			"One @maple/ui overlay rendered open per ?item= (dialog, sheet, menus, popovers, pickers, command palette, each toast type).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/kit/display",
		title: "Kit: display",
		description:
			"Cards, panels, alerts, empty states, items, list rows, key values, meters, stat figures, skeletons, tables, tabs and separators.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/kit/content",
		title: "Kit: content",
		description:
			"Page header, eyebrow, breadcrumb, avatar, spinner, marker, message, bubble, trace, truncation, setting rows, scroll area and calendar.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/kit/navigation",
		title: "Kit: navigation",
		description:
			"The sidebar expanded and collapsed with groups, badges and sub menus, resizable panels and the navigation menu.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/analyst-home",
		title: "Analyst overview",
		description:
			"The Overview an analyst gets (Effect UI), in the analyst's shell: nothing wrong, incidents open and checks failing, an SLO without data, nothing set up, loading and one read failing (`?item=clear|attention|no-data|empty|loading|failed`).",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/shell",
		title: "Shell states",
		description:
			"The real sidebar with foldable groups and the on-call pill's three states, and a right sheet held in ?sheet= with a demo form.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/promql-widget",
		title: "PromQL widget",
		description:
			"The widget editor over a PromQL line chart with fixture series and discovery; ?state=error shows a parse error, ?state=metrics and ?state=values the autocomplete.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/promql-hints",
		title: "PromQL hints",
		description:
			"PromQL warnings on dashboard tiles (an empty tile with the nearest-name hint, a header warning beside data); a metric's PromQL names and example query are on `/lab/metric-exemplars`.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/query-builder",
		title: "Query builder",
		description: "MVP query builder against real warehouse data for the signed-in org.",
		kind: "lab",
		session: "required",
	},
	{
		path: "/lab/bench/service-map",
		title: "Service map",
		description:
			"Synthetic topology at configurable size (?services=&edges=&rps=&seed=&groups=) with a window.__smBench FPS harness.",
		kind: "bench",
		session: "none",
	},
	{
		path: "/lab/bench/service-detail",
		title: "Service detail charts",
		description: "The service-detail MetricsGrid with synthetic rows.",
		kind: "bench",
		session: "none",
	},
	{
		path: "/lab/bench/service-detail-markers",
		title: "Service detail markers",
		description: "The service-detail MetricsGrid with deploy markers; hover a label for its commit card.",
		kind: "bench",
		session: "none",
	},
	{
		path: "/lab/bench/infra",
		title: "Infra charts",
		description: "Host and k8s detail ChartViews on one page with synthetic rows.",
		kind: "bench",
		session: "none",
	},
	{
		path: "/lab/bench/agent-transcript",
		title: "Agent transcript",
		description:
			"The session Transcript view over a synthetic session of `?turns=` turns (default 40) whose tool results run to hundreds of kilobytes: row mount cost and scroll perf, via window.__transcriptBench.",
		kind: "bench",
		session: "none",
	},
	{
		path: "/lab/bench/dashboard-grid",
		title: "Dashboard grid",
		description:
			"The native dashboard view in edit mode over a `?n=`-widget board (default 50): drag, resize, keyboard rearranging and mount timing via window.__dashboardGridBench.",
		kind: "bench",
		session: "none",
	},
	{
		path: "/lab/bench/logs",
		title: "Logs table",
		description: "The real LogsTableView over 2,000 synthetic rows × 12 chips: hover and scroll perf.",
		kind: "bench",
		session: "none",
	},
	{
		path: "/lab/bench/overview",
		title: "Overview charts",
		description:
			"Service-detail chart bench pinned to cursor sync: the cross-browser gate's overview scenario.",
		kind: "bench",
		session: "none",
	},
	{
		path: "/lab/charts",
		title: "TanStack charts",
		description: "Production charts beside their TanStack counterparts over identical rows.",
		kind: "lab",
		session: "none",
	},
	{
		path: "/lab/bench/tanstack",
		title: "TanStack Charts pilot",
		description: "The three overview charts off identical rows, on the canvas renderer.",
		kind: "bench",
		session: "none",
	},
]

/** Anything under the `/lab` tree, index included. */
export function isLabPath(pathname: string): boolean {
	return pathname === LAB_ROOT || Str.startsWith(`${LAB_ROOT}/`)(pathname)
}

/**
 * Lab surfaces that render without a session: the index plus every entry
 * marked `session: "none"`. Used by the auth and plan gates.
 */
export function isSessionlessLabPath(pathname: string): boolean {
	if (pathname === LAB_ROOT || pathname === `${LAB_ROOT}/`) return true
	return Arr.some(LAB_ENTRIES, (entry) => entry.session === "none" && entry.path === pathname)
}
