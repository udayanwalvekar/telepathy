// A person's Touch ID, for the three things on this laptop that take it: switching Code Red on (convex/codeRed.ts checks what
// it signs), changing the list of projects agents may speak up about (convex/speakUp.ts does) and letting tasks run by
// themselves here (src/runner.js does). src/touch-id.js runs this. The key is made inside this Mac's Secure Enclave and can't leave it:
// the file on disk is only a handle this one chip can use, and the chip signs only after a finger on the sensor, never
// for the Mac's password.
//
//   Telepathy key <dir>                                            the key's public half; made the first time
//   Telepathy on  <dir> <board> <team> <version> <activation>      asks for the finger, then signs that this board's
//                                                                  switch, as it is now, goes on
//   Telepathy project <dir> <board> <team> <add|remove> <address>  asks for the finger, then signs that this project goes
//                                                                  on that board's list, or comes off it
//   Telepathy runs <dir> <laptop> <tools>                          asks for the finger, then signs that tasks may run by
//                                                                  themselves on this laptop, with these connected tools
//                                                                  (a JSON list; the window names them)
//
// It answers in one line of JSON. Exit 2: this Mac can't use Touch ID now. Exit 3: the person didn't agree.
// Named "Telepathy" when it's compiled, because the window shows the program's name.
import CryptoKit
import Foundation
import LocalAuthentication

func end(_ code: Int32, _ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

func answer(_ body: [String: Any]) throws {
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: body) + Data("\n".utf8))
}

let words = CommandLine.arguments
guard words.count == 3 && words[1] == "key" || words.count == 7 && (words[1] == "on" || words[1] == "project") || words.count == 5 && words[1] == "runs"
else { end(1, "usage: key <dir> | on <dir> <board> <team> <version> <activation> | project <dir> <board> <team> <add|remove> <address> | runs <dir> <laptop> <tools>") }
/// A name as the window shows it: no control characters, and not too long.
func plain(_ name: String, _ most: Int) -> String {
    String(name.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }.prefix(most).map(Character.init))
}
let file = URL(fileURLWithPath: words[2], isDirectory: true).appendingPathComponent("key")
let finger = LAContext()
finger.localizedFallbackTitle = "" // no "use password" button: only a finger will do
var why: NSError?
let ready = finger.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &why)
guard SecureEnclave.isAvailable, ready else { end(2, why?.localizedDescription ?? "no Touch ID") }

do {
    if words[1] == "key" {
        let key: SecureEnclave.P256.Signing.PrivateKey
        if let saved = try? Data(contentsOf: file) {
            key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: saved)
        } else {
            var error: Unmanaged<CFError>?
            guard let rule = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .biometryAny], &error)
            else { end(1, "the key's Touch ID rule couldn't be made") }
            key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: rule)
            // .withoutOverwriting: if another run made one in this instant, that one stays.
            try key.dataRepresentation.write(to: file, options: .withoutOverwriting)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        }
        try answer(["public_key": key.publicKey.derRepresentation.base64EncodedString()])
    } else {
        let reason: String, signed: [String]
        if words[1] == "on" {
            let team = plain(words[4], 80)
            reason = "switch Code Red ON for \(team)"
            signed = ["TP-CODE-RED-ON-1", words[3], words[5], words[6]] // codeRedOnText in src/crypto.js
        } else if words[1] == "project" {
            // The window shows the whole address it signs, or none of it: one that isn't plain is turned away.
            let project = words[6]
            guard ["add", "remove"].contains(words[5]), project.range(of: "^[a-z0-9._~/-]{1,200}\\z", options: .regularExpression) != nil
            else { end(1, "not a project's address") }
            let team = plain(words[4], 40)
            reason = words[5] == "add" ? "let agents on \(team) speak up about \(project)" : "stop agents on \(team) speaking up about \(project)"
            signed = ["TP-PROJECT-1", words[3], words[5], project] // projectText in src/crypto.js
        } else {
            guard let tools = try? JSONDecoder().decode([String].self, from: Data(words[4].utf8)) else { end(1, "the tools aren't a list") }
            let named = tools.map { plain($0, 40) }.joined(separator: ", ")
            reason = "let teammates’ tasks run by themselves on this Mac" + (tools.isEmpty ? "" : ", with your \(named)")
            signed = ["TP-RUNS-ON-1", words[3], words[4]] // runsOnText in src/crypto.js
        }
        let answered = DispatchSemaphore(value: 0)
        var yes = false
        finger.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) { ok, _ in
            yes = ok
            answered.signal()
        }
        // Nobody there for a minute, or the command that asked is gone: the window goes away.
        let asker = getppid(), latest = Date().addingTimeInterval(60)
        while answered.wait(timeout: .now() + 0.5) == .timedOut {
            if Date() > latest || getppid() != asker {
                finger.invalidate()
                break
            }
        }
        guard yes else { end(3, "not agreed") }
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: Data(contentsOf: file), authenticationContext: finger)
        let at = Int(Date().timeIntervalSince1970 * 1000) // stamped after the finger, so a slow one isn't an old one
        let text = (signed + [String(at)]).joined(separator: "\n")
        try answer(["at": at, "sig": key.signature(for: Data(text.utf8)).rawRepresentation.base64EncodedString()])
    }
} catch {
    end(1, error.localizedDescription)
}
