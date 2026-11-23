"""以服务专用 dotenv 文件保存模型配置，共用凭证边界和原子更新规则。"""

import os
import re
import stat
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from time import sleep
from urllib.parse import urlsplit

from filelock import FileLock, Timeout

# 记录赋值的边界，保留未知项目、注释和换行。引号内的转义按字符对读取，
# 因此值末尾的反斜杠不会误吞下面一条配置。
ASSIGNMENT = re.compile(
    r"""(?:\A|(?<=[\r\n]))[^\S\r\n]*(?:export[^\S\r\n]+)?"""
    r"""(?P<key>'[^'\r\n]+'|[^=#'\s]+)[^\S\r\n]*"""
    r"""(?:(?P<equals>=[^\S\r\n]*)(?P<value>"""
    r"""'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|"""
    r"""(?!['"])(?:(?![^\S\r\n]+#)[^\r\n])*?))?"""
    r"""[^\S\r\n]*(?:#[^\r\n]*)?(?=\r\n|\n|\r|\Z)"""
)
DOUBLE_QUOTE_ESCAPES = dict(zip("abfnrtv", "\a\b\f\n\r\t\v", strict=True))


class ModelSettingsError(ValueError):
    """配置或变更不符合要求，提示可安全返回给调用方。"""


@dataclass(frozen=True)
class ModelFields:
    """由应用定义允许持久化的键名，调用方不能自定义键名。"""

    base_url: str
    model: str
    api_key: str
    enabled: str | None = None
    require_key_by_default: bool = False


@dataclass(frozen=True)
class ModelChange:
    base_url: str
    model: str
    api_key: str | None = field(default=None, repr=False)
    clear_api_key: bool = False
    enabled: bool | None = None


@dataclass(frozen=True)
class ModelConfiguration:
    base_url: str
    model: str
    api_key: str = field(repr=False)
    enabled: bool

    def public(self) -> dict[str, str | bool]:
        return {
            "base_url": self.base_url,
            "model": self.model,
            "has_api_key": bool(self.api_key),
            "enabled": self.enabled,
        }


def _origin(url: str) -> tuple[str, str | None, int]:
    parts = urlsplit(url)
    return (
        parts.scheme,
        parts.hostname,
        parts.port or (443 if parts.scheme == "https" else 80),
    )


def _validate(configuration: ModelConfiguration) -> ModelConfiguration:
    url, model, key = configuration.base_url, configuration.model, configuration.api_key
    if url:
        try:
            parts = urlsplit(url)
            if (
                parts.scheme not in ("http", "https")
                or not parts.hostname
                or parts.username is not None
                or parts.port == 0
                or "?" in url
                or "#" in url
                or "\\" in url
                or any(ch.isspace() or not ch.isprintable() for ch in url)
            ):
                raise ValueError
        except ValueError:
            raise ModelSettingsError(
                "请输入不含凭证、查询参数或片段的 HTTP(S) 基础地址。"
            ) from None
    if model and not model.isprintable():
        raise ModelSettingsError("模型标识必须为单行文字。")
    if any(not 33 <= ord(character) <= 126 for character in key):
        raise ModelSettingsError(
            "API Key 只能包含可打印的 ASCII 字符，且不能包含空格。"
        )
    if configuration.enabled and not (url and model):
        raise ModelSettingsError("启用模型需要填写基础地址与模型标识。")
    return configuration


def _decode_value(value: str) -> str:
    if value.startswith("'"):
        return re.sub(r"\\([\\'])", r"\1", value[1:-1])
    if value.startswith('"'):
        return re.sub(
            r"""\\([\\'"abfnrtv])""",
            lambda match: DOUBLE_QUOTE_ESCAPES.get(match[1], match[1]),
            value[1:-1],
        )
    return value


def _rewrite(content: str, updates: dict[str, str]) -> str:
    newline_match = re.search(r"\r\n|\n|\r", content)
    newline = newline_match.group() if newline_match else "\n"
    bom = "\ufeff" if content.startswith("\ufeff") else ""
    content = content.removeprefix("\ufeff")
    output: list[str] = []
    seen: set[str] = set()
    # 使用单引号并转义反斜杠与引号。读取时不做变量插值，原样使用值。
    quoted = {
        key: "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"
        for key, value in updates.items()
    }
    cursor = 0
    for entry in ASSIGNMENT.finditer(content):
        key = entry["key"].strip("'")
        if key not in quoted:
            continue
        seen.add(key)
        if entry["equals"] is None:
            # 无赋值的旧条目也视作显式存在，保留键名后的空白和注释。
            end = entry.end("key")
            output.extend((content[cursor:end], "=", quoted[key]))
            cursor = end
        else:
            start, end = entry.span("value")
            output.extend((content[cursor:start], quoted[key]))
            cursor = end
    output.append(content[cursor:])
    result = "".join(output)
    for key, value in quoted.items():
        if key in seen:
            continue
        if result and not result.endswith(("\r", "\n")):
            result += newline
        result += f"{key}={value}{newline}"
    return bom + result


def _copy_windows_dacl(source: Path, target: Path) -> None:
    """Windows 替换会采用临时文件的权限，先复制原配置文件的访问控制。"""
    import ctypes
    from ctypes import wintypes

    security = ctypes.WinDLL("advapi32", use_last_error=True)
    dacl = 4
    get_security = security.GetFileSecurityW
    get_security.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
    ]
    get_security.restype = wintypes.BOOL
    set_security = security.SetFileSecurityW
    set_security.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.LPVOID]
    set_security.restype = wintypes.BOOL
    size = wintypes.DWORD()
    get_security(str(source), dacl, None, 0, ctypes.byref(size))
    if not size.value:
        raise ctypes.WinError(ctypes.get_last_error())
    descriptor = ctypes.create_string_buffer(size.value)
    if not get_security(str(source), dacl, descriptor, size, ctypes.byref(size)):
        raise ctypes.WinError(ctypes.get_last_error())
    get_control = security.GetSecurityDescriptorControl
    get_control.argtypes = [
        wintypes.LPVOID,
        ctypes.POINTER(wintypes.WORD),
        ctypes.POINTER(wintypes.DWORD),
    ]
    get_control.restype = wintypes.BOOL
    control, revision = wintypes.WORD(), wintypes.DWORD()
    if not get_control(descriptor, ctypes.byref(control), ctypes.byref(revision)):
        raise ctypes.WinError(ctypes.get_last_error())
    # Windows 用独立的标志在替换时保留原有的继承设置。
    dacl |= 0x80000000 if control.value & 0x1000 else 0x20000000
    if not set_security(str(target), dacl, descriptor):
        raise ctypes.WinError(ctypes.get_last_error())


class ModelSettingsStore:
    """无缓存读取已保存值，缺失项才查进程变量和应用默认值。"""

    def __init__(self, path: Path, defaults: dict[str, str] | None = None):
        self.path = path.resolve()
        self.defaults = defaults or {}

    def _content(self) -> str:
        try:
            return self.path.read_bytes().decode("utf-8")
        except FileNotFoundError:
            return ""
        except UnicodeDecodeError:
            raise ModelSettingsError("模型配置文件必须使用 UTF-8 编码。") from None

    def _configuration(
        self, fields: ModelFields, values: dict[str, str]
    ) -> tuple[ModelConfiguration, bool | None]:
        def get(key: str) -> str:
            return values.get(
                key, os.environ.get(key, self.defaults.get(key, ""))
            ).strip()

        url, model, key = (
            get(fields.base_url).rstrip("/"),
            get(fields.model),
            get(fields.api_key),
        )
        enabled = get(fields.enabled).lower() if fields.enabled else ""
        if enabled and enabled not in ("true", "false", "1", "0"):
            raise ModelSettingsError("模型启用状态必须为 true 或 false。")
        auto = bool(url and model and (key or not fields.require_key_by_default))
        explicit = enabled in ("true", "1") if enabled else None
        return ModelConfiguration(
            url, model, key, auto if explicit is None else explicit
        ), explicit

    @staticmethod
    def _values(content: str) -> dict[str, str]:
        return {
            entry["key"].strip("'"): _decode_value(entry["value"] or "")
            for entry in ASSIGNMENT.finditer(content.removeprefix("\ufeff"))
        }

    def read_many(self, *fields: ModelFields) -> tuple[ModelConfiguration, ...]:
        """同一请求同时读取多个模型时，用一份文件快照。"""
        values = self._values(self._content())
        return tuple(_validate(self._configuration(item, values)[0]) for item in fields)

    def read(self, fields: ModelFields) -> ModelConfiguration:
        return self.read_many(fields)[0]

    def _merge(
        self,
        fields: ModelFields,
        old: ModelConfiguration,
        explicit: bool | None,
        change: ModelChange,
    ) -> ModelConfiguration:
        if change.api_key is not None and (not change.api_key or change.clear_api_key):
            raise ModelSettingsError("请填写新 API Key，或单独选择清除。")
        key = (
            ""
            if change.clear_api_key
            else (old.api_key if change.api_key is None else change.api_key)
        )
        url, model = change.base_url.strip().rstrip("/"), change.model.strip()
        enabled = explicit if change.enabled is None else change.enabled
        if enabled is None:
            # 旧配置没有显式启用状态，用新提交的字段继续判断是否可用。
            enabled = bool(url and model and (key or not fields.require_key_by_default))
        result = _validate(ModelConfiguration(url, model, key, enabled))
        if old.api_key and change.api_key is None and not change.clear_api_key:
            try:
                same_origin = bool(old.base_url and result.base_url) and (
                    _origin(old.base_url) == _origin(result.base_url)
                )
            except ValueError:
                same_origin = False
            if not same_origin and old.base_url != result.base_url:
                raise ModelSettingsError(
                    "更换基础地址的来源时，请填写新 API Key 或清除原 API Key。"
                )
        return result

    def candidate(self, fields: ModelFields, change: ModelChange) -> ModelConfiguration:
        """用已保存的凭证补全测试草稿，不将草稿写入配置文件。"""
        old, explicit = self._configuration(fields, self._values(self._content()))
        return self._merge(fields, old, explicit, change)

    def save(self, fields: ModelFields, change: ModelChange) -> ModelConfiguration:
        """锁定一整个读、合并、写过程，防止两个进程的部分更新互相覆盖。"""
        try:
            with FileLock(str(self.path) + ".lock", timeout=5):
                content = self._content()
                old, explicit = self._configuration(fields, self._values(content))
                result = self._merge(fields, old, explicit, change)
                updates = {
                    fields.base_url: result.base_url,
                    fields.model: result.model,
                    fields.api_key: result.api_key,
                }
                if fields.enabled and change.enabled is not None:
                    updates[fields.enabled] = "true" if result.enabled else "false"
                self._write(_rewrite(content, updates))
        except Timeout:
            raise OSError("模型配置正忙，请稍后再试。") from None
        return result

    def _write(self, content: str) -> None:
        # 临时文件与目标同目录，数据落盘后原子替换。读取者可以使用整份旧配置。
        try:
            previous = self.path.stat()
        except FileNotFoundError:
            previous = None
        with tempfile.NamedTemporaryFile(
            mode="wb",
            prefix=f"{self.path.name}.",
            suffix=".tmp",
            dir=self.path.parent,
            delete=False,
        ) as temporary:
            path = Path(temporary.name)
            try:
                if previous is not None:
                    if os.name == "nt":
                        _copy_windows_dacl(self.path, path)
                    else:
                        current = os.fstat(temporary.fileno())
                        if (current.st_uid, current.st_gid) != (
                            previous.st_uid,
                            previous.st_gid,
                        ):
                            os.fchown(
                                temporary.fileno(), previous.st_uid, previous.st_gid
                            )
                    path.chmod(stat.S_IMODE(previous.st_mode))
                temporary.write(content.encode("utf-8"))
                temporary.flush()
                os.fsync(temporary.fileno())
                temporary.close()
                # Windows 的普通读取可能短暂持有不共享删除权限的句柄。
                for attempt in range(6):
                    try:
                        path.replace(self.path)
                        break
                    except OSError as exc:
                        if (
                            getattr(exc, "winerror", None) not in (5, 32)
                            or attempt == 5
                        ):
                            raise
                        sleep(0.025 * (attempt + 1))
            finally:
                temporary.close()
                if os.name == "nt" and path.exists():
                    path.chmod(stat.S_IWRITE)
                path.unlink(missing_ok=True)
