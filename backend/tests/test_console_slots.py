import importlib.util
import json
from pathlib import Path


def test_remove_middle_then_all_and_allocate_new_slot(tmp_path):
    path = Path(__file__).resolve().parents[2] / "scripts/setup_console.py"
    spec = importlib.util.spec_from_file_location("console_setup", path)
    setup = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(setup)
    contract = tmp_path / "backend/console-db/database-name.json"
    contract.parent.mkdir(parents=True)
    contract.write_bytes((path.parents[1] / "backend/console-db/database-name.json").read_bytes())
    ports = tmp_path / "backend/console-ports.json"
    ports.write_bytes((path.parents[1] / "backend/console-ports.json").read_bytes())
    setup.ROOT = tmp_path
    setup.STATE = setup.ROOT / ".qq-console"
    setup.prepare()
    initial = json.loads((setup.STATE / "settings.json").read_text(encoding="utf-8"))["slots"]
    assert initial == []
    compose_path = setup.STATE / "compose.json"
    deployed = json.loads(compose_path.read_text(encoding="utf-8"))
    assert deployed["services"]["database"]["image"] == "pgvector/pgvector:0.8.2-pg16-bookworm"
    assert deployed["volumes"]["database"] == {"external": True, "name": setup.DATABASE_VOLUME}
    deployed["services"]["database"]["image"] = "postgres:16-alpine"
    deployed["volumes"]["database"]["name"] = "restored-console-volume"
    setup.save(compose_path, deployed)
    setup.prepare(3)
    setup.prepare()

    def settings():
        return json.loads((setup.STATE / "settings.json").read_text(encoding="utf-8"))

    first, middle, last = settings()["slots"]
    assert first["id"] == "qq-01"
    setup.prepare(removing=middle["id"])
    compose = json.loads((setup.STATE / "compose.json").read_text(encoding="utf-8"))
    assert middle["id"] not in compose["services"]
    assert compose["services"]["database"]["image"] == "postgres:16-alpine"
    assert compose["volumes"]["database"] == {"external": True, "name": "restored-console-volume"}
    assert settings()["slots"][1]["removing"]
    setup.prepare(removing=middle["id"])
    setup.prepare(forget=middle["id"])
    assert not (setup.STATE / middle["id"]).exists()
    assert settings()["slots"] == [first, last]
    setup.prepare(3)
    new = settings()["slots"][-1]
    assert new["id"] == "qq-04" and new["port"] == middle["port"] and new["token"] != middle["token"]
    for slot in settings()["slots"]:
        setup.prepare(removing=slot["id"])
        setup.prepare(forget=slot["id"])
    assert list(json.loads((setup.STATE / "compose.json").read_text(encoding="utf-8"))["services"]) == ["database"]
    # Starting the server again must preserve an intentionally empty account list.
    setup.prepare()
    assert settings()["slots"] == []
    setup.prepare(1)
    assert settings()["slots"][0]["id"] == "qq-05"
    assert json.loads(compose_path.read_text(encoding="utf-8"))["volumes"]["database"]["name"] == "restored-console-volume"
