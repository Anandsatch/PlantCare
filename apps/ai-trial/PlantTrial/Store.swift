import Foundation
import Security
import UIKit

/// Who got it right, as judged by the person holding the plant.
enum Verdict: String, CaseIterable, Identifiable {
    case apple = "Apple", google = "Google", both = "Both", neither = "Neither"
    var id: Self { self }
}

enum Tally {
    static func count(_ verdict: Verdict) -> Int { UserDefaults.standard.integer(forKey: key(verdict)) }
    static func change(_ verdict: Verdict, by step: Int) {
        UserDefaults.standard.set(max(0, count(verdict) + step), forKey: key(verdict))
    }
    private static func key(_ verdict: Verdict) -> String { "tally." + verdict.rawValue }
}

enum Password {
    private static let item: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword,
        kSecAttrService: "PlantCare trial",
        kSecAttrAccount: "garden",
    ]

    static func load() -> String {
        var found: CFTypeRef?
        let query = item.merging([kSecReturnData: true]) { $1 }
        guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess, let data = found as? Data
        else { return "" }
        return String(decoding: data, as: UTF8.self)
    }

    static func save(_ password: String) {
        SecItemDelete(item as CFDictionary)
        guard !password.isEmpty else { return }
        SecItemAdd(item.merging([kSecValueData: Data(password.utf8)]) { $1 } as CFDictionary, nil)
    }
}

extension UIImage {
    /// Same limit as the web app: 1024 pixels on the long side, upright, without the photo's location.
    func trialJPEG() -> Data? {
        let scale = min(1, 1024 / max(size.width * self.scale, size.height * self.scale))
        let target = CGSize(width: size.width * self.scale * scale, height: size.height * self.scale * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        return UIGraphicsImageRenderer(size: target, format: format).jpegData(withCompressionQuality: 0.78) { _ in
            draw(in: CGRect(origin: .zero, size: target))
        }
    }
}
