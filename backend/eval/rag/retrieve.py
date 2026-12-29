"""Bridge synthetic v1 questions to the in-process production ranked endpoint."""

import ast
import inspect
import json
import os
import re
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

BACKEND = Path(__file__).resolve().parents[2]
KB = BACKEND / "knowledge"
if os.name == "nt":
    # Match the installed knowledge packages without chaining Windows venv launchers.
    sys.path.insert(0, str(KB / ".venv/Lib/site-packages"))
sys.path[:0] = [str(KB / "src"), str(BACKEND / "tests")]

from disposable_postgres import isolated_database, test_cluster, uri
from fastapi.testclient import TestClient
from myproject_kb.api import create_app
from myproject_kb.documents import visible_chunks
from myproject_kb.http_contract import Caller
from myproject_kb.search import CANDIDATE_LIMIT, RRF_OFFSET, ranked_candidates
from myproject_kb.workflow import reference

ROUTE = "/v1/evidence/ranked"
READER = Caller("robot-chat", "robot-reader", "reader")
TOKEN = "synthetic-rag-fixture-only"


class InvalidRun(Exception):
    """Only controlled diagnostics may enter the report."""


def fusion_weights():
    """Read the production fuse arguments without replacing the function or running another search."""
    tree = ast.parse(inspect.getsource(ranked_candidates))
    calls = [node for node in ast.walk(tree) if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "fuse"]
    if len(calls) != 1 or len(calls[0].args) != 4:
        raise InvalidRun("unknown fusion call")
    weights = {}
    for pair in calls[0].args[1:]:
        if not isinstance(pair, ast.Tuple) or len(pair.elts) != 2 or not isinstance(pair.elts[1], ast.Name):
            raise InvalidRun("unknown fusion argument")
        weights[pair.elts[1].id] = ast.literal_eval(pair.elts[0])
    if set(weights) != {"lexical", "sparse", "dense"}:
        raise InvalidRun("unknown fusion channels")
    del weights["dense"]  # Embeddings are disabled for both fixtures.
    return weights


def evaluation_client(database):
    return TestClient(create_app(database, TOKEN), follow_redirects=False)


def headers(caller):
    return {
        "Authorization": f"Bearer {TOKEN}",
        "X-KB-Workspace": caller.workspace,
        "X-KB-Principal": caller.principal,
        "X-KB-Role": caller.role,
    }


def section(part):
    return f"# {part['heading']}\n{part['body']}"


def upload(client, database, family, source, parts, mapping, previous=None):
    writer = Caller("other" if source == "other" else READER.workspace, "writer", "writer")
    filename = family + "-" + ("internal" if source == "old" else source) + ".md"
    path = "/v1/documents"
    params = {"filename": filename}
    if previous is None:
        params["visibility"] = "private" if source == "private" else "workspace"
    else:
        path += "/" + previous
    content = "\n".join(map(section, parts)).encode()
    response = client.request("POST" if previous is None else "PUT", path, headers=headers(writer), params=params, content=content)
    if response.status_code != 200:
        raise InvalidRun(f"upload HTTP {response.status_code}")
    result = response.json()
    doc = result.get("id")
    if not re.fullmatch("[0-9a-f]{32}", doc or "") or result.get("duplicate") is not False:
        raise InvalidRun("invalid upload identity")
    if result.get("chunk_count") != len(parts) or result.get("status") != "indexed":
        raise InvalidRun("index mismatch")
    chunks = visible_chunks(database, writer, doc, None)
    for ordinal, (part, row) in enumerate(zip(parts, chunks, strict=True), 1):
        identity = (doc, ordinal)
        if identity in mapping or row["ordinal"] != ordinal or row["filename"] != filename or row["text"] != section(part):
            raise InvalidRun(f"passage mismatch {ordinal}")
        mapping[identity] = (part["key"], {**row, "folder_path": []})
    return doc


def documents(passages):
    docs = {}
    for part in passages:
        family = part["key"].split(".")[0]
        docs.setdefault((family, part["source"]), []).append(part)
    return docs


def ingest(client, database, passages, state):
    docs = documents(passages)
    mapping = {}
    for (family, source), parts in docs.items():
        if source == "old":
            continue
        state["item"] = family + "." + source
        previous = None
        if source == "internal" and (old := docs.get((family, "old"))):
            state["item"] = family + ".old"
            previous = upload(client, database, family, "old", old, mapping)
            state["item"] = family + ".internal"
        upload(client, database, family, source, parts, mapping, previous)
    if len(mapping) != len(passages):
        raise InvalidRun("incomplete passage mapping")
    return mapping


def resolve(payload, mapping):
    if not isinstance(payload, dict) or set(payload) != {"citations", "references"}:
        raise InvalidRun("unexpected ranked response")
    citations, refs = payload["citations"], payload["references"]
    if not isinstance(citations, list) or not isinstance(refs, list) or len(citations) != len(refs) or len(refs) > 10:
        raise InvalidRun("invalid ranked length")
    ranking = []
    for rank, (citation, ref) in enumerate(zip(citations, refs, strict=True), 1):
        if not isinstance(ref, dict) or type(ref.get("ordinal")) is not int or not isinstance(ref.get("document_id"), str):
            raise InvalidRun(f"invalid reference {rank}")
        match = mapping.get((ref["document_id"], ref["ordinal"]))
        if not isinstance(citation, dict) or type(citation.get("ordinal")) is not int:
            raise InvalidRun(f"invalid citation {rank}")
        if not match or citation != match[1] or ref != reference(match[1]):
            raise InvalidRun(f"unresolved citation {rank}")
        if match[0] in ranking:
            raise InvalidRun(f"duplicate passage {rank}")
        ranking.append(match[0])
    return ranking


def lookup(client, mapping, query, original):
    response = client.post(ROUTE, headers=headers(READER), json={"question": query, "scope_question": original})
    if response.status_code != 200:
        raise InvalidRun(f"ranked HTTP {response.status_code}")
    return resolve(response.json(), mapping)


def retrieve(client, mapping, questions, state):
    rankings = []
    observed = state["observed"] = {}
    for case in questions:
        state["item"] = case["id"]
        question = case["question"]
        result = {"id": case["id"], "ranking": lookup(client, mapping, question, question)}
        observed[state["item"]] = result["ranking"]
        if "probe" in case:
            state["item"] += ".probe"
            probe = case["probe"]
            if not probe.strip() or probe == question or probe not in question:
                raise InvalidRun("invalid probe")
            result["probeRanking"] = lookup(client, mapping, probe, question)
            observed[state["item"]] = result["probeRanking"]
        rankings.append(result)
        state["completed"] += 1
    return rankings


def run(data, state):
    for name in list(os.environ):
        if name.startswith(("MYPROJECT_KB_", "LANGCHAIN_", "LANGSMITH_")) or name in {"ROBOT_TRAVEL_DEMO", "ECHO_TEST_POSTGRES"}:
            del os.environ[name]
    if CANDIDATE_LIMIT != 10:
        raise InvalidRun("unexpected candidate limit")
    weights = fusion_weights()
    with TemporaryDirectory(dir=BACKEND.parent / "tmp") as folder:
        os.environ["MYPROJECT_KB_MODEL_ENV_FILE"] = str(Path(folder) / "disabled.env")
        with test_cluster() as cluster, isolated_database(cluster) as options:
            database = uri(options)
            state["item"] = "startup"
            with evaluation_client(database) as client:
                mapping = ingest(client, database, data["passages"], state)
                rankings = retrieve(client, mapping, data["questions"], state)
                state["item"] = "cleanup"
    settings = {
        "route": ROUTE, "scope": "original", "limit": CANDIDATE_LIMIT, "rrfOffset": RRF_OFFSET,
        "workspace": READER.workspace, "role": READER.role, "principal": READER.principal,
        "embedding": False, "fusion": "lexical + sparse RRF", "fusionWeights": weights, "python": sys.version.split()[0],
    }
    output = {"rankings": rankings, "settings": settings}
    if any("probe" in item for item in data["questions"]):
        output["files"] = {key: row["filename"] for key, row in mapping.values()}
    return output


if __name__ == "__main__":
    state = {"item": "database", "completed": 0}
    try:
        output = run(json.loads(sys.stdin.buffer.read()), state)
    except Exception as exc:
        state["error"] = str(exc) if isinstance(exc, InvalidRun) else type(exc).__name__
        print(json.dumps(state))
        sys.exit(2)
    print(json.dumps(output))
