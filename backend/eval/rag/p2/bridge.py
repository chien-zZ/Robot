"""Private pipe to the existing P1 importer and disposable fixture."""

import json
import os
import runpy
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

RAG = Path(__file__).resolve().parents[1]
KB = RAG.parents[1] / "knowledge"
sys.path[:0] = [str(RAG), str(KB / "src")]
if os.name == "nt":
    sys.path.insert(0, str(KB / ".venv/Lib/site-packages"))


def send(value):
    print(json.dumps(value), flush=True)


def cluster():
    from retrieve import evaluation_client, fusion_weights, ingest, test_cluster, uri
    from disposable_postgres import node_options

    with TemporaryDirectory(dir=KB.parents[1] / "tmp") as folder, test_cluster() as options:
        os.environ["MYPROJECT_KB_MODEL_ENV_FILE"] = str(Path(folder) / "disabled.env")
        send(dict(cluster=json.loads(node_options(options)), python=sys.version.split()[0], weights=fusion_weights()))
        for line in sys.stdin.buffer:
            data = json.loads(line)
            database = uri({**options, "database": data["database"]})
            with evaluation_client(database) as client:
                mapping = ingest(client, database, data["passages"], {})
                send({key: f"{doc}:{ordinal}" for (doc, ordinal), (key, _) in mapping.items()})


if __name__ == "__main__":
    if sys.argv[1:] == ["worker"]:
        if not os.getenv("MYPROJECT_KB_DATABASE_OPTIONS"):
            sys.exit(2)
        runpy.run_module("myproject_kb.internal_request", run_name="__main__")
    elif sys.argv[1:] == ["cluster"]:
        cluster()
    else:
        sys.exit(2)
