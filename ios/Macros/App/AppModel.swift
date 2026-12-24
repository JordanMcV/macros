import Foundation
import Observation
import AuthenticationServices
import SwiftUI
import WidgetKit

@MainActor
@Observable
final class AppModel {
    enum Phase: Equatable {
        case launching
        case signedOut
        case offline
        case signedIn
    }

    private(set) var phase: Phase = .launching
    private(set) var me: AppMe?
    // The server has no OpenRouter key. Unknown counts as on: the server still refuses a request.
    var assistantOff: Bool { me?.assistantEnabled == false }
    private(set) var reachable = true
    var signInError: String?
    // Set when a sign-out could not unlink this iPhone on the server yet.
    private(set) var signOutNotice: String?
    var signingIn = false

    let api: any MacrosAPI
    let tokenStore: TokenStore
    // A signed-out token the server has not revoked yet. The app retries until it has.
    let pendingRevocation: TokenStore
    private let revoke: @Sendable (String) async throws -> Void
    let toasts = ToastCenter()
    let isSample: Bool
    private let defaults: UserDefaults
    private static let timeZoneKey = "profile.timeZone"
    @ObservationIgnored private(set) lazy var diary: DiaryStore = makeDiary()
    @ObservationIgnored private(set) lazy var health = makeHealth()
    @ObservationIgnored private(set) lazy var chat = makeChat()
    var showsHealthOnboarding = false

    init(
        api: (any MacrosAPI)? = nil, tokenStore: TokenStore = TokenStore(), isSample: Bool = false,
        defaults: UserDefaults = .standard,
        revoke: @escaping @Sendable (String) async throws -> Void = { try await LiveAPI.revoke(token: $0) }
    ) {
        self.tokenStore = tokenStore
        pendingRevocation = TokenStore(service: tokenStore.service, account: "pending-revocation")
        self.revoke = revoke
        self.isSample = isSample
        self.defaults = defaults
        // Every 401 from any screen or the sync signs out, here.
        let (unauthenticated, signal) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        self.api = api ?? LiveAPI(onUnauthenticated: { signal.yield() }, token: { [tokenStore] in tokenStore.load() })
        Task { [weak self] in
            for await _ in unauthenticated { self?.handleUnauthenticated() }
        }
    }

    private func makeDiary() -> DiaryStore {
        let store = DiaryStore(api: api, toasts: toasts, timeZone: { [unowned self] in self.timeZone }) { [unowned self] in
            self.today
        }
        store.onReachability = { [unowned self] in self.noteReachable($0) }
        store.onTimeZone = { [unowned self] in self.noteTimeZone($0) }
        store.onDatesChanged = { [unowned self] dates in Task { await self.health.sync(dates: dates) } }
        store.onDosesChanged = { [unowned self] date, added in
            Task {
                if added { await self.health.requestSupplementAccess() }
                await self.health.sync(dates: [date])
            }
        }
        return store
    }

    private func makeChat() -> ChatModel {
        var defaults = self.defaults
        #if DEBUG
        if isSample { defaults = UserDefaults(suiteName: "sample")! }
        #endif
        return ChatModel(api: api, diary: diary, defaults: defaults, userId: me?.user.id) { [unowned self] in self.today }
    }

    private func makeHealth() -> HealthSync {
        var store: any HealthStoring = HealthKitStore()
        var defaults = UserDefaults.standard
        #if DEBUG
        if isSample {
            store = SampleHealthStore()
            defaults = UserDefaults(suiteName: "sample")!
            defaults.set(true, forKey: "health.enabled")
            defaults.set(true, forKey: "health.onboarded")
        }
        #endif
        let health = HealthSync(
            api: api, store: store, defaults: defaults, timeZone: { [unowned self] in self.timeZone },
            today: { [unowned self] in self.today })
        health.onTimeZone = { [unowned self] in self.noteTimeZone($0) }
        health.onActivityUploaded = { [unowned self] in self.diary.serverMayHaveChanged() }
        return health
    }

    // The profile time zone. It is stored, because a background launch has no profile yet; the
    // phone's own zone is used only before the first profile read.
    var timeZone: TimeZone {
        storedTimeZone ?? .current
    }

    var storedTimeZone: TimeZone? {
        me.flatMap { TimeZone(identifier: $0.timeZone) }
            ?? defaults.string(forKey: Self.timeZoneKey).flatMap { TimeZone(identifier: $0) }
    }

    func noteTimeZone(_ identifier: String) {
        guard TimeZone(identifier: identifier) != nil, defaults.string(forKey: Self.timeZoneKey) != identifier else { return }
        defaults.set(identifier, forKey: Self.timeZoneKey)
        chat.startNewDayIfNeeded()
    }

    var today: IsoDate { Dates.isoDate(of: .now, in: timeZone) }

    func start() async {
        #if DEBUG
        switch SampleScreen.current {
        case .signIn: phase = .signedOut; return
        case .offline: phase = .offline; return
        default: break
        }
        #endif
        await retryRevocation()
        if !isSample { tokenStore.moveToSharedGroup() }
        guard isSample || tokenStore.load() != nil else {
            phase = .signedOut
            return
        }
        await refreshMe()
    }

    enum SiriBlock { case signedOut, unreachable }

    // Siri may start the app in the background, before any screen has loaded the profile.
    func readyForSiri() async -> SiriBlock? {
        if me == nil { await start() }
        switch phase {
        case .signedIn: return nil
        case .signedOut: return .signedOut
        case .launching, .offline: return .unreachable
        }
    }

    func retryRevocation() async {
        guard let token = pendingRevocation.load() else { return }
        do {
            try await revoke(token)
        } catch APIError.unauthenticated {
            // Already revoked, for example on the web Account page.
        } catch {
            return
        }
        pendingRevocation.delete()
        signOutNotice = nil
    }

    func refreshMe() async {
        do {
            let wasSignedIn = phase == .signedIn
            let me = try await api.me()
            self.me = me
            noteTimeZone(me.timeZone)
            diary.profileLoaded()
            chat.signedIn(as: me.user.id)
            chat.startNewDayIfNeeded()
            reachable = true
            phase = .signedIn
            if !wasSignedIn {
                WidgetCenter.shared.reloadAllTimelines()
                await didSignIn()
            }
        } catch APIError.unauthenticated {
            tokenStore.delete()
            phase = .signedOut
        } catch {
            reachable = false
            // A linked app keeps showing what it can; only a first launch needs the server.
            if me == nil { phase = .offline }
        }
    }

    func noteReachable(_ value: Bool) {
        reachable = value
    }

    // Opens /app/link in a browser session that shares Safari's cookies and passkeys, then trades
    // the one-time code for an app token.
    func signIn(using session: WebAuthenticationSession) async {
        signInError = nil
        signingIn = true
        defer { signingIn = false }
        let link = LinkRequest()
        do {
            let callback = try await session.authenticate(
                using: link.url, callbackURLScheme: AppConfig.callbackScheme, preferredBrowserSession: .shared)
            let code = try link.code(from: callback)
            let response = try await LiveAPI.exchange(code: code, verifier: link.verifier)
            guard tokenStore.save(response.token) else {
                signInError = "This iPhone could not store the sign-in. Try again."
                return
            }
            await refreshMe()
        } catch let error as APIError {
            signInError = error == .offline ? "\(ErrorText.offlineTitle). \(ErrorText.offlineMessage)" : ErrorText.describe(error)
        } catch is LinkRequest.CallbackError {
            signInError = "The sign-in did not finish. Try again."
        } catch {
            // The user closed the browser window: nothing to report.
        }
    }

    func signOut() async {
        if let token = tokenStore.load(), !isSample {
            do {
                try await revoke(token)
            } catch APIError.unauthenticated {
            } catch {
                pendingRevocation.save(token)
                signOutNotice = "This iPhone is signed out, but macros could not unlink it yet. The app tries again when it reaches macros."
            }
        }
        tokenStore.delete()
        me = nil
        chat.signedOut()
        phase = .signedOut
        WidgetCenter.shared.reloadAllTimelines()
    }

    func handleUnauthenticated() {
        tokenStore.delete()
        me = nil
        chat.signedOut()
        phase = .signedOut
        WidgetCenter.shared.reloadAllTimelines()
    }

    // MARK: Health

    private func didSignIn() async {
        #if DEBUG
        if SampleScreen.current == .health { showsHealthOnboarding = true; return }
        if isSample {
            await health.refreshAccess()
            await health.syncAll()
            return
        }
        #endif
        if health.needsOnboarding {
            showsHealthOnboarding = true
        } else {
            await health.refreshAccess()
            await health.syncAll()
        }
    }

    // Return to the foreground: entries logged through Claude or the web show up, and reach Health.
    func becameActive() async {
        await retryRevocation()
        guard phase == .signedIn else {
            if phase == .offline { await refreshMe() }
            return
        }
        // A key added on the server turns chat on without a restart of the app.
        if assistantOff, let me = try? await api.me() { self.me = me }
        await diary.load(diary.selectedDate)
        await diary.loadSupplements(diary.selectedDate)
        diary.serverMayHaveChanged()
        guard !isSample else { return }
        await health.refreshAccess()
        await health.syncAll()
    }

    func backgroundRefresh() async {
        BackgroundRefresh.schedule()
        guard phase == .signedIn || tokenStore.load() != nil, !isSample else { return }
        guard await ensureTimeZone() else { return }
        await health.syncAll()
    }

    // Health samples get the meal's hour in the profile zone, so no sync runs without it.
    func ensureTimeZone() async -> Bool {
        if storedTimeZone != nil { return true }
        guard let me = try? await api.me() else { return false }
        self.me = me
        noteTimeZone(me.timeZone)
        return true
    }
}
