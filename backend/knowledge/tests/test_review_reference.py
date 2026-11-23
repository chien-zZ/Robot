"""复核客户端仅使用本机 Hub 读片段，并尝试注销自身会话。"""

import io
import json
import sys

import httpx
import pytest

from myproject_kb import review_reference

DOCUMENT = "a" * 32
REFERENCE = f"/knowledge/documents/{DOCUMENT}/chunks/1"
ENTER = "/api/v1/auth/enter"
LOGOUT = "/api/v1/auth/logout"
CHUNK = f"/api/v1{REFERENCE}"
PAYLOAD = {
    "document_id": DOCUMENT,
    "ordinal": 1,
    "filename": "\x1b[31m制度.md",
    "folder_path": ["采购", "合同"],
    "text": "三日内办结。\n\t原文\x07",
    "page": None,
    "line_start": 3,
    "line_end": 5,
    "url": "https://example.invalid/不要请求",
}


@pytest.fixture
def hub(monkeypatch):
    """替身检查固定地址、认证顺序和 Cookie 隔离。"""
    calls = []
    client = httpx.Client

    def install(*, enter=None, chunk=None, logout=None, batch=None):
        if enter is None:
            enter = httpx.Response(200, headers={"Set-Cookie": "session=temporary; Path=/"})
        if chunk is None:
            chunk = httpx.Response(200, json=PAYLOAD)
        if logout is None:
            logout = httpx.Response(200, json={"ok": True})

        def handle(request):
            assert request.url.host == "127.0.0.1"
            assert request.url.port == 18888
            assert not request.url.query
            assert "authorization" not in request.headers
            calls.append((request.method, request.url.path))
            if request.url.path == ENTER:
                assert "cookie" not in request.headers
                assert json.loads(request.content) == {"code": "dummy-invite"}
                return enter
            assert request.headers["cookie"] == "session=temporary"
            if batch is not None and request.method == "GET":
                result = batch[request.url.path]
                if isinstance(result, BaseException):
                    raise result
                return result
            if request.url.path == CHUNK:
                if isinstance(chunk, BaseException):
                    raise chunk
                return chunk
            assert request.url.path == LOGOUT
            return logout

        def factory(**kwargs):
            assert kwargs["trust_env"] is False
            assert kwargs["follow_redirects"] is False
            return client(transport=httpx.MockTransport(handle), **kwargs)

        monkeypatch.setattr(review_reference.httpx, "Client", factory)
        return calls

    return install


def invoke(monkeypatch, *args):
    monkeypatch.setattr(sys, "stdin", io.StringIO("dummy-invite\n"))
    return review_reference.main(["--invite-stdin", "--hub-port", "18888", *args])


def test_success(hub, monkeypatch, capsys):
    calls = hub()
    assert invoke(monkeypatch, REFERENCE) == 0
    assert calls == [("POST", ENTER), ("GET", CHUNK), ("POST", LOGOUT)]
    out, err = capsys.readouterr()
    assert out == (
        "文件名：\\x1b[31m制度.md\n"
        "当前分类：采购 / 合同\n"
        "行号：3–5\n"
        "原文：\n三日内办结。\n\t原文\\x07\n"
    )
    assert not err


def test_paste_reference_and_hidden_invite(hub, monkeypatch, capsys):
    hub(
        chunk=httpx.Response(
            200,
            json={
                **PAYLOAD,
                "folder_path": [],
                "page": 2,
                "line_start": None,
                "line_end": None,
            },
        )
    )
    stdin = io.StringIO(f"{REFERENCE}\n")
    monkeypatch.setattr(stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys, "stdin", stdin)
    monkeypatch.setattr(review_reference, "getpass", lambda prompt: "dummy-invite")
    assert review_reference.main(["--hub-port", "18888"]) == 0
    out, err = capsys.readouterr()
    assert "当前分类：根目录\n页码：2\n原文：" in out
    assert "请粘贴复核引用：" in err


@pytest.mark.parametrize(
    "reference",
    [
        f"http://127.0.0.1{REFERENCE}",
        f"//example.invalid{REFERENCE}",
        f"{REFERENCE}?checklist=secret",
        f"{REFERENCE}#x",
        f"{REFERENCE}\n",
        REFERENCE.replace(DOCUMENT, DOCUMENT.upper()),
        *(
            REFERENCE[:-1] + ordinal
            for ordinal in ("0", "01", "+1", "8193", "99999", "%31", "../1")
        ),
    ],
)
def test_invalid_reference_never_connects(reference, hub, monkeypatch, capsys):
    calls = hub()
    assert invoke(monkeypatch, reference) == 2
    assert not calls
    assert reference not in capsys.readouterr().err


def test_failed_invite(hub, monkeypatch, capsys):
    calls = hub(enter=httpx.Response(401, text="dummy-invite"))
    assert invoke(monkeypatch, REFERENCE) == 3
    assert calls == [("POST", ENTER)]
    assert "dummy-invite" not in capsys.readouterr().err


@pytest.mark.parametrize("status", [403, 404])
def test_unreadable_or_stale_is_indistinguishable(status, hub, monkeypatch, capsys):
    calls = hub(chunk=httpx.Response(status, text="响应详情"))
    assert invoke(monkeypatch, REFERENCE) == 4
    assert calls[-1] == ("POST", LOGOUT)
    assert capsys.readouterr().err == "引用已失效或当前邀请码无权读取。\n"


@pytest.mark.parametrize(
    ("chunk", "exit_code"),
    [
        (httpx.Response(302, headers={"Location": "https://example.invalid/"}), 1),
        (httpx.Response(200, text="错误响应"), 1),
        (httpx.Response(200, json={**PAYLOAD, "ordinal": 2}), 1),
        (httpx.Response(200, json={**PAYLOAD, "page": True}), 1),
        (httpx.ReadTimeout("dummy-invite"), 1),
        (KeyboardInterrupt(), 130),
    ],
)
def test_request_failure_still_logs_out(chunk, exit_code, hub, monkeypatch, capsys):
    calls = hub(chunk=chunk)
    assert invoke(monkeypatch, REFERENCE) == exit_code
    assert calls == [("POST", ENTER), ("GET", CHUNK), ("POST", LOGOUT)]
    out, err = capsys.readouterr()
    assert not out
    assert "dummy-invite" not in err


def test_logout_failure_reports_uncertainty(hub, monkeypatch, capsys):
    calls = hub(logout=httpx.Response(503))
    assert invoke(monkeypatch, REFERENCE) == 1
    assert calls[-1] == ("POST", LOGOUT)
    assert "本次复核会话未能确认注销。" in capsys.readouterr().err


def invoke_batch(monkeypatch, stdin, *args):
    monkeypatch.setattr(sys, "stdin", io.StringIO(stdin))
    return review_reference.main(["--batch", "--invite-stdin", "--hub-port", "18888", *args])


def test_batch_reuses_one_session_and_reports_unreadable_in_order(hub, monkeypatch, capsys):
    """两种不可读状态均省略响应正文，重复项只读取一次。"""
    refs = [f"{REFERENCE[:-1]}{ordinal}" for ordinal in (2, 3, 1, 4)]
    paths = [f"/api/v1{ref}" for ref in refs]
    calls = hub(
        batch={
            paths[0]: httpx.Response(200, json={**PAYLOAD, "ordinal": 2, "text": "第一段"}),
            paths[1]: httpx.Response(403, text="私有正文"),
            paths[2]: httpx.Response(404, text="原文件名"),
            paths[3]: httpx.Response(200, json={**PAYLOAD, "ordinal": 4, "text": "第四段"}),
        }
    )
    stdin = "\r\n".join([refs[0], refs[1], refs[0], *refs[2:], "", "dummy-invite", ""])
    assert invoke_batch(monkeypatch, stdin) == 4
    assert calls == [("POST", ENTER), *(("GET", path) for path in paths), ("POST", LOGOUT)]
    out, err = capsys.readouterr()
    assert out.index("引用 1：") < out.index("第一段") < out.index("引用 4：") < out.index("第四段")
    assert "引用 2" not in out and "引用 3" not in out
    assert err.splitlines() == [
        "请逐行粘贴复核引用，输入空行结束：",
        "引用 2：引用已失效或当前邀请码无权读取。",
        "引用 3：引用已失效或当前邀请码无权读取。",
        "复核完成：共 4 条，成功 2 条，不可读取 2 条。",
    ]
    for secret in ("dummy-invite", "私有正文", "原文件名", *refs):
        assert secret not in out + err


def test_batch_reads_hidden_invite_once(hub, monkeypatch, capsys):
    calls = hub()
    stdin = io.StringIO(f"{REFERENCE}\n{REFERENCE}\n\n")
    monkeypatch.setattr(stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys, "stdin", stdin)
    prompts = []

    def hidden_invite(prompt):
        prompts.append(prompt)
        return "dummy-invite"

    monkeypatch.setattr(review_reference, "getpass", hidden_invite)
    assert review_reference.main(["--batch", "--hub-port", "18888"]) == 0
    assert len(prompts) == 1
    assert calls == [("POST", ENTER), ("GET", CHUNK), ("POST", LOGOUT)]
    assert "复核完成：共 1 条，成功 1 条，不可读取 0 条。" in capsys.readouterr().err


@pytest.mark.parametrize(
    "references",
    [
        "\n",
        f"{REFERENCE}\n",
        f"{REFERENCE}\n{REFERENCE}?code=secret\n\n",
        f"{REFERENCE}\n{REFERENCE} \n\n",
        f"{REFERENCE}\n{REFERENCE}\r\r\n\n",
        f"{REFERENCE}\n{'a' * 128}\n\n",
        "\n".join(f"{REFERENCE[:-1]}{ordinal}" for ordinal in range(1, 130)) + "\n\n",
    ],
)
def test_batch_rejects_invalid_input_before_login(references, hub, monkeypatch, capsys):
    calls = hub()
    assert invoke_batch(monkeypatch, references) == 2
    assert not calls
    assert "secret" not in capsys.readouterr().err


def test_batch_limit_counts_distinct_references(hub, monkeypatch, capsys):
    refs = [f"{REFERENCE[:-1]}{ordinal}" for ordinal in range(1, 129)]
    calls = hub(
        batch={
            f"/api/v1{ref}": httpx.Response(200, json={**PAYLOAD, "ordinal": ordinal})
            for ordinal, ref in enumerate(refs, 1)
        }
    )
    stdin = "\n".join([*refs, refs[0], "", "dummy-invite", ""])
    assert invoke_batch(monkeypatch, stdin) == 0
    assert calls == [("POST", ENTER), *(("GET", f"/api/v1{ref}") for ref in refs), ("POST", LOGOUT)]
    assert "复核完成：共 128 条，成功 128 条，不可读取 0 条。" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("failure", "exit_code", "message"),
    [
        (httpx.Response(401, text="dummy-invite"), 3, "邀请码或会话不可用。"),
        (httpx.ReadTimeout("dummy-invite"), 1, "无法连接本机 Hub，或请求超时。"),
    ],
)
def test_batch_fatal_error_stops_fetching_and_logs_out(
    failure, exit_code, message, hub, monkeypatch, capsys
):
    second = f"{REFERENCE[:-1]}2"
    third = f"{REFERENCE[:-1]}3"
    calls = hub(batch={CHUNK: httpx.Response(404), f"/api/v1{second}": failure})
    stdin = f"{REFERENCE}\n{second}\n{third}\n\ndummy-invite\n"
    assert invoke_batch(monkeypatch, stdin) == exit_code
    assert calls == [("POST", ENTER), ("GET", CHUNK), ("GET", f"/api/v1{second}"), ("POST", LOGOUT)]
    out, err = capsys.readouterr()
    assert not out
    assert message in err
    assert "dummy-invite" not in err
