import json
import os
import sys
from typing import Any

import httpx


API_URL = os.getenv("JOBPILOT_API_URL", "http://127.0.0.1:8002").rstrip("/")


class Api:
    def __init__(self, base_url: str = API_URL) -> None:
        self.client = httpx.Client(base_url=base_url, timeout=30.0)

    def close(self) -> None:
        self.client.close()

    def list_conversations(self) -> list[dict[str, Any]]:
        response = self.client.get("/api/conversations")
        response.raise_for_status()
        return response.json()

    def create_conversation(self, title: str = "新对话") -> dict[str, Any]:
        response = self.client.post("/api/conversations", json={"title": title})
        response.raise_for_status()
        return response.json()

    def patch_conversation(self, conversation_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        response = self.client.patch(f"/api/conversations/{conversation_id}", json=changes)
        response.raise_for_status()
        return response.json()

    def delete_conversation(self, conversation_id: str) -> None:
        response = self.client.delete(f"/api/conversations/{conversation_id}")
        response.raise_for_status()

    def resumes(self) -> list[dict[str, Any]]:
        response = self.client.get("/api/resumes")
        response.raise_for_status()
        return response.json()

    def import_resume(self, path: str) -> dict[str, Any]:
        with open(path, "r", encoding="utf-8") as resume_file:
            source_markdown = resume_file.read()
        response = self.client.post(
            "/api/resumes/import",
            json={"title": os.path.basename(path).removesuffix(".md") or "我的简历", "source_markdown": source_markdown},
        )
        response.raise_for_status()
        return response.json()

    def confirm_resume(self, version_id: str, structured_json: dict[str, Any] | None = None) -> dict[str, Any]:
        response = self.client.post(
            f"/api/resume-versions/{version_id}/confirm",
            json={"structured_json": structured_json} if structured_json is not None else {},
        )
        response.raise_for_status()
        return response.json()

    def use_resume(self, version_id: str) -> dict[str, Any]:
        response = self.client.post(f"/api/resume-versions/{version_id}/use")
        response.raise_for_status()
        return response.json()

    def send(self, conversation_id: str, content: str) -> None:
        with self.client.stream(
            "POST",
            f"/api/conversations/{conversation_id}/messages",
            json={"content": content},
            timeout=None,
        ) as response:
            if response.is_error:
                try:
                    detail = response.json().get("detail", "请求失败")
                except (json.JSONDecodeError, ValueError):
                    detail = "请求失败"
                raise RuntimeError(f"HTTP {response.status_code}: {detail}")

            current_event = "message"
            for line in response.iter_lines():
                if line.startswith("event:"):
                    current_event = line[6:].strip()
                elif line.startswith("data:"):
                    payload = json.loads(line[5:].strip())
                    if current_event == "token":
                        print(payload.get("content", ""), end="", flush=True)
                    elif current_event == "error":
                        raise RuntimeError(payload.get("message", "回复生成失败"))
            print()


HELP = """命令：
  /help                         显示帮助
  /new [标题]                   新建会话
  /chats                        列出会话
  /use <序号或ID>               切换会话
  /rename <标题>                重命名当前会话
  /context                      显示当前会话上下文
  /context set <文本>           设置当前会话上下文
  /context clear                清除当前会话上下文
  /resume import <路径>         导入 Markdown 简历
  /resume show                  查看简历版本
  /resume confirm <版本ID>     确认简历版本
  /resume use <版本ID>         使用已确认版本
  /mode assistant|interview|candidate
                                切换对话模式
  /archive                      归档当前会话
  /delete                       删除当前会话
  /exit                         退出
输入普通文字即可向当前会话发送消息。"""


def _print_conversations(conversations: list[dict[str, Any]], active_id: str | None) -> None:
    if not conversations:
        print("还没有会话。输入 /new 创建一个。")
        return
    for index, conversation in enumerate(conversations, start=1):
        marker = "*" if conversation["id"] == active_id else " "
        print(f"{marker} {index}. {conversation['title']}  [{conversation['id'][:8]}]")


def _find_conversation(conversations: list[dict[str, Any]], selector: str) -> dict[str, Any] | None:
    if selector.isdigit():
        index = int(selector) - 1
        return conversations[index] if 0 <= index < len(conversations) else None
    return next(
        (item for item in conversations if item["id"].startswith(selector)),
        None,
    )


def run(api: Api) -> int:
    conversations = api.list_conversations()
    active = conversations[0] if conversations else None
    print("JobPilot CLI。输入 /help 查看命令。")
    if active:
        print(f"当前会话：{active['title']}")

    while True:
        try:
            raw = input("\njobpilot> ").strip()
        except (EOFError, KeyboardInterrupt):
            print("\n已退出。")
            return 0
        if not raw:
            continue

        try:
            if raw == "/exit":
                return 0
            if raw == "/help":
                print(HELP)
                continue
            if raw == "/chats":
                conversations = api.list_conversations()
                _print_conversations(conversations, active["id"] if active else None)
                continue
            if raw.startswith("/new"):
                title = raw[4:].strip() or "新对话"
                active = api.create_conversation(title)
                print(f"已创建：{active['title']}")
                continue
            if raw.startswith("/use "):
                conversations = api.list_conversations()
                selected = _find_conversation(conversations, raw[5:].strip())
                if selected is None:
                    print("没有找到该会话。用 /chats 查看序号或 ID。")
                else:
                    active = selected
                    print(f"当前会话：{active['title']}")
                continue
            if raw.startswith("/rename "):
                if not active:
                    print("请先创建或选择会话。")
                    continue
                title = raw[8:].strip()
                active = api.patch_conversation(active["id"], {"title": title})
                print(f"已重命名：{active['title']}")
                continue
            if raw == "/context":
                if not active:
                    print("请先创建或选择会话。")
                else:
                    print(active.get("context_text") or "当前会话没有上下文。")
                continue
            if raw.startswith("/context set "):
                if not active:
                    print("请先创建或选择会话。")
                    continue
                active = api.patch_conversation(
                    active["id"], {"context_text": raw[len("/context set ") :]}
                )
                print("已更新当前会话上下文。")
                continue
            if raw == "/context clear":
                if not active:
                    print("请先创建或选择会话。")
                else:
                    active = api.patch_conversation(active["id"], {"context_text": ""})
                    print("已清除当前会话上下文。")
                continue
            if raw.startswith("/resume import "):
                imported = api.import_resume(raw[len("/resume import ") :].strip())
                latest = imported.get("versions", [{}])[0]
                print(f"已导入简历版本：{latest.get('id', 'unknown')}，状态：{latest.get('status', 'unknown')}")
                continue
            if raw == "/resume show":
                resumes = api.resumes()
                if not resumes:
                    print("还没有简历。")
                for resume in resumes:
                    print(f"{resume['title']} | 当前版本：{resume.get('current_version_id') or '未确认'}")
                    for version in resume.get("versions", []):
                        print(f"  - {version['id']} [{version['status']}] {version['created_at']}")
                continue
            if raw.startswith("/resume confirm "):
                version = api.confirm_resume(raw[len("/resume confirm ") :].strip())
                print(f"已确认简历版本：{version['id']}")
                continue
            if raw.startswith("/resume use "):
                resume = api.use_resume(raw[len("/resume use ") :].strip())
                print(f"当前简历版本：{resume.get('current_version_id')}")
                continue
            if raw.startswith("/mode "):
                if not active:
                    print("请先创建或选择会话。")
                    continue
                mode = raw[6:].strip()
                if mode not in {"assistant", "interview", "candidate"}:
                    print("模式应为 assistant、interview 或 candidate。")
                    continue
                active = api.patch_conversation(active["id"], {"mode": mode})
                print(f"模式已切换为 {mode}。")
                continue
            if raw == "/archive":
                if not active:
                    print("请先创建或选择会话。")
                else:
                    api.patch_conversation(active["id"], {"archived": True})
                    active = None
                    print("已归档当前会话。")
                continue
            if raw == "/delete":
                if not active:
                    print("请先创建或选择会话。")
                    continue
                confirmation = input(f"确认删除“{active['title']}”？输入 y 确认：").strip().lower()
                if confirmation == "y":
                    api.delete_conversation(active["id"])
                    print("已删除当前会话。")
                    active = None
                continue

            if raw.startswith("/"):
                print("未知命令。输入 /help 查看命令。")
                continue

            if active is None:
                active = api.create_conversation()
            api.send(active["id"], raw)
            conversations = api.list_conversations()
            active = next((item for item in conversations if item["id"] == active["id"]), active)
        except (httpx.HTTPError, RuntimeError, ValueError, KeyError) as exc:
            print(f"错误：{exc}", file=sys.stderr)


def main() -> int:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="replace")
    api = Api()
    try:
        return run(api)
    except httpx.ConnectError:
        print(f"无法连接 JobPilot API：{API_URL}。请先启动后端服务。", file=sys.stderr)
        return 1
    finally:
        api.close()


if __name__ == "__main__":
    raise SystemExit(main())
