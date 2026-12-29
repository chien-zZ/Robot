"""Offline contract checks. No database, pytest or model access."""

import csv
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import retrieve
from fastapi import FastAPI
from fastapi.responses import RedirectResponse
from myproject_kb import search
from myproject_kb.parsing import parse
from myproject_kb.passages import ORG_QUERY
from myproject_kb.workflow import reference


def records(name, version="v1"):
    with (HERE / "datasets" / version / (name + ".txt")).open(encoding="utf-8") as handle:
        return list(csv.DictReader(handle, delimiter="|"))


class AdapterChecks(unittest.TestCase):
    def setUp(self):
        self.row = {
            "document_id": "1" * 32, "ordinal": 2, "filename": "synthetic.md",
            "text": "第二节", "page": None, "line_start": 3, "line_end": 4,
        }
        self.mapping = {(self.row["document_id"], 2): ("example.second", self.row)}
        self.payload = {"citations": [self.row.copy()], "references": [reference(self.row)]}

    def test_active_weights_match_production_fuse_call(self):
        db = MagicMock()
        db.execute.return_value.fetchall.return_value = []
        with patch.object(search, "fuse", wraps=search.fuse) as fuse:
            search.ranked_candidates(db, "", (), "海岚住宿", None, None)
        _, lexical, sparse, dense = fuse.call_args.args
        self.assertEqual(dense[1], [])
        self.assertEqual(retrieve.fusion_weights(), {"lexical": lexical[0], "sparse": sparse[0]})

    def test_ranked_redirect_is_a_failure_even_if_destination_would_succeed(self):
        app = FastAPI()
        redirected = []

        @app.post(retrieve.ROUTE)
        def redirect():
            return RedirectResponse("/other", status_code=307)

        @app.post("/other")
        def destination():
            redirected.append(True)
            return self.payload

        with patch.object(retrieve, "create_app", return_value=app), retrieve.evaluation_client(None) as client:
            with self.assertRaisesRegex(retrieve.InvalidRun, "ranked HTTP 307"):
                retrieve.lookup(client, self.mapping, "住宿", "住宿")
        self.assertEqual(redirected, [])

    def test_later_failure_keeps_only_resolved_keys_for_each_completed_lookup(self):
        cases = [{"id": "C01", "question": "我司住宿", "probe": "住宿"}, {"id": "C02", "question": "报销"}]
        success = Mock(status_code=200)
        success.json.return_value = self.payload
        failure = Mock(status_code=503, text="sensitive response")
        for count in (1, 2):
            client = Mock()
            client.post.side_effect = [success] * count + [failure]
            state = {"completed": 0}
            with self.assertRaisesRegex(retrieve.InvalidRun, "ranked HTTP 503"):
                retrieve.retrieve(client, self.mapping, cases, state)
            ids = ["C01", "C01.probe", "C02"]
            self.assertEqual(state, {
                "item": ids[count], "completed": count - 1, "observed": {key: ["example.second"] for key in ids[:count]},
            })

    def test_markdown_boundaries_match_all_stable_keys(self):
        parts = [{**row, "key": row["family.key"]} for row in records("passages")]
        docs = retrieve.documents(parts)
        self.assertEqual(len(parts), 79)
        for (family, source), group in docs.items():
            if source == "old":
                self.assertIn((family, "internal"), docs)
            expected = [retrieve.section(part) for part in group]
            chunks = parse("fixture.md", "\n".join(expected).encode())
            self.assertEqual([chunk.text for chunk in chunks], expected)
            self.assertEqual([chunk.section_path for chunk in chunks], [(part["heading"],) for part in group])

    def test_scope_labels_match_original_questions(self):
        for split in ("development", "held-out"):
            for row in records(split):
                self.assertEqual(bool(ORG_QUERY.search(row["question"])), row["scope"] == "org", row["id"])

    def test_challenge_sources_are_separate_indexable_documents(self):
        parts = [{**row, "key": row["family.key"]} for row in records("passages", "challenge-v1")]
        indexed = {}
        for identity, group in retrieve.documents(parts).items():
            sections = [retrieve.section(part) for part in group]
            chunks = parse("challenge.md", "\n".join(sections).encode())
            self.assertEqual([chunk.text for chunk in chunks], sections)
            for part in group:
                indexed[part["key"]] = identity
        for row in records("development", "challenge-v1"):
            self.assertNotEqual(indexed[row["first"]], indexed[row["second"]])
            self.assertTrue(ORG_QUERY.search(row["question"]))
            self.assertFalse(ORG_QUERY.search(row["probe"]))

    def test_fixed_probes_keep_reader_original_scope_and_all_candidates(self):
        client = Mock()
        client.post.return_value.status_code = 200
        client.post.return_value.json.return_value = self.payload
        cases = records("development", "challenge-v1")
        results = retrieve.retrieve(client, self.mapping, cases, {"completed": 0})
        calls = client.post.call_args_list
        self.assertEqual(len(calls), 2 * len(cases))
        for index, (case, result) in enumerate(zip(cases, results, strict=True)):
            for offset, query in enumerate((case["question"], case["probe"])):
                request = calls[2 * index + offset]
                self.assertEqual(request.args, ("/v1/evidence/ranked",))
                self.assertEqual(request.kwargs["headers"], retrieve.headers(retrieve.READER))
                self.assertEqual(request.kwargs["json"], {"question": query, "scope_question": case["question"]})
            self.assertEqual(result["ranking"], ["example.second"])
            self.assertEqual(result["probeRanking"], ["example.second"])

    def test_one_ranked_request_as_reader_with_original_scope(self):
        client = Mock()
        client.post.return_value.status_code = 200
        client.post.return_value.json.return_value = self.payload
        result = retrieve.retrieve(client, self.mapping, [{"id": "D01", "question": "原话"}], {"completed": 0})
        self.assertEqual(result, [{"id": "D01", "ranking": ["example.second"]}])
        client.post.assert_called_once_with(
            "/v1/evidence/ranked", headers=retrieve.headers(retrieve.READER), json={"question": "原话", "scope_question": "原话"},
        )
        self.assertEqual(retrieve.READER.role, "reader")

    def test_empty_success_is_distinct_from_transport_failure(self):
        self.assertEqual(retrieve.resolve({"citations": [], "references": []}, self.mapping), [])
        client = Mock()
        client.post.return_value.status_code = 503
        with self.assertRaisesRegex(retrieve.InvalidRun, "503"):
            retrieve.retrieve(client, {}, [{"id": "D02", "question": "问题"}], {"completed": 0})

    def test_reject_wrong_shape_missing_reference_and_duplicate(self):
        for response in (None, {}, {"citations": [], "references": None}, {**self.payload, "references": []},
                         {key: values * 2 for key, values in self.payload.items()}):
            with self.assertRaises(retrieve.InvalidRun):
                retrieve.resolve(response, self.mapping)

    def test_reject_stale_or_mismatched_passages(self):
        for field, value in (("ordinal", 1), ("text", "第一节"), ("filename", "other.md")):
            bad = {**self.payload, "citations": [{**self.row, field: value}]}
            with self.assertRaises(retrieve.InvalidRun):
                retrieve.resolve(bad, self.mapping)
        self.payload["references"][0]["fingerprint"] = "0" * 64
        with self.assertRaises(retrieve.InvalidRun):
            retrieve.resolve(self.payload, self.mapping)


if __name__ == "__main__":
    unittest.main(verbosity=2)
