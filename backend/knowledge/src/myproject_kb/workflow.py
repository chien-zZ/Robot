from __future__ import annotations

import hashlib
import json
import re
import psycopg
from collections.abc import Callable
from contextlib import nullcontext
from functools import cache
from typing import TYPE_CHECKING, Literal, TypedDict

from .db import Connection, check_revision, connect
from .folders import attach_folder_paths
from .search import CITATION_FIELDS, document_scope, evidence, question_scope
from .vector_v1 import features

if TYPE_CHECKING:
    from langgraph.runtime import Runtime

REQUEST_PREFIX = re.compile(
    r"^(?:请(?:你|帮我)?\s*)?(?:以知识库为依据[，,：:\s]*|根据知识库[，,：:\s]*|"
    r"根据\s*|依据\s*|围绕\s*|关于\s*)"
)
REQUEST_SUFFIX = re.compile(
    r"[，,、：:\s]*(?:请\s*|帮我\s*)?(?:整理|生成|制定|编写|给出|拟定|列出|提供)"
    r"(?:出)?\s*(?:一份|一个)?\s*(?:处理|执行|实施|行动)?(?:方案|计划|步骤)[。.!！?？\s]*$"
)
SENTENCES = re.compile(r"[^。！？；\n]+[。！？；]?")
HEADING = re.compile(r"^\s*#{1,6}\s+")
ACTION = re.compile(
    r"^(?:(?:[-*]|\d+[.、)])\s*)?(?:先|再|随后|然后|最后|若|如|经|在|由|提交|填写|登记|"
    r"复核|核对|审核|审批|确认|签署|通知|发送|上传|保存|记录|归档|反馈|完成|拒绝|补交|退回)"
    r"|(?:必须|应当|须|不得|方可|之后|之前)"
)
MAX_STEPS = 8
MAX_REFERENCES = 3
TOOL_FAILURES = (OSError, RuntimeError, psycopg.Error, ValueError)

RunStatus = Literal["completed", "insufficient_evidence", "tool_error"]
StepStatus = Literal["ok", "insufficient_evidence", "tool_error"]


class Reference(TypedDict):
    document_id: str
    ordinal: int
    fingerprint: str


class State(TypedDict, total=False):
    request: str
    sequence: int
    query: str
    excerpts: list[dict]
    references: list[Reference]
    plan: list[str] | None
    status: RunStatus


class WorkflowContext(TypedDict):
    database: str
    acl: tuple[str, str]
    record: Callable[[int, str, StepStatus], None]


def reference(row: dict) -> Reference:
    """仅用既有证据字段计算指纹，文档移动后已保存的引用仍然有效。"""
    keys = ("document_id", "filename", "ordinal", "page", "line_start", "line_end", "text")
    payload = {key: row[key] for key in keys}
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()
    return {
        "document_id": payload["document_id"],
        "ordinal": payload["ordinal"],
        "fingerprint": digest,
    }


def visible_evidence(
    database: str, acl: tuple[str, str], references: list[Reference], folder_id: str | None = None,
    *, scope_question: str | None = None, transaction: Connection | None = None,
) -> list[dict] | None:
    """生成后复核所有送入模型的原文；任一文件移出所问分类时整份回答失效。"""
    if not references:
        return [] if references == [] else None
    with nullcontext(transaction) if transaction is not None else connect(database, readonly=True) as db:
        check_revision(db)
        visible, params = document_scope(acl, None, folder_id)
        if scope_question is not None:
            visible, params = question_scope(visible, params, scope_question)
        rows = []
        for item in references:
            row = db.execute(
                f"""
                SELECT {CITATION_FIELDS}
                FROM documents d JOIN chunks c ON c.document_id = d.id
                WHERE {visible} AND d.id = %s AND c.ordinal = %s
                """,
                (*params, item["document_id"], item["ordinal"]),
            ).fetchone()
            if row is None or reference(dict(row)) != item:
                return None
            rows.append(row)
        return attach_folder_paths(db, acl[0], rows)


def prepare(state: State, _runtime: Runtime[WorkflowContext]) -> State:
    query = REQUEST_SUFFIX.sub("", REQUEST_PREFIX.sub("", state["request"])).strip()
    return {"query": query}


def retrieve(state: State, runtime: Runtime[WorkflowContext]) -> State:
    try:
        with connect(runtime.context["database"], readonly=True) as db:
            check_revision(db)
            excerpts = [dict(row) for row in evidence(db, runtime.context["acl"], state["query"])]
    except TOOL_FAILURES:
        return {"status": "tool_error"}
    return {"excerpts": excerpts}


def assess(state: State, _runtime: Runtime[WorkflowContext]) -> State:
    if not state["excerpts"]:
        return {"status": "insufficient_evidence"}
    return {}


def relevant_steps(text: str, terms: set[str]) -> list[str]:
    # Markdown headings give the strongest boundary when a chunk spans several topics.
    sections: list[list[str]] = [[]]
    for line in text.splitlines():
        if HEADING.match(line):
            sections.append([line])
        else:
            sections[-1].extend(sentence.strip() for sentence in SENTENCES.findall(line))
    steps = []
    for section in sections:
        scores = [len(terms & features(sentence)) for sentence in section]
        if not scores or not max(scores):
            continue
        for sentence, score in zip(section, scores, strict=True):
            if not HEADING.match(sentence) and (score or ACTION.search(sentence)):
                steps.append(sentence)
    return steps


def draft(state: State, _runtime: Runtime[WorkflowContext]) -> State:
    terms = features(state["query"])
    plan = []
    references = []
    used = set()
    for excerpt in state["excerpts"]:
        selected = [step for step in relevant_steps(excerpt["text"], terms) if step not in used]
        selected = list(dict.fromkeys(selected))[: MAX_STEPS - len(plan)]
        if not selected:
            continue
        used.update(selected)
        references.append(reference(excerpt))
        plan.extend(f"按依据 {len(references)} 执行：{step}" for step in selected)
        if len(references) == MAX_REFERENCES or len(plan) == MAX_STEPS:
            break
    if not plan:
        return {"status": "insufficient_evidence"}
    plan.append("通用核对建议：逐项核对执行结果和引用依据，记录实际处理情况。")
    return {"plan": plan, "references": references}


def verify(state: State, runtime: Runtime[WorkflowContext]) -> State:
    try:
        rows = visible_evidence(
            runtime.context["database"], runtime.context["acl"], state["references"]
        )
    except TOOL_FAILURES:
        return {"status": "tool_error"}
    if rows is None:
        return {"status": "insufficient_evidence"}
    return {}


def finalize(_state: State, _runtime: Runtime[WorkflowContext]) -> State:
    return {"status": "completed"}


def insufficient(_state: State, _runtime: Runtime[WorkflowContext]) -> State:
    return {"status": "insufficient_evidence", "plan": None, "references": []}


def tool_error(_state: State, _runtime: Runtime[WorkflowContext]) -> State:
    return {"status": "tool_error", "plan": None, "references": []}


def record_node(node):
    def execute(state: State, runtime) -> State:
        update = node(state, runtime)
        sequence = state.get("sequence", 0) + 1
        result = update.get("status")
        status = result if result in ("insufficient_evidence", "tool_error") else "ok"
        runtime.context["record"](sequence, node.__name__, status)
        return {**update, "sequence": sequence}

    return execute


@cache
def build_graph():
    # Upload and retrieval workers use the evidence helpers without running a graph.
    from langgraph.graph import END, START, StateGraph

    graph = StateGraph(State, context_schema=WorkflowContext)
    for node in (prepare, retrieve, assess, draft, verify, finalize, insufficient, tool_error):
        graph.add_node(node.__name__, record_node(node))
    graph.add_edge(START, "prepare")
    graph.add_edge("prepare", "retrieve")
    graph.add_conditional_edges(
        "retrieve",
        lambda state: state.get("status", "ok"),
        {"ok": "assess", "tool_error": "tool_error"},
    )
    graph.add_conditional_edges(
        "assess",
        lambda state: state.get("status", "ok"),
        {"ok": "draft", "insufficient_evidence": "insufficient"},
    )
    graph.add_conditional_edges(
        "draft",
        lambda state: state.get("status", "ok"),
        {"ok": "verify", "insufficient_evidence": "insufficient"},
    )
    graph.add_conditional_edges(
        "verify",
        lambda state: state.get("status", "ok"),
        {"ok": "finalize", "insufficient_evidence": "insufficient", "tool_error": "tool_error"},
    )
    for node in ("finalize", "insufficient", "tool_error"):
        graph.add_edge(node, END)
    return graph.compile()


def run_workflow(request: str, database: str, acl: tuple[str, str], record) -> State:
    from langsmith import tracing_context

    with tracing_context(enabled=False, parent=False):
        return build_graph().invoke(
            {"request": request}, context={"database": database, "acl": acl, "record": record}
        )
