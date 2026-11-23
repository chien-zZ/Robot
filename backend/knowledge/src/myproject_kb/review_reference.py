"""使用一次独立的 Hub 会话，在终端复核知识库原文。"""

import argparse
import re
import sys
import unicodedata
import warnings
from getpass import GetPassWarning, getpass

import httpx
from pydantic import BaseModel, ConfigDict, PositiveInt, ValidationError

from myproject_kb.parsing import MARKDOWN_MAX_CHUNKS

REFERENCE = re.compile(r"/knowledge/documents/([0-9a-f]{32})/chunks/([1-9][0-9]{0,3})")
AUTH = "/api/v1/auth"
MAX_BATCH_REFERENCES = 128
UNREADABLE = "引用已失效或当前邀请码无权读取。"
type Reference = tuple[str, int]


class ReviewError(Exception):
    """携带允许直接显示给用户的固定提示和退出码。"""

    def __init__(self, message: str, exit_code: int = 1) -> None:
        super().__init__(message)
        self.exit_code = exit_code


class ReferenceParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        # argparse 默认会回显未经验证的参数，可能泄露误粘贴的凭据或地址。
        raise ReviewError("参数无效，请用 --help 查看用法。", 2)


class Chunk(BaseModel):
    """校验复核所需字段，忽略响应中的链接等其他数据。"""

    model_config = ConfigDict(strict=True)

    document_id: str
    ordinal: PositiveInt
    filename: str
    folder_path: list[str]
    text: str
    page: PositiveInt | None
    line_start: PositiveInt | None
    line_end: PositiveInt | None


def terminal_text(value: str, *, multiline: bool = False) -> str:
    """用可见转义显示终端控制字符，正文保留换行与缩进。"""
    return "".join(
        char
        if (multiline and char in "\n\t")
        or unicodedata.category(char) not in {"Cc", "Cf", "Cs", "Zl", "Zp"}
        else ascii(char)[1:-1]
        for char in value
    )


def display(chunk: Chunk) -> None:
    """显示本次响应中的文件名、当前分类、定位信息和原文。"""
    print(f"文件名：{terminal_text(chunk.filename)}")
    folder = " / ".join(terminal_text(name) for name in chunk.folder_path)
    print(f"当前分类：{folder or '根目录'}")
    if chunk.page is not None:
        print(f"页码：{chunk.page}")
    if chunk.line_start is not None:
        line_range = str(chunk.line_start)
        if chunk.line_end != chunk.line_start:
            line_range += f"–{chunk.line_end}"
        print(f"行号：{line_range}")
    print(f"原文：\n{terminal_text(chunk.text, multiline=True)}")


def fetch_chunk(client: httpx.Client, document_id: str, ordinal: int) -> Chunk | None:
    """通过 Hub 重新核对这一条的读取权限，统一处理失效和无权读取。"""
    path = f"/api/v1/knowledge/documents/{document_id}/chunks/{ordinal}"
    request = client.build_request("GET", path)
    if "cookie" not in request.headers:
        raise ReviewError("本机 Hub 未提供可用会话。")

    response = client.send(request)
    if response.status_code in {403, 404}:
        return None
    if response.status_code == 401:
        raise ReviewError("邀请码或会话不可用。", 3)
    if response.status_code != 200:
        raise ReviewError("本机 Hub 未正常返回引用原文。")

    try:
        chunk = Chunk.model_validate_json(response.content)
    except ValidationError:
        raise ReviewError("本机 Hub 返回的引用格式无效。") from None
    if (
        (chunk.document_id, chunk.ordinal) != (document_id, ordinal)
        or (chunk.line_start is None) != (chunk.line_end is None)
        or (
            chunk.line_start is not None
            and chunk.line_end is not None
            and chunk.line_end < chunk.line_start
        )
    ):
        raise ReviewError("本机 Hub 返回的引用与请求不符。")
    return chunk


def fetch_chunks(
    port: int, code: str, references: list[Reference], *, batch: bool
) -> list[Chunk | None]:
    """只使用指定本机 Hub 的新鲜会话，离开前尝试注销。"""
    chunks = []
    with httpx.Client(
        base_url=f"http://127.0.0.1:{port}", trust_env=False, follow_redirects=False, timeout=10.0
    ) as client:
        try:
            try:
                response = client.post(f"{AUTH}/enter", json={"code": code})
            except (httpx.HTTPError, KeyboardInterrupt):
                # 请求可能已到达 Hub，但没有拿到可供注销的会话。
                if not client.cookies:
                    print("未能确认本次复核会话是否已创建。", file=sys.stderr)
                raise
            if response.status_code in {401, 403}:
                raise ReviewError("邀请码或会话不可用。", 3)
            if response.status_code != 200:
                raise ReviewError("本机 Hub 未正常完成邀请码验证。")

            for document_id, ordinal in references:
                chunk = fetch_chunk(client, document_id, ordinal)
                if chunk is None and not batch:
                    raise ReviewError(UNREADABLE, 4)
                chunks.append(chunk)
        finally:
            if client.cookies:
                pending_error = sys.exception()
                try:
                    request = client.build_request("POST", f"{AUTH}/logout")
                    if "cookie" not in request.headers:
                        raise ReviewError("本次复核会话未能注销。")
                    response = client.send(request)
                    if response.status_code != 200 or response.json() != {"ok": True}:
                        raise ReviewError("本次复核会话未能注销。")
                except (httpx.HTTPError, ValueError, ReviewError, KeyboardInterrupt) as error:
                    print("本次复核会话未能确认注销。", file=sys.stderr)
                    if isinstance(error, KeyboardInterrupt):
                        raise
                    if pending_error is None:
                        raise ReviewError("无法完成复核。") from None
    return chunks


def parse_reference(reference: str) -> Reference:
    """只接受形如知识库复制结果的相对路径，不回显任何无效输入。"""
    match = REFERENCE.fullmatch(reference)
    if not match or int(match[2]) > MARKDOWN_MAX_CHUNKS:
        raise ReviewError("引用格式无效，请粘贴知识库的复核引用。", 2)
    return match[1], int(match[2])


def read_batch() -> list[Reference]:
    """逐行校验并保留首次出现顺序，空行把引用和邀请码分隔开。"""
    print("请逐行粘贴复核引用，输入空行结束：", file=sys.stderr)
    references: dict[Reference, None] = {}
    while True:
        line = sys.stdin.readline(128)
        if not line:
            raise ReviewError("请用空行结束批量引用输入。", 2)
        if line in {"\n", "\r\n"}:
            break
        references[parse_reference(line.removesuffix("\n").removesuffix("\r"))] = None
        if len(references) > MAX_BATCH_REFERENCES:
            raise ReviewError(f"一次最多复核 {MAX_BATCH_REFERENCES} 条不同引用。", 2)
    if not references:
        raise ReviewError("请至少输入一条复核引用。", 2)
    return list(references)


def main(argv: list[str] | None = None) -> int:
    """处理输入和退出状态，所有诊断只使用固定文案。"""
    parser = ReferenceParser(description="通过本机 Hub 复核知识库引用", allow_abbrev=False)
    parser.add_argument("reference", metavar="REFERENCE", nargs="?", help="复制的复核引用")
    parser.add_argument("--batch", action="store_true", help="逐行粘贴多条引用，以空行结束")
    parser.add_argument("--hub-port", type=int, default=18000, help="隔离测试用 Hub 端口")
    parser.add_argument("--invite-stdin", action="store_true", help="从标准输入读取一行邀请码")
    try:
        args = parser.parse_args(argv)
        if not 1 <= args.hub_port <= 65535:
            raise ReviewError("Hub 端口必须在 1–65535 内。", 2)
        if args.batch:
            if args.reference is not None:
                raise ReviewError("使用 --batch 时请从标准输入逐行粘贴引用。", 2)
            references = read_batch()
        else:
            reference = args.reference
            if reference is None:
                print("请粘贴复核引用：", file=sys.stderr)
                reference = sys.stdin.readline(128).rstrip("\r\n")
            references = [parse_reference(reference)]

        if args.invite_stdin:
            code = sys.stdin.readline(130).rstrip("\r\n")
        else:
            # getpass 无法关闭回显时，不接受其读取明文的回退。
            if not sys.stdin.isatty():
                raise ReviewError("请在终端隐藏输入邀请码，或使用 --invite-stdin。", 2)
            with warnings.catch_warnings():
                warnings.simplefilter("error", GetPassWarning)
                code = getpass("请输入邀请码：")
        if not code.strip() or len(code) > 128:
            raise ReviewError("请输入有效长度的邀请码。", 2)

        chunks = fetch_chunks(args.hub_port, code, references, batch=args.batch)
        unreadable = 0
        for index, chunk in enumerate(chunks, 1):
            if chunk is None:
                unreadable += 1
                print(f"引用 {index}：{UNREADABLE}", file=sys.stderr)
            else:
                if args.batch:
                    print(f"引用 {index}：")
                display(chunk)
        if args.batch:
            total = len(chunks)
            print(
                f"复核完成：共 {total} 条，成功 {total - unreadable} 条，不可读取 {unreadable} 条。",
                file=sys.stderr,
            )
        return 4 if unreadable else 0
    except ReviewError as error:
        print(error, file=sys.stderr)
        return error.exit_code
    except (EOFError, GetPassWarning):
        print("无法读取隐藏输入的邀请码。", file=sys.stderr)
        return 2
    except UnicodeError:
        print("终端无法读取或显示这些字符。", file=sys.stderr)
        return 1
    except httpx.HTTPError:
        print("无法连接本机 Hub，或请求超时。", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("复核已取消。", file=sys.stderr)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
