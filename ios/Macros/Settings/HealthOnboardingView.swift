import SwiftUI

struct HealthOnboardingView: View {
    @Environment(AppModel.self) private var app
    @Environment(HealthSync.self) private var health

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 24) {
                    Image(systemName: "heart.fill")
                        .font(.system(size: 40))
                        .foregroundStyle(.white, .red)
                        .frame(width: 76, height: 76)
                        .background(.red.gradient, in: .rect(cornerRadius: 20))
                        .padding(.top, 40)
                    Text("Connect Apple Health")
                        .font(.largeTitle.bold())
                        .multilineTextAlignment(.center)
                    group("macros writes", rows: [
                        ("fork.knife", "Each diary entry", "Energy, protein, carbs, fat, fibre, sugars, saturated fat, sodium"),
                        ("drop.fill", "Water", nil),
                    ])
                    group("macros reads", rows: [
                        ("flame.fill", "Active energy", "Becomes Exercise in the diary"),
                        ("figure.walk", "Resting energy, steps, weight", nil),
                    ])
                    Text("Next, iOS asks about each type. You can change them later in the Health app.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 4)
                }
                .padding(.horizontal, 20)
            }
            VStack(spacing: 12) {
                Button {
                    finish(connect: true)
                } label: {
                    Text("Continue").font(.headline).frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glassProminent)
                Button("Not now") { finish(connect: false) }
                    .font(.headline)
                    .buttonStyle(.borderless)
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 16)
        }
        .background(Color.appBackground)
    }

    private func group(_ title: String, rows: [(String, String, String?)]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .padding(.leading, 16)
            VStack(spacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                    HStack(alignment: .center, spacing: 14) {
                        Image(systemName: row.0)
                            .foregroundStyle(Color.tint)
                            .frame(width: 28)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(row.1)
                            if let sub = row.2 {
                                Text(sub).font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    if index < rows.count - 1 {
                        Divider().padding(.leading, 58)
                    }
                }
            }
            .background(Color.card, in: .rect(cornerRadius: 22))
        }
    }

    private func finish(connect: Bool) {
        app.showsHealthOnboarding = false
        Task { await health.finishOnboarding(connect: connect) }
    }
}
