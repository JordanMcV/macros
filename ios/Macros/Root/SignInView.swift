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
    @Environment(AppModel.self) private var app
    @Environment(\.openURL) private var openURL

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
                Button {
                    openURL(URL(string: "tailscale://")!)
                } label: {
                    Text("Open Tailscale")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glassProminent)
                Button {
                    Task { await app.refreshMe() }
                } label: {
                    Text("Try again")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glass)
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.appBackground)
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
