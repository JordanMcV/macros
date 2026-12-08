import AuthenticationServices
import SwiftUI

struct SignInView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.webAuthenticationSession) private var session

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            VStack(spacing: 12) {
                AppMark()
                Text("macros")
                    .font(.largeTitle.bold())
                Text("Your food diary, on your iPhone.")
                    .font(.body)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            VStack(spacing: 12) {
                Button {
                    Task { await app.signIn(using: session) }
                } label: {
                    Label("Sign in with your passkey", systemImage: "person.badge.key")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glassProminent)
                .disabled(app.signingIn)
                Text("Opens macros in a secure Safari window.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                if let notice = app.signOutNotice {
                    Text(notice)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                if let error = app.signInError {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(Color.destructive)
                        .multilineTextAlignment(.center)
                }
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.appBackground)
    }
}

struct OfflineView: View {
    private static let tailscale = URL(string: "tailscale://")!
    @Environment(AppModel.self) private var app
    @Environment(\.openURL) private var openURL
    @State private var tailscaleMissing = false

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            VStack(spacing: 12) {
                Image(systemName: "wifi.slash")
                    .font(.system(size: 44, weight: .medium))
                    .foregroundStyle(.secondary)
                Text(ErrorText.offlineTitle)
                    .font(.title2.bold())
                Text(ErrorText.offlineMessage)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            VStack(spacing: 12) {
                if !tailscaleMissing {
                    Button {
                        openURL(Self.tailscale) { opened in tailscaleMissing = !opened }
                    } label: {
                        buttonText("Open Tailscale")
                    }
                    .buttonStyle(.glassProminent)
                    Button(action: retry) { buttonText("Try again") }
                        .buttonStyle(.glass)
                } else {
                    Button(action: retry) { buttonText("Try again") }
                        .buttonStyle(.glassProminent)
                }
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.appBackground)
    }

    private func retry() {
        Task { await app.refreshMe() }
    }

    private func buttonText(_ text: String) -> some View {
        Text(text)
            .font(.headline)
            .frame(maxWidth: .infinity, minHeight: 36)
    }
}

struct AppMark: View {
    var body: some View {
        Image(systemName: "fork.knife")
            .font(.system(size: 34, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: 76, height: 76)
            .background(Color.tintFill, in: .rect(cornerRadius: 20))
    }
}
