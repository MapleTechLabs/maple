/**
 * Product events for the dashboard, recorded through Maple's own SDK.
 *
 * `track()` lands as a `session_events` row with `Type='custom'`, so an
 * activation milestone shows up inline in the session transcript next to the
 * clicks and network calls around it — not in a separate analytics silo. The
 * session already carries the Clerk user and org (see `platform/session-identity.ts`)
 * and a visitor id shared with `maple.dev`, so these events join back to the
 * marketing visit that produced the signup.
 *
 * Names are `object_action` and live in the union below: the warehouse column is
 * a free-form String, so nothing downstream would catch `dashboard_created` and
 * `created_dashboard` both existing.
 */

export type ProductEvent =
	/** A quick-start step showed; `step` is `region`, `plan` (only when its cards do), `stack`, `connect`, `live` or `team`. */
	| "onboarding_step_viewed"
	/** A quick-start step was finished; `step` as in `onboarding_step_viewed`. */
	| "onboarding_step_completed"
	/** A step was left undone on purpose ("I'll do this later" on connect); `sent_test_trace` and `setup_tab` say what was tried. */
	| "onboarding_step_deferred"
	/** A setup tab was opened on the connect step; `tab` is `install`, `instrument` or `agent`. */
	| "onboarding_setup_tab_picked"
	/** A setup snippet was copied on the connect step; `snippet` is `install` or `instrument`. */
	| "onboarding_snippet_copied"
	/** The connect step's test trace reached ingest. */
	| "onboarding_test_trace_sent"
	/** The setup link and agent prompt went to the person's own inbox; `surface` is `connect_step` or `team_step`. */
	| "onboarding_setup_emailed"
	/** The phone note's link to this setup was copied, to carry on from a computer. */
	| "onboarding_setup_link_copied"
	/** The coding-agent setup prompt was shown; `surface` says where (the connect step, an empty state, ...). */
	| "onboarding_agent_prompt_shown"
	/** The agent prompt was copied; `has_handoff_code` is false for a `control` org or when the mint failed. */
	| "onboarding_agent_prompt_copied"
	/** The page saw the agent's first report (an unclaimed run that expires never counts). */
	| "onboarding_agent_run_reported"
	/** The page saw the agent close its run as completed. */
	| "onboarding_agent_run_completed"
	/** The org admin redeemed the onboarding-checklist credit from the top bar. */
	| "onboarding_reward_claimed"
	| "integration_connected"
	/** An integration's connection was removed; `provider` as in `integration_connected`. */
	| "integration_disconnected"
	/** An admin invited a teammate to the org; `role` is the invited membership role. */
	| "member_invited"
	/** Someone acknowledged an open alert incident from the alerts inbox or the incident page. */
	| "alert_incident_acknowledged"
	/** An uptime monitor was created; `kind` is its check type (`http`, `tcp`, ...). */
	| "uptime_monitor_created"
	/** An SLO was created. */
	| "slo_created"
	/** A status page was created, as a draft or published. */
	| "status_page_created"
	| "alert_rule_created"
	| "api_key_created"
	| "dashboard_created"
	/** The Code review Settings tab loaded its repositories; `connected`, `repos_shown`, `repos_enabled`, `repos_with_prs`, and `empty_reason` (`not_connected` or `no_repositories`) when none show. */
	| "code_review_settings_viewed"
	/** The opportunity to review repositories that open pull requests unreviewed was shown; `surface`, `repos`, `pull_requests`. */
	| "code_review_opportunity_shown"
	/** Code review was switched on or off for repositories; `enabled`, `count`, `source` (`settings`, `opportunity`, `connect_flow`), `outcome` (`saved` or `failed`). */
	| "code_review_repos_toggled"
	/** An engineer's Overview settled, once per visit: `cards` in order, `arranged`, `setup_offered`, `addable`, `suggestions`, `infra_checked`. */
	| "overview_viewed"
	/** An Overview card changed: `action` (`add`, `remove`, `earlier`, `later`, `drag`, `resize`, `view`, `undo`, `reset`), `card`, and `position`, `size` or `view`. */
	| "overview_layout_changed"
	/** An Overview suggestion was used: `action` (`previewed`, `dismissed`, `restored`, `turned_on`, `turned_off`) and `idea` when one. */
	| "overview_suggestion_used"
	/** A member asked for a Slack Connect invite to the org's shared channel with the Maple team. */
	| "support_channel_invite_sent"
	/**
	 * Client-side intent signal fired right before the Stripe redirect. The
	 * server-side `plan_started` (Autumn webhook / inline attach) is the truth for
	 * "started a plan"; this only exists to size checkout drop-off.
	 */
	| "plan_checkout_started"
	/**
	 * The buyer came back from Stripe. `confirmed` says whether the plan was
	 * visible by the time we stopped waiting — a `false` is a Stripe→Autumn sync
	 * slower than `CHECKOUT_CONFIRM_TIMEOUT_MS`, or an abandoned checkout.
	 */
	| "plan_checkout_returned"
