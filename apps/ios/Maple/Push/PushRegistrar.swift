import Foundation
import Maple
import MapleAPI
import MapleWidgetData
import Observation
import UIKit
import WidgetKit
import UserNotifications

/// Owns everything push: the permission, the APNs token, keeping the server's
/// registration in step with (token, organization, preferences), and turning a
/// tapped notification into navigation.
///
/// Registration is **per organization**: the server keys a device on
/// (org, token), so an account in two orgs registers twice and receives both.
/// The set of orgs this phone has registered with is remembered so sign-out
/// can unregister all of them — a token left behind in an org the user no
/// longer opens would keep buzzing them.
@MainActor
@Observable
final class PushRegistrar: NSObject {
	static let shared = PushRegistrar()

	enum Authorization: Equatable {
		case unknown
		case notDetermined
		case denied
		case authorized
	}

	private(set) var authorization: Authorization = .unknown
	/// The APNs token, hex, once the system has handed it over. Nil on the
	/// simulator and before the first `registerForRemoteNotifications()`.
	private(set) var deviceToken: String?
	/// Last registration failure, for the settings sheet. Cleared on success.
	private(set) var lastError: String?
	/// True while a sync is in flight; the settings sheet dims its toggles.
	private(set) var isSyncing = false

	/// What iOS would do with a page, from the last read of the notification
	/// settings. Nil before the first read: nothing is known, so nothing is warned.
	private(set) var delivery: Delivery?
	/// The organization and token the server last accepted.
	private(set) var registered: Registered?
	/// The last attempt to get a token or register it failed, or the token never came.
	private(set) var registrationFailed = false
	@ObservationIgnored private var tokenWait: Task<Void, Never>?
	/// Callers of `awaitDeviceToken`, resumed when APNs answers or their deadline passes.
	@ObservationIgnored private var tokenWaiters: [UUID: CheckedContinuation<String?, Never>] = [:]

	struct Delivery: Equatable {
		var authorization: PageReachability.Authorization
		var alertsEnabled: Bool
		var soundEnabled: Bool
		var timeSensitiveEnabled: Bool
	}

	struct Registered: Equatable {
		let organizationId: String
		let token: String
	}

	#if DEBUG
		/// Set by `maple://debug/reachability/<state>`: what the reachability
		/// surfaces show for this session, whatever the phone's own settings say.
		var debugReachability: PageReachability?
	#endif
	/// Bumped by every sync and by sign-out. A registration finishing under an
	/// older generation was superseded, so its outcome is dropped.
	@ObservationIgnored private var generation = 0
	/// The latest sync. The next one waits for it, so registrations reach the server in order.
	@ObservationIgnored private var inFlight: Task<Void, Never>?

	/// Set by the app at launch so a notification tap can be routed — including
	/// into the organization the alert actually fired in.
	var opener: DestinationOpener?

	private let defaults = UserDefaults.standard
	private let center = UNUserNotificationCenter.current()

	private enum Key {
		static let prompted = "push.promptedOnce"
		static func preferences(_ orgId: String) -> String { "push.preferences.\(orgId)" }
	}

	override private init() {
		super.init()
	}

	// MARK: Permission

	func refreshAuthorization() async {
		let settings = await center.notificationSettings()
		switch settings.authorizationStatus {
		case .notDetermined: authorization = .notDetermined
		case .denied: authorization = .denied
		case .authorized, .provisional, .ephemeral: authorization = .authorized
		@unknown default: authorization = .unknown
		}
		let delivery = Self.delivery(from: settings)
		// Read on every return to the foreground, and usually unchanged.
		if delivery != self.delivery { self.delivery = delivery }
		if authorization == .authorized {
			UIApplication.shared.registerForRemoteNotifications()
			awaitToken()
		}
	}

	private static func delivery(from settings: UNNotificationSettings) -> Delivery? {
		let authorization: PageReachability.Authorization
		switch settings.authorizationStatus {
		case .notDetermined: authorization = .notDetermined
		case .denied: authorization = .denied
		case .provisional: authorization = .provisional
		case .authorized, .ephemeral: authorization = .authorized
		@unknown default: return nil
		}
		return Delivery(
			authorization: authorization,
			alertsEnabled: settings.alertSetting == .enabled,
			soundEnabled: settings.soundSetting == .enabled,
			// `.notSupported` is a device without the feature, where no Focus holds a page back.
			timeSensitiveEnabled: settings.timeSensitiveSetting != .disabled
		)
	}

	// MARK: Reachability

	/// Whether a page would reach this phone in `orgId`, from what was last read.
	/// Nil until the settings have been read once.
	func pageReachability(orgId: String?) -> PageReachability? {
		#if DEBUG
			if let debugReachability { return debugReachability }
		#endif
		guard let delivery else { return nil }
		return PageReachability(
			authorization: delivery.authorization,
			alertsEnabled: delivery.alertsEnabled,
			soundEnabled: delivery.soundEnabled,
			timeSensitiveEnabled: delivery.timeSensitiveEnabled,
			registration: registration(orgId: orgId)
		)
	}

	private func registration(orgId: String?) -> PageReachability.Registration {
		if let orgId, let deviceToken, registered == Registered(organizationId: orgId, token: deviceToken) {
			return .registered
		}
		return registrationFailed ? .missing : .pending
	}

	/// How long iOS gets to hand over a token before its absence counts as a failure.
	private static let tokenDeadline: Duration = .seconds(15)

	/// iOS reports a token or an error, or on a phone that cannot reach Apple,
	/// neither. Without a deadline that phone would read as pending forever.
	private func awaitToken() {
		guard deviceToken == nil, tokenWait == nil else { return }
		tokenWait = Task { [weak self] in
			try? await Task.sleep(for: Self.tokenDeadline)
			guard let self, !Task.isCancelled else { return }
			self.tokenWait = nil
			if self.deviceToken == nil { self.registrationFailed = true }
		}
	}

	/// Ask the server whether it still pushes to this phone. A test page that found a
	/// phone gone does not say which one, and a token the platform called dead is
	/// switched off there while this phone still believes it is registered.
	func reconcileRegistration(api: any MapleAPI) async {
		guard let registered, let devices = try? await api.myDevices() else { return }
		// Only a read that confirms it: the phone that was gone may be another one.
		guard self.registered == registered else { return }
		if devices.first(where: { $0.token == registered.token })?.enabled != true {
			self.registered = nil
			registrationFailed = true
		}
	}

	/// The one thing a reachability problem's button does.
	func perform(_ fix: PageReachability.Fix, api: any MapleAPI, orgId: String?) async {
		switch fix {
		case .requestPermission:
			await requestAuthorization()
		case .openSettings:
			// Maple's own notification page, not the app's top-level settings.
			guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else { return }
			await UIApplication.shared.open(url)
		case .retryRegistration:
			registrationFailed = false
			lastError = nil
			tokenWait?.cancel()
			tokenWait = nil
			UIApplication.shared.registerForRemoteNotifications()
			awaitToken()
			// With no token yet, the tab root's sync runs when one arrives.
			if let orgId { await sync(api: api, orgId: orgId) }
		}
	}

	/// Ask once, at a moment that explains itself: the first incident the user
	/// opens, or the settings sheet. Never at launch.
	func promptIfNeeded() async {
		guard !defaults.bool(forKey: Key.prompted) else { return }
		await refreshAuthorization()
		guard authorization == .notDetermined else { return }
		defaults.set(true, forKey: Key.prompted)
		await requestAuthorization()
	}

	@discardableResult
	func requestAuthorization() async -> Bool {
		defaults.set(true, forKey: Key.prompted)
		let granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
		// The system prompt is shown once per install and never again — so the
		// answer to it is a fact about this device that no later state records.
		Telemetry.track(Telemetry.Event.notificationsPrompted, ["granted": String(granted)])
		await refreshAuthorization()
		return granted
	}

	// MARK: Token (from the app delegate)

	func didRegister(deviceToken data: Data) {
		let token = data.map { String(format: "%02x", $0) }.joined()
		tokenWait?.cancel()
		tokenWait = nil
		defer { resumeTokenWaiters() }
		// The same token comes back on every return to the foreground.
		guard deviceToken != token else { return }
		// A new token has not been tried yet: the registration that follows decides.
		registrationFailed = false
		deviceToken = token
	}

	func didFailToRegister(_ error: any Error) {
		lastError = error.localizedDescription
		tokenWait?.cancel()
		tokenWait = nil
		registrationFailed = true
		resumeTokenWaiters()
	}

	/// The APNs token, asking iOS for it when this launch has none yet. A launch
	/// with no view tree (a push-to-start wake) never runs `refreshAuthorization`,
	/// and a Live Activity's update token is filed under this one. Nil if APNs
	/// does not answer within the deadline.
	func awaitDeviceToken(within deadline: Duration = .seconds(10)) async -> String? {
		if let deviceToken { return deviceToken }
		UIApplication.shared.registerForRemoteNotifications()
		let id = UUID()
		return await withCheckedContinuation { continuation in
			tokenWaiters[id] = continuation
			Task { [weak self] in
				try? await Task.sleep(for: deadline)
				self?.tokenWaiters.removeValue(forKey: id)?.resume(returning: self?.deviceToken)
			}
		}
	}

	private func resumeTokenWaiters() {
		let waiters = tokenWaiters
		tokenWaiters.removeAll()
		waiters.values.forEach { $0.resume(returning: deviceToken) }
	}

	// MARK: Preferences

	func preferences(for orgId: String) -> PushPreferences {
		guard let data = defaults.data(forKey: Key.preferences(orgId)),
			let stored = try? JSONDecoder().decode(PushPreferences.self, from: data)
		else { return .default }
		return stored
	}

	func setPreferences(_ preferences: PushPreferences, for orgId: String) {
		if let data = try? JSONEncoder().encode(preferences) {
			defaults.set(data, forKey: Key.preferences(orgId))
		}
	}

	// MARK: Sync

	/// Everything a registration depends on. Screens key a `.task(id:)` on this
	/// so a token arriving, an org switch, or a toggle each trigger exactly one
	/// PUT.
	func syncKey(orgId: String?) -> String {
		[
			deviceToken ?? "-",
			// A push-to-start token arriving after launch has to re-register the
			// device, or the Lock Screen stays dark for every incident until the
			// next org switch.
			LiveActivityController.shared.pushToStartToken ?? "-",
			orgId ?? "-",
			String(describing: authorization),
			orgId.map { preferences(for: $0) }.map { "\($0.hashValue)" } ?? "-",
		].joined(separator: "|")
	}

	/// Register (or refresh) this phone for the active organization. A newer call,
	/// or sign-out, supersedes this one: if it has not sent yet it never does, and
	/// its result is dropped.
	func sync(api: any MapleAPI, orgId: String) async {
		guard authorization == .authorized, let deviceToken else { return }
		generation += 1
		let generation = generation
		let previous = inFlight
		let task = Task { @MainActor in
			await previous?.value
			guard generation == self.generation else { return }
			await Telemetry.span(
				Telemetry.Name.pushSync,
				attributes: [Telemetry.Key.organizationId: .string(orgId)]
			) { span in
				await self.register(api: api, orgId: orgId, deviceToken: deviceToken, generation: generation, span: span)
			}
		}
		inFlight = task
		isSyncing = true
		// Not cancelled with the caller: a registration already sent must land
		// before the next one, and a queued one bails on its generation instead.
		await task.value
		guard generation == self.generation else { return }
		inFlight = nil
		isSyncing = false
	}

	private func register(
		api: any MapleAPI,
		orgId: String,
		deviceToken: String,
		generation: Int,
		span: Span?
	) async {
		do {
			let device = try await api.registerDevice(
				DeviceRegistration(
					token: deviceToken,
					environment: PushEnvironmentDetector.current,
					bundleId: Bundle.main.bundleIdentifier ?? "com.maple.mobile",
					appVersion: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String,
					deviceName: UIDevice.current.model,
					preferences: preferences(for: orgId),
					liveActivityStartToken: LiveActivityController.shared.pushToStartToken
				)
			)
			guard generation == self.generation else { return }
			lastError = nil
			// A row the server keeps disabled receives nothing: not a registration.
			registered = device.enabled ? Registered(organizationId: orgId, token: deviceToken) : nil
			registrationFailed = !device.enabled
		} catch is CancellationError {
		} catch {
			// A phone that failed to register is a phone that will not be told
			// about the next incident — the one push failure worth an alert.
			let apiError = error as? MapleAPIError
			let message = apiError?.message ?? error.localizedDescription
			span?.setAttribute(Telemetry.Key.errorType, apiError?.telemetryType ?? "transport")
			span?.setStatus(.error(message))
			if generation == self.generation {
				lastError = message
				registrationFailed = true
			}
		}
	}

	// MARK: Answering a page without a screen

	/// Acknowledge from a banner or a Live Activity, with no screen to show the
	/// outcome on. The request names the organization the page came from, which
	/// need not be the one the app last showed.
	///
	/// A failure cannot be an alert, so it becomes a banner that opens the
	/// incident: a page that looks answered and is not is the one outcome worse
	/// than no button at all. Returns the incident as the server now holds it,
	/// or nil when it was not acknowledged.
	@discardableResult
	func acknowledgeWithoutScreen(
		incidentId: String,
		organizationId: String?,
		surface: IncidentResponder.Surface
	) async -> AlertIncident? {
		guard let api = opener?.session?.api else {
			await notifyAcknowledgeFailed(incidentId: incidentId, organizationId: organizationId, confirmed: true)
			return nil
		}
		let scoped = organizationId.map { api.scoped(to: $0) } ?? api
		// iOS suspends a background action after about half a minute, and a request
		// on a weak connection outlives that: without a deadline of our own the
		// button would be spent and neither the acknowledgement nor the failure
		// notice would ever happen.
		let outcome = await withCheckedContinuation { (continuation: CheckedContinuation<BackgroundAcknowledgement, Never>) in
			// Whichever finishes first answers; the other finds the answer given.
			let first = FirstAnswer(continuation)
			let request = Task { @MainActor in
				do {
					first.give(
						.acknowledged(
							try await IncidentResponder.send(.acknowledge, on: incidentId, api: scoped, surface: surface)
						)
					)
				} catch let error as MapleAPIError {
					first.give(error.meansNothingToAnswer ? .nothingToAnswer : .failed)
				} catch {
					first.give(.failed)
				}
			}
			Task { @MainActor in
				try? await Task.sleep(for: Self.backgroundActionDeadline)
				// Stop the request rather than leave it to land after the banner has
				// said otherwise. It may still have reached the server, which is why
				// this outcome is worded as not known.
				request.cancel()
				first.give(.unconfirmed)
			}
		}
		switch outcome {
		case .acknowledged(let incident):
			WidgetCenter.shared.reloadAllTimelines()
			return incident
		case .nothingToAnswer:
			// Resolved or gone since the page arrived: there is no page left, so
			// there is nothing to warn about either.
			return nil
		case .failed:
			await notifyAcknowledgeFailed(incidentId: incidentId, organizationId: organizationId, confirmed: true)
			return nil
		case .unconfirmed:
			await notifyAcknowledgeFailed(incidentId: incidentId, organizationId: organizationId, confirmed: false)
			return nil
		}
	}

	private enum BackgroundAcknowledgement: Sendable {
		case acknowledged(AlertIncident)
		case nothingToAnswer
		/// The server refused, or could not be reached.
		case failed
		/// The deadline passed with the request still out.
		case unconfirmed
	}

	private static let backgroundActionDeadline: Duration = .seconds(20)

	/// Resumes a continuation once, for the first of two racers on the main actor.
	private final class FirstAnswer {
		private var continuation: CheckedContinuation<BackgroundAcknowledgement, Never>?

		init(_ continuation: CheckedContinuation<BackgroundAcknowledgement, Never>) {
			self.continuation = continuation
		}

		func give(_ answer: BackgroundAcknowledgement) {
			continuation?.resume(returning: answer)
			continuation = nil
		}
	}

	/// `confirmed` is false when the request ran out of time: it may have landed.
	private func notifyAcknowledgeFailed(incidentId: String, organizationId: String?, confirmed: Bool) async {
		let content = UNMutableNotificationContent()
		content.title = confirmed ? "Couldn't acknowledge" : "Acknowledgement not confirmed"
		content.body =
			confirmed
			? "The page is still unanswered. Open the incident to try again."
			: "Maple did not hear back in time. Open the incident to check."
		content.sound = .default
		content.interruptionLevel = .timeSensitive
		// The same keys a page carries, so a tap opens the incident it is about.
		var userInfo: [String: String] = ["maple_kind": "alert_incident", "maple_incident_id": incidentId]
		if let organizationId { userInfo["maple_org_id"] = organizationId }
		content.userInfo = userInfo
		try? await center.add(
			UNNotificationRequest(identifier: "page-ack-failed:\(incidentId)", content: content, trigger: nil)
		)
	}

	/// Sign-out: remove this phone from every org the user belongs to, each in its
	/// own region. Best effort: a row left behind means stray pushes until APNs
	/// reports the token dead.
	func unregisterAll(api: any MapleAPI, organizationIds: Set<String>) async {
		// Supersede any sync, and let a registration already sent land first:
		// arriving after the unregister, it would re-register a signed-out phone.
		generation += 1
		let pending = inFlight
		inFlight = nil
		isSyncing = false
		lastError = nil
		registered = nil
		registrationFailed = false
		await pending?.value
		guard let deviceToken else { return }
		// Rows are kept per organization, and organizations live in different
		// regions, so each is unregistered by name. Unscoped covers the active one
		// when the membership list never loaded.
		await withTaskGroup(of: Void.self) { group in
			group.addTask { try? await api.unregisterDevice(token: deviceToken) }
			for organizationId in organizationIds {
				group.addTask { try? await api.scoped(to: organizationId).unregisterDevice(token: deviceToken) }
			}
		}
	}
}

extension MapleAPIError {
	/// The incident resolved (409) or no longer exists (404): not a failure to
	/// tell someone about, the page is simply over.
	fileprivate var meansNothingToAnswer: Bool {
		switch self {
		case .api(let status, _), .unexpectedStatus(let status, _): status == 409 || status == 404
		case .notAuthenticated, .transport, .decoding, .unknownRegion: false
		}
	}
}

/// A page's banner: its category and the two buttons under it.
enum PageNotification {
	/// Must match `PAGE_NOTIFICATION_CATEGORY` in `MobilePushService.ts`. A rename
	/// on one side leaves the banner without its buttons, with no error anywhere.
	static let categoryId = "MAPLE_PAGE"
	static let acknowledgeActionId = "MAPLE_PAGE_ACKNOWLEDGE"
	static let openActionId = "MAPLE_PAGE_OPEN"
	/// `maple_kind` on the page "Send a test page" asks for. It has no incident
	/// behind it. Must match `testPage` in `MobilePushService.ts`.
	static let testKind = "test_page"

	static var category: UNNotificationCategory {
		UNNotificationCategory(
			identifier: categoryId,
			actions: [
				// Neither `.foreground` nor `.authenticationRequired`: answering a page
				// must not wait on the phone being unlocked or the app coming up.
				UNNotificationAction(identifier: acknowledgeActionId, title: "Acknowledge", options: []),
				// Handled as a tap on the banner is: it opens the incident.
				UNNotificationAction(identifier: openActionId, title: "Open incident", options: [.foreground]),
			],
			intentIdentifiers: [],
			options: []
		)
	}
}

/// Which APNs host the token belongs to. Getting this wrong is not a degraded
/// mode: Apple answers a token sent to the other host with `BadDeviceToken`
/// and the server disables the device, so the phone goes silent.
///
/// Xcode-installed (and ad-hoc) builds carry `aps-environment = development`
/// or `production` in the embedded provisioning profile. **TestFlight and App
/// Store installs have no embedded profile at all** — anything uploaded through
/// App Store Connect is re-signed by Apple, which strips it — and their tokens
/// are production, so "no profile" must mean production. (Observed 2026-08-18:
/// a TestFlight build read as sandbox here, its token went to the sandbox host,
/// Apple answered `BadDeviceToken`, and the server disabled the phone.) The simulator also has no profile, but a simulator token
/// is undeliverable from a server on either host, so nothing is lost by
/// treating it the same way.
enum PushEnvironmentDetector {
	static let current: PushEnvironment = {
		guard let path = Bundle.main.path(forResource: "embedded", ofType: "mobileprovision"),
			let data = FileManager.default.contents(atPath: path),
			let text = String(data: data, encoding: .isoLatin1)
		else {
			return .production
		}
		return parse(profile: text)
	}()

	/// The profile is CMS-wrapped XML; the entitlements plist is readable in
	/// the clear. Only a profile that positively says `development` is a
	/// sandbox token — anything else (`production`, or a profile without the
	/// key) is treated as production, the direction that at worst costs a
	/// dev-build push rather than every real user's.
	static func parse(profile text: String) -> PushEnvironment {
		guard let keyRange = text.range(of: "<key>aps-environment</key>") else { return .production }
		let tail = text[keyRange.upperBound...]
		guard let open = tail.range(of: "<string>"),
			let close = tail[open.upperBound...].range(of: "</string>")
		else { return .production }
		let value = tail[open.upperBound..<close.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
		return value == "development" ? .sandbox : .production
	}
}

/// APNs and notification callbacks arrive on UIKit's app delegate; this
/// forwards them to the registrar and to `DestinationOpener`.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
	func application(
		_ application: UIApplication,
		didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
	) -> Bool {
		UNUserNotificationCenter.current().delegate = self
		// Registered at every launch, including the background one a page's own
		// action causes: iOS forgets categories it is not told about again.
		UNUserNotificationCenter.current().setNotificationCategories([PageNotification.category])
		// Must happen before `didFinishLaunching` returns — registering a
		// BGTaskScheduler handler later throws.
		WidgetRefreshScheduler.register()
		// The only other caller lives inside `MainTabView`, which exists only in
		// the `.ready` phase — so a user sitting on the sign-in screen, or one
		// who launches and immediately force-quits, never queued a background
		// refresh at all.
		Task { await WidgetRefreshScheduler.scheduleIfNeeded() }
		return true
	}

	/// A push arrived. Whatever it was about, the org's issues just changed —
	/// this is the freshest the widget ever gets without the app being opened.
	///
	/// Runs for a silent (`content-available`) push and for a visible one
	/// delivered while the app has background time; iOS ignores the completion
	/// result beyond deciding how generous to be next time.
	///
	/// Two shapes, and the cheap one is the common one. A push whose only job is
	/// to refresh the Home Screen just reloads the timelines: the widget holds
	/// its own credential now and fetches for itself, so a `reloadAllTimelines`
	/// buys the same freshness as a full publish for a fraction of the few
	/// seconds iOS grants — and background time spent here is background time
	/// iOS is deciding whether to keep granting.
	func application(
		_ application: UIApplication,
		didReceiveRemoteNotification userInfo: [AnyHashable: Any],
		fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
	) {
		let kind = userInfo["maple_kind"] as? String
		// A test page says nothing changed: no incident, nothing for a widget to redraw.
		if kind == PageNotification.testKind {
			completionHandler(.noData)
			return
		}
		let isWidgetRefresh = kind == "widget_refresh"
		Task { @MainActor in
			if isWidgetRefresh {
				WidgetCenter.shared.reloadAllTimelines()
			} else {
				// An alert push also renews credentials and warms the snapshots,
				// which the widget cannot do for itself.
				await WidgetPublisher.shared.refresh(trigger: .push, force: true)
				// It may have been a page, or the resolve that ends one.
				if let session = PushRegistrar.shared.opener?.session {
					await PagesWidgetPublisher.refresh(session: session)
				}
				// Ends any card whose incident resolved without an end push reaching it.
				await LiveActivityController.shared.refreshRunningActivities()
			}
			completionHandler(.newData)
		}
	}

	func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
		Task { @MainActor in PushRegistrar.shared.didRegister(deviceToken: deviceToken) }
	}

	func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
		Task { @MainActor in PushRegistrar.shared.didFailToRegister(error) }
	}

	/// A push while the app is open still shows as a banner — the user asked
	/// to be told, and the Home screen may be showing something else.
	///
	/// An all-clear arrives without a sound: it is delivered silently by APNs,
	/// and playing one here would put the noise back for exactly the people
	/// already looking at the app.
	///
	/// `nonisolated`: `UIApplicationDelegate` puts the class on the main actor,
	/// but the notification centre calls these off it with non-Sendable
	/// arguments. Everything read from them is reduced to strings before
	/// hopping back.
	nonisolated func userNotificationCenter(
		_ center: UNUserNotificationCenter,
		willPresent notification: UNNotification,
		withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
	) {
		let userInfo = notification.request.content.userInfo
		// A test page is asked for from inside the app, so this is where it usually
		// lands. It shows as a page does, sound included: that is what it is for.
		if userInfo["maple_kind"] as? String == PageNotification.testKind {
			completionHandler([.banner, .sound, .list])
			return
		}
		let event = userInfo["maple_event"] as? String
		completionHandler(event == "resolve" ? [.banner, .list] : [.banner, .sound, .list])
	}

	nonisolated func userNotificationCenter(
		_ center: UNUserNotificationCenter,
		didReceive response: UNNotificationResponse,
		withCompletionHandler completionHandler: @escaping () -> Void
	) {
		let userInfo = response.notification.request.content.userInfo
		let kind = userInfo["maple_kind"] as? String
		let incidentId = userInfo["maple_incident_id"] as? String
		// The organization the alert fired in. Every push has carried it since
		// `MobilePushService` was written; until `DestinationOpener` existed
		// nothing on the device read it, so a tap on another org's alert opened
		// an incident id the active token could not fetch.
		let organizationId = userInfo["maple_org_id"] as? String
		// The banner's Acknowledge: answered in the background, with no screen to
		// open. iOS keeps the app alive until the completion handler runs, so it
		// is called only once the request has landed or failed.
		// Never for a test page: it has no incident, whatever its payload carries.
		if response.actionIdentifier == PageNotification.acknowledgeActionId, kind != PageNotification.testKind,
			let incidentId
		{
			nonisolated(unsafe) let done = completionHandler
			Task { @MainActor in
				let incident = await PushRegistrar.shared.acknowledgeWithoutScreen(
					incidentId: incidentId,
					organizationId: organizationId,
					surface: .notification
				)
				// The Lock Screen card for the same incident should not go on
				// offering the button that was just pressed on the banner.
				await LiveActivityController.shared.incidentChanged(incidentId: incidentId, to: incident)
				done()
			}
			return
		}
		Task { @MainActor in
			switch kind {
			case "alert_incident":
				guard let incidentId else { break }
				// Opens the span that stays live until the incident screen has
				// its data — the alert-to-eyes number. `Telemetry.PushOpen` also
				// makes it the parent of that screen's load, so one trace runs
				// from the tap through to the API spans it caused.
				Telemetry.PushOpen.begin(
					kind: "alert_incident",
					screen: Screen.incidentDetail,
					coldStart: Telemetry.Launch.isColdStart
				)
				Telemetry.track(Telemetry.Event.pushOpened, ["kind": "alert_incident"])
				await PushRegistrar.shared.opener?.open(
					WidgetDeepLink(target: .incident(id: incidentId), organizationId: organizationId),
					source: .push
				)
			case "alert_rule_digest":
				// The stand-in for a storm: one card for the incidents a rule opened
				// past its share of a tick. There is no single incident to open, so
				// it lands on the list they are all in.
				Telemetry.PushOpen.begin(
					kind: "alert_rule_digest",
					screen: Screen.incidents,
					coldStart: Telemetry.Launch.isColdStart
				)
				Telemetry.track(Telemetry.Event.pushOpened, ["kind": "alert_rule_digest"])
				await PushRegistrar.shared.opener?.open(
					WidgetDeepLink(target: .incidentsList, organizationId: organizationId),
					source: .push
				)
			case PageNotification.testKind:
				// The tap has already brought the app to the front, and that is all
				// it should do: there is no incident to open and no screen to time.
				Telemetry.track(Telemetry.Event.pushOpened, ["kind": PageNotification.testKind])
			default:
				// A kind this build does not know opens the app and goes nowhere.
				break
			}
		}
		completionHandler()
	}
}
