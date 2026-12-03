// Vite types unknown keys as `any`; every `VITE_*` the dashboard reads is declared here.
interface ImportMetaEnv {
	readonly VITE_API_BASE_URL?: string
	readonly VITE_API_PUBLIC_URL?: string
	/** `safesight` builds the Safesight product; anything else is Maple. */
	readonly VITE_BRAND?: string
	readonly VITE_CLERK_PUBLISHABLE_KEY?: string
	/** Set on a Clerk satellite build (Safesight on prd): the satellite's domain. */
	readonly VITE_CLERK_SATELLITE_DOMAIN?: string
	readonly VITE_CLERK_SIGN_IN_URL?: string
	readonly VITE_CLERK_SIGN_UP_URL?: string
	readonly VITE_COMMIT_SHA?: string
	readonly VITE_ELECTRIC_SYNC_DISABLED?: string
	readonly VITE_ELECTRIC_SYNC_URL?: string
	readonly VITE_INGEST_URL?: string
	/** On the Safesight build: the Maple app, where an org adds the Maple plan that ingests telemetry. */
	readonly VITE_MAPLE_APP_URL?: string
	readonly VITE_MAPLE_AUTH_MODE?: string
	readonly VITE_MAPLE_COOKIE_DOMAIN?: string
	readonly VITE_MAPLE_ENVIRONMENT?: string
	readonly VITE_MAPLE_INGEST_KEY?: string
	readonly VITE_MAPLE_LAB?: string
	/** `1` boots the Effect UI root (`native/root`) instead of the Foldkit one. */
	readonly VITE_MAPLE_NATIVE_ROOT?: string
	readonly VITE_MAPLE_REGION?: string
	readonly VITE_MAPLE_REGION_APP_URLS?: string
	readonly VITE_MAPLE_REPLAY?: string
	readonly VITE_MAPLE_SELF_INGEST_URL?: string
	readonly VITE_MCP_URL?: string
	/** On the Maple build: the Safesight app's URL, which sign-in may send people back to. */
	readonly VITE_SAFESIGHT_APP_URL?: string
	readonly VITE_STATUS_PAGE_BASE_URL?: string
}

interface ImportMeta {
	readonly env: ImportMetaEnv
}
