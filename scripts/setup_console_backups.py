"""Manage console archives inside a cluster- and database-specific directory."""
import re
import stat
from subprocess import CalledProcessError

from setup_console_database import backup, validate_archive


def local_path(path, is_directory=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    kind = stat.S_ISDIR if is_directory else stat.S_ISREG
    if (not kind(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or (not is_directory and info.st_nlink != 1)):
        raise SystemExit(f"备份路径类型不安全：{path}")
    return True


class RevisionBackups:
    def __init__(self, directory, identity, oid, container):
        cluster = identity.split("/", 1)[0]
        if not cluster.isdecimal() or not str(oid).isdecimal():
            raise SystemExit("无法识别备份所属的数据库。")
        self.directory = directory / f"managed-{cluster}-{oid}"
        self.container = container
        for path in (directory.parent, directory, self.directory):
            if not local_path(path, is_directory=True):
                path.mkdir(mode=0o700)

    def slot(self, revision):
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", revision):
            raise SystemExit("无法识别备份版本。")
        archive = self.directory / f"{revision}.dump"
        owner = archive.with_suffix(".owner")
        pending = archive.with_suffix(".pending")
        signature = f"robot-console-backup-v1 {self.directory.name} {revision}\n".encode("ascii")
        return archive, owner, pending, signature

    def mark_pending(self, revision):
        archive, owner, pending, signature = self.slot(revision)
        has_owner = local_path(owner)
        owned = has_owner and owner.read_bytes() == signature
        has_archive = local_path(archive)
        if (has_owner or has_archive) and not owned:
            raise SystemExit(f"版本 {revision} 的备份路径已被其他文件占用。")
        if not owned:
            with owner.open("xb") as stream:
                stream.write(signature)
        if not local_path(pending):
            pending.touch(exist_ok=False)
        return archive

    def protect(self, database, revision, refresh=False):
        archive, owner, pending, signature = self.slot(revision)
        owned = local_path(owner) and owner.read_bytes() == signature
        if not refresh and not local_path(pending) and owned and local_path(archive):
            try:
                validate_archive(self.container, archive)
                return
            except CalledProcessError:
                print(f"将重新生成无法通过校验的备份：{archive}", flush=True)
        backup(self.container, database, self.mark_pending(revision))
        pending.unlink()

    def prune(self, history):
        eligible = []
        for revision in history:
            archive, owner, pending, signature = self.slot(revision)
            if (owner.is_symlink() or archive.is_symlink() or pending.exists() or pending.is_symlink()
                    or not owner.is_file() or not archive.is_file()):
                continue
            if local_path(owner) and owner.read_bytes() == signature and local_path(archive):
                validate_archive(self.container, archive)
                eligible.append((archive, owner, signature))
        for archive, owner, signature in eligible[2:]:
            local_path(self.directory.parent, is_directory=True)
            if (local_path(self.directory, is_directory=True) and local_path(archive)
                    and local_path(owner) and owner.read_bytes() == signature):
                archive.unlink()
                owner.unlink()
