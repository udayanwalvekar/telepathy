// Telepathy's release key. It's made inside this Mac's Secure Enclave and can never leave it: the file on disk is only
// a handle this one chip can use, and the chip signs with it only after the maker's Touch ID (never the Mac's password).
// So a stolen GitHub login, a copied folder or a program running on this Mac can't sign a release.
//
//   telepathy-release keygen <dir> [test]        makes the key, prints its public half (PEM). It never replaces one.
//                                                `test`: a throwaway key that signs without Touch ID
//   telepathy-release sign   <dir> <manifest>    prints the signature (64 raw bytes, base64) over the manifest's exact
//                                                bytes. Touch ID says which version, commit and package it's for,
//                                                read from the very bytes that get signed
//
// P-256 with SHA-256, which every Node that Telepathy runs on can check (src/releases.js). Compiled by
// scripts/release.sh each time it's used; only Apple's CryptoKit does any cryptography here.
import CryptoKit
import Foundation
import LocalAuthentication

let signedAs = "telepathy release v1\n" // the same words as SIGNED_AS in src/releases.js

func die(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func keygen(_ dir: URL, test: Bool) throws {
    let files = FileManager.default
    let key = dir.appendingPathComponent("release.key")
    guard !files.fileExists(atPath: key.path) else { die("a release key is already in \(dir.path); it was left as it is") }
    try files.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let made: SecureEnclave.P256.Signing.PrivateKey
    if test {
        made = try SecureEnclave.P256.Signing.PrivateKey()
    } else {
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .biometryAny], &error)
        else { die("the key's Touch ID rule couldn't be made: \(String(describing: error))") }
        made = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
    }
    // .withoutOverwriting: if another run made one in this instant, that one stays.
    let pem = made.publicKey.pemRepresentation + "\n"
    try made.dataRepresentation.write(to: key, options: .withoutOverwriting)
    try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: key.path)
    try Data(pem.utf8).write(to: dir.appendingPathComponent("public.pem"))
    if test { try Data().write(to: dir.appendingPathComponent("test")) }
    print(pem, terminator: "")
}

func sign(_ dir: URL, _ manifestPath: String) throws {
    let manifest = try Data(contentsOf: URL(fileURLWithPath: manifestPath)) // read once: shown and signed from here
    guard let says = try JSONSerialization.jsonObject(with: manifest) as? [String: Any],
          let version = says["version"] as? String, let commit = says["commit"] as? String, let sha = says["sha256"] as? String
    else { die("that isn't a release manifest") }
    let what = "sign Telepathy \(version), commit \(commit.prefix(7)), package \(sha.prefix(12))"
    let blob = try Data(contentsOf: dir.appendingPathComponent("release.key"))
    let key: SecureEnclave.P256.Signing.PrivateKey
    if FileManager.default.fileExists(atPath: dir.appendingPathComponent("test").path) {
        key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob)
    } else {
        let context = LAContext()
        let answered = DispatchSemaphore(value: 0)
        var yes = false
        var why = "no answer"
        context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: what) { ok, error in
            yes = ok
            if let error { why = error.localizedDescription }
            answered.signal()
        }
        answered.wait()
        guard yes else { die("not signed: \(why)") }
        key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob, authenticationContext: context)
    }
    print(try key.signature(for: Data(signedAs.utf8) + manifest).rawRepresentation.base64EncodedString())
}

let words = CommandLine.arguments
do {
    guard SecureEnclave.isAvailable else { die("this Mac has no Secure Enclave") }
    if words.count >= 3, words[1] == "keygen", words.count == 3 || (words.count == 4 && words[3] == "test") {
        try keygen(URL(fileURLWithPath: words[2], isDirectory: true), test: words.count == 4)
    } else if words.count == 4, words[1] == "sign" {
        try sign(URL(fileURLWithPath: words[2], isDirectory: true), words[3])
    } else {
        die("usage: telepathy-release keygen <dir> [test] | sign <dir> <manifest>")
    }
} catch {
    die("failed: \(error.localizedDescription)")
}
