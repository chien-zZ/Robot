import hashlib
import json
from pathlib import Path
from statistics import mean

from test_service import ask, claims, upload


def test_local_retrieval_evaluation(client):
    dataset = Path(__file__).with_name("evaluation.json").read_text(encoding="utf-8")
    data = json.loads(dataset)
    for document in data["documents"]:
        visibility = "private" if document.get("private") else "workspace"
        response = upload(
            client,
            document["filename"],
            document["text"].encode(),
            headers=claims(workspace=document.get("workspace", "office")),
            visibility=visibility,
        )
        assert response.status_code == 200, response.text

    recalls = []
    refusals = []
    cases = []
    for case in data["cases"]:
        reader = claims(principal="evaluator", role="reader")
        result = ask(client, case["question"], reader)
        ranked = [citation["filename"] for citation in result["citations"]]
        found = set(ranked)
        assert len(ranked) <= 5
        for citation in result["citations"]:
            assert client.get(citation["url"], headers=reader).json() == citation
            assert client.get(citation["source_url"], headers=reader).status_code == 200
        expected = set(case["expected"])
        assert found <= expected, case["id"]
        if expected:
            score = len(expected & found) / len(expected)
            recalls.append(score)
        else:
            score = int(result["refused"] and not found)
            refusals.append(score)
        cases.append(
            {"id": case["id"], "score": score, "expected": case["expected"], "retrieved": ranked}
        )

    report = {
        "dataset_sha256": hashlib.sha256(dataset.encode()).hexdigest(),
        "documents": len(data["documents"]),
        "recall_at_5": mean(recalls),
        "refusal_accuracy": mean(refusals),
        "cases": cases,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    assert report["recall_at_5"] >= 0.7
    assert report["refusal_accuracy"] == 1.0
    baseline = Path(__file__).with_name("evaluation-report.json")
    assert report == json.loads(baseline.read_text(encoding="utf-8"))
