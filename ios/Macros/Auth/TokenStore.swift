import Foundation
import Security

// The app token in the Keychain. AfterFirstUnlockThisDeviceOnly lets the background Health sync
// read it while the phone is locked, and keeps it out of backups. The token sits in the shared
// access group, so the widgets can read it too.
struct TokenStore: Sendable {
    var service = "dev.macros.app"
    var account = "app-token"
    var accessGroup: String? = AppConfig.keychainGroup

    func load() -> String? {
        var query = baseQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
            let data = result as? Data
        else { return nil }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    func save(_ token: String) -> Bool {
        delete()
        var item = baseQuery
        item[kSecValueData as String] = Data(token.utf8)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        if let accessGroup {
            item[kSecAttrAccessGroup as String] = accessGroup
            if SecItemAdd(item as CFDictionary, nil) == errSecSuccess { return true }
            // A build without the shared group entitlement still keeps the app signed in.
            item[kSecAttrAccessGroup as String] = nil
        }
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    func delete() {
        SecItemDelete(baseQuery as CFDictionary)
    }

    // A token saved before the widgets sits in the app's own group, which the widgets cannot read.
    func moveToSharedGroup() {
        guard let accessGroup else { return }
        var query = baseQuery
        query[kSecAttrAccessGroup as String] = accessGroup
        query[kSecReturnData as String] = true
        guard SecItemCopyMatching(query as CFDictionary, nil) == errSecItemNotFound, let token = load() else { return }
        save(token)
    }

    // No access group in the query: a read or delete finds the item in any group the app holds.
    private var baseQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
}
