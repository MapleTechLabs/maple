import ClerkKit
import Foundation
import Maple
import MapleAPI
import MapleWidgetData
import Observation

/// Owns "who is signed in, to which organization, and is the API usable yet".
///
/// The organization matters more here than in a typical Clerk app: the Maple v2
/// API has **no org header**. It reads the organization from the session
/// token's active-organization claim and rejects a token without one
/// (`@maple/http/v2/NoActiveOrganizationError`, see `requiresOrganization`). So the
/// app cannot make a single useful request until an organization is active.
@MainActor
@Observable
final class SessionController {
	enum Phase: Equatable {
		case loading
		case signedOut
		/// Signed in, but no organization is active — the API would 401.
		case needsOrganization
		case ready(organizationId: String)
	}

	private(set) var phase: Phase = .loading

	/// Bumped whenever the data underneath every screen becomes invalid: a
	/// different organization, or a fresh sign-in.
	///
	/// Screens observe it with `.task(id:)`, which cancels in-flight work and
	/// restarts — so org A's services never linger on screen while org B loads.
	private(set) var dataGeneration = 0

	/// The user's organizations, fetched from Clerk rather than read off the
	/// user object.
	///
	/// `User.organizationMemberships` is an `Optional` array populated from the
	/// client payload; it can be absent or partial. Trusting it meant a user
	/// with several organizations could be auto-selected into whichever one
	/// happened to be in that payload and never offered the choice — and a user
	/// whose payload carried none would be told they belong to no organization
	/// at all.
	private(set) var memberships: [OrganizationMembership] = []
	private(set) var membershipsLoaded = false
	private(set) var organizationError: String?

	let api: any MapleAPI
	/// Which region each organization lives in, filled from the memberships below.
	/// `api` reads it on every request to pick the organization's API host.
	let regions: OrganizationRegions
	/// Which load is running for each screen, across model instances.
	///
	/// It lives here rather than on a model because that is the whole point: the
	/// models are rebuilt whenever `dataGeneration` moves, and a load started by
	/// the instance before the switch has to be cancellable by the one after it.
	/// See `LoadRegistry`.
	let loads = LoadRegistry()
	private let tokens: ClerkTokenProvider
	/// True when the phase is pinned by `fixture(api:tokens:)` and Clerk's
	/// state must be ignored.
	private let isFixture: Bool

	init(api: any MapleAPI, tokens: ClerkTokenProvider, regions: OrganizationRegions) {
		self.api = api
		self.tokens = tokens
		self.regions = regions
		self.isFixture = false
	}

	private init(fixtureAPI: any MapleAPI, tokens: ClerkTokenProvider) {
		self.api = fixtureAPI
		self.tokens = tokens
		self.regions = OrganizationRegions()
		self.isFixture = true
		self.phase = .ready(organizationId: FixtureSession.organizationId)
	}

	/// A session that is already signed in to a fixture organization and never
	/// consults Clerk. See `FixtureAPI`.
	static func fixture(api: any MapleAPI, tokens: ClerkTokenProvider) -> SessionController {
		SessionController(fixtureAPI: api, tokens: tokens)
	}

	/// Keep the session token minted while the app is in front, the way Clerk's
	/// web SDK polls, so a screen load does not wait on a Clerk round-trip
	/// (about 0.9 s on a phone) before its first request.
	func keepTokenWarm() async {
		guard case .ready = phase, !isFixture else { return }
		while !Task.isCancelled {
			await tokens.warm()
			try? await Task.sleep(for: .seconds(20))
		}
	}

	var activeOrganizationId: String? {
		Clerk.shared.session?.lastActiveOrganizationId
	}

	/// Who is signed in, to tell "paged you" from "paged Priya". The server's
	/// user ids are Clerk's.
	var currentUserId: String? {
		isFixture ? FixtureSession.userId : Clerk.shared.user?.id
	}

	/// The organization the screens are showing — from the phase, not from
	/// Clerk, so fixture mode has one too.
	var currentOrganizationId: String? {
		if case .ready(let organizationId) = phase { return organizationId }
		return nil
	}

	/// True once switching is actually possible — used to decide whether the
	/// switcher is worth showing.
	var canSwitchOrganization: Bool {
		memberships.count > 1
	}

	/// The organizations a destination is allowed to switch into. Paired with
	/// `membershipsLoaded`, which says whether this set is trustworthy — an
	/// unverified list must never be used to *refuse* anything.
	var memberIds: Set<String> {
		Set(memberships.map(\.organization.id))
	}

	/// Every membership, in the shape the widget publisher and the widget
	/// extension's organization picker use.
	///
	/// No `lastPublishedAt`: a membership says nothing about whether a snapshot
	/// has ever been fetched for it, and the index keeps the timestamp it
	/// already had.
	var widgetOrganizations: [WidgetOrganization] {
		memberships.map {
			WidgetOrganization(
				id: $0.organization.id,
				name: $0.organization.name,
				region: $0.organization.mapleRegion.rawValue
			)
		}
	}

	/// Re-runs the widget publish when the active organization *or* the set the
	/// user belongs to changes — an organization joined after launch should get
	/// a snapshot without waiting for a switch.
	var widgetPublishKey: String {
		([currentOrganizationId ?? "none"] + memberIds.sorted()).joined(separator: "|")
	}

	/// The active organization's display name.
	///
	/// Looked up by id in the membership list rather than read off
	/// `Clerk.shared.organization`, which is a separate object fed by the client
	/// payload and can still be naming the previous organization while a
	/// `setActive` settles. Reading the two together is what let the widgets
	/// record one organization's id under another's name.
	var activeOrganizationName: String? {
		if isFixture { return FixtureSession.organizationName }
		return currentOrganizationId.flatMap(name(of:))
	}

	/// The region the screens' organization lives in.
	var currentRegion: MapleRegion {
		currentOrganizationId.flatMap(regions.region(of:)) ?? .default
	}

	/// The web dashboard of the current organization's region, for "Open on web".
	var web: MapleWeb {
		MapleWeb(baseURL: AppConfig.webBaseURL(forAPI: AppConfig.apiServers.url(for: currentRegion)))
	}

	/// The display name for an organization the user belongs to, for the line
	/// shown after a switch. Nil when only the id is known.
	func name(of organizationId: String) -> String? {
		memberships.first { $0.organization.id == organizationId }?.organization.name
	}

	/// Recompute the phase from Clerk's current state.
	///
	/// Called on launch and whenever Clerk's observable state changes — `Clerk`
	/// is `@Observable`, so SwiftUI re-runs the enclosing `.task(id:)` for us
	/// rather than needing a subscription.
	func refresh() async {
		if isFixture { return }
		guard Clerk.shared.user != nil else {
			phase = .signedOut
			memberships = []
			membershipsLoaded = false
			return
		}

		// Always load the real list, even when an org is already active: the
		// switcher needs it, and it is what makes the auto-select decision safe.
		await loadMemberships()

		if let organizationId = activeOrganizationId {
			if case .ready(let current) = phase, current == organizationId { return }
			phase = .ready(organizationId: organizationId)
			return
		}

		// No active organization. One membership is not a choice, so make it and
		// skip a pointless picker — but only when we know it is genuinely the
		// only one.
		if membershipsLoaded, memberships.count == 1, let only = memberships.first {
			await select(organizationId: only.organization.id)
			return
		}

		phase = .needsOrganization
	}

	/// Fetch every membership, paging until the reported total is reached.
	func loadMemberships() async {
		guard let user = Clerk.shared.user else { return }
		await Telemetry.span(Telemetry.Name.authMemberships) { span in
			await self.loadMemberships(user: user, span: span)
		}
	}

	private func loadMemberships(user: User, span: Span?) async {
		var collected: [OrganizationMembership] = []
		var page = 1
		let pageSize = 50

		do {
			while true {
				let response = try await user.getOrganizationMemberships(page: page, pageSize: pageSize)
				collected.append(contentsOf: response.data)
				if collected.count >= response.totalCount || response.data.isEmpty { break }
				page += 1
				// A defensive stop: a server that never reports completion must not
				// spin here forever.
				if page > 20 { break }
			}
			regions.record(collected.map(\.organization))
			memberships = collected
			membershipsLoaded = true
			organizationError = nil
			span?.setAttribute(Telemetry.Key.membershipCount, collected.count)
		} catch {
			// An expired session fails this fetch too, and the fallback below
			// would then offer the stale payload's organizations under a banner
			// reading "…You are signed out" — a list whose every row bounces to
			// sign-in. Nothing here is pickable without a session, so say so.
			guard Clerk.shared.session != nil else {
				memberships = []
				organizationError = nil
				phase = .signedOut
				return
			}

			// Fall back to whatever the client payload carried. Partial is better
			// than nothing for the switcher, but `membershipsLoaded` goes false so
			// the auto-select path — the one that can silently pick wrong — is not
			// taken on unverified data.
			memberships = user.organizationMemberships ?? []
			membershipsLoaded = false
			regions.record(memberships.map(\.organization))
			organizationError = "Couldn't load your organizations. \(error.localizedDescription)"
		}
	}

	/// Switch the active organization and make every screen reload against it.
	func select(organizationId: String) async {
		guard let sessionId = Clerk.shared.session?.id else {
			phase = .signedOut
			return
		}
		if activeOrganizationId == organizationId, case .ready = phase { return }

		organizationError = nil
		do {
			try await Telemetry.span(
				Telemetry.Name.authSetActive,
				attributes: [Telemetry.Key.organizationId: .string(organizationId)]
			) { _ in
				try await Clerk.shared.auth.setActive(sessionId: sessionId, organizationId: organizationId)
			}
			Telemetry.track(Telemetry.Event.organizationSwitched, ["organization.id": organizationId])

			// Order matters. Drop the old-org token *before* anything can use it;
			// only then let screens start fetching.
			await tokens.invalidate()
			dataGeneration += 1
			phase = .ready(organizationId: organizationId)
		} catch {
			organizationError = "Couldn't switch organization. \(error.localizedDescription)"
		}
	}

	/// Everything a screen's rows are scoped to, as one value.
	///
	/// Screens key `.task(id:)` on this and rebuild their models whenever it
	/// moves, so the two axes are handled by one mechanism instead of the
	/// organization getting a generation counter and the environment getting
	/// its own reload path.
	///
	/// The environment belongs here rather than being pushed at the screens
	/// because it is not always known when they first build.
	/// `EnvironmentController` restores a stored selection and drops one the
	/// organization no longer has, and the second of those can only happen
	/// after a network read — by which time the screens have already built.
	/// Making the value part of what a model *is* rebuilds them when it
	/// resolves, whatever order the tasks happened to start in.
	struct DataScope: Hashable {
		var generation: Int
		var environment: String?
	}

	/// React to an API failure that the session is responsible for.
	///
	/// Returns true when the caller should retry once — a 401 is most often a
	/// token that expired mid-flight, and re-minting fixes it without bothering
	/// the user.
	func handle(_ error: MapleAPIError) async -> Bool {
		if error.requiresOrganization {
			// Still authenticated — the token just lost its org claim (e.g. the
			// user was removed from the org elsewhere). Ask for an org, do not
			// sign out.
			phase = .needsOrganization
			return false
		}

		guard error.requiresReauthentication else { return false }
		await tokens.invalidate()
		return true
	}

	/// Give up on the current credentials and show the sign-in screen.
	func signOutLocally() async {
		await tokens.invalidate()
		phase = .signedOut
		// The Home Screen outlives the session: without this, the previous
		// account's failures stay readable on a locked phone.
		WidgetPublisher.shared.clear()
		regions.removeAll()
		// Same for the seeded screens: the next account must not open onto the
		// previous one's board.
		SnapshotCache.clear()
	}

	func signOut() async {
		// While the token is still valid: the server keys the device and widget
		// credentials on the org in the token, so both must complete before Clerk drops it.
		await PushRegistrar.shared.unregisterAll(api: api, organizationIds: memberIds)
		await WidgetPublisher.shared.revokeServerCredentials(api: api, organizationIds: memberIds)
		// Same reason, plus one of its own: an activity left running would keep
		// someone else's incident on this phone's Lock Screen after sign-out.
		await LiveActivityController.shared.stop()
		try? await Clerk.shared.auth.signOut()
		memberships = []
		membershipsLoaded = false
		await signOutLocally()
	}

	/// Whether this account may delete itself here. Mirrors the web settings
	/// page, which reads the same Clerk instance setting.
	var canDeleteAccount: Bool {
		!isFixture && Clerk.shared.user?.deleteSelfEnabled == true
	}

	/// Permanently deletes the signed-in Clerk user (App Review 5.1.1(v)).
	/// Device rows are unregistered first, while the token still works.
	func deleteAccount() async throws {
		guard let user = Clerk.shared.user else { return }
		await PushRegistrar.shared.unregisterAll(api: api, organizationIds: memberIds)
		await WidgetPublisher.shared.revokeServerCredentials(api: api, organizationIds: memberIds)
		await LiveActivityController.shared.stop()
		try await user.delete()
		try? await Clerk.shared.auth.signOut()
		memberships = []
		membershipsLoaded = false
		await signOutLocally()
	}
}
