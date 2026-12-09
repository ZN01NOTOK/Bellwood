import Darwin
import Foundation

enum DesktopLog {
    /// The log captures daemon stdout and stderr, so the directory, the log, and every rotation stay owner-only, including ones older builds left 0755/0644.
    static func openOwnerOnly(atPath path: String, maxBytes: Int, rotatedFiles: Int) -> FileHandle? {
        let fm = FileManager.default
        let logDir = (path as NSString).deletingLastPathComponent
        try? fm.createDirectory(atPath: logDir, withIntermediateDirectories: true)
        restrictToOwner(logDir, mode: 0o700)
        let backups = stride(from: 1, through: rotatedFiles, by: 1).map { "\(path).\($0)" }
        for file in [path] + backups { restrictToOwner(file, mode: 0o600) }
        if rotatedFiles > 0,
           let size = (try? fm.attributesOfItem(atPath: path))?[.size] as? Int,
           size >= maxBytes {
            for idx in stride(from: rotatedFiles, through: 1, by: -1) {
                let dst = "\(path).\(idx)"
                let src = idx == 1 ? path : "\(path).\(idx - 1)"
                try? fm.removeItem(atPath: dst)
                if fm.fileExists(atPath: src) {
                    try? fm.moveItem(atPath: src, toPath: dst)
                }
            }
        }
        let fd = Darwin.open(path, O_WRONLY | O_CREAT | O_APPEND, 0o600)
        guard fd >= 0 else { return nil }
        return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }

    private static func restrictToOwner(_ path: String, mode: mode_t) {
        var info = stat()
        // lstat so a symlink is left alone: chmod would follow it and change the target instead.
        guard lstat(path, &info) == 0, (info.st_mode & S_IFMT) != S_IFLNK, (info.st_mode & 0o777) != mode else { return }
        chmod(path, mode)
    }
}
