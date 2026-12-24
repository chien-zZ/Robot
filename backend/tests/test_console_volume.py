import json
from pathlib import Path

import pytest


@pytest.fixture
def deployed_volume(monkeypatch, tmp_path):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "scripts"))
    import setup_console as setup
    import setup_console_database as database

    name = "restored-console-volume"
    compose = {"services": {"database": {"image": setup.DATABASE_IMAGE}},
               "volumes": {"database": {"external": True, "name": name}}}
    compose_path = tmp_path / "compose.json"
    setup.save(compose_path, compose)
    monkeypatch.setattr(setup, "STATE", tmp_path)
    monkeypatch.setattr(database, "STATE", tmp_path)
    monkeypatch.setattr(database, "COMPOSE", ("compose", "-f", str(compose_path)))
    return setup, database, name


def test_restored_external_volume_requires_matching_compose_container(monkeypatch, deployed_volume):
    setup, database, name = deployed_volume
    assert setup.database_config() == (setup.DATABASE_IMAGE, name)
    labels = {database.PROJECT_LABEL: database.PROJECT, "com.docker.compose.service": "database",
              "com.docker.compose.project.working_dir": str(database.STATE)}
    mount = {"Type": "volume", "Name": name, "Destination": database.PGDATA}
    commands = {
        ("volume", "ls", "--format", "{{.Name}}"): f"{setup.DATABASE_VOLUME}\n{name}",
        ("volume", "inspect", "--format", "{{json .Labels}}", name): "null",
        ("ps", "-q", "--no-trunc", "--filter", f"volume={name}"): "live",
        (*database.COMPOSE, "ps", "-aq", "database"): "live",
        ("inspect", "--format", "{{.Id}}", "live"): "live",
        ("inspect", "--format", "{{json .Config.Labels}}", "live"): json.dumps(labels),
        ("inspect", "--format", "{{json .Mounts}}", "live"): json.dumps([mount]),
    }
    monkeypatch.setattr(database, "text", lambda *args: commands[args])
    settings, marker = (database.STATE / entry for entry in ("settings.json", "database.bootstrap"))
    settings.touch()
    assert database.database_volume(settings, marker, name) is False
    assert database.verify_container(required=True) == "live"

    mount["Name"] = setup.DATABASE_VOLUME
    commands[("inspect", "--format", "{{json .Mounts}}", "live")] = json.dumps([mount])
    with pytest.raises(SystemExit, match="数据卷不匹配"):
        database.database_volume(settings, marker, name)

    commands[("ps", "-q", "--no-trunc", "--filter", f"volume={name}")] = "live\nother"
    with pytest.raises(SystemExit, match="其他容器使用"):
        database.verify_container(required=True)


def test_missing_external_volume_is_never_created(monkeypatch, deployed_volume):
    setup, database, name = deployed_volume
    monkeypatch.setattr(database, "text", lambda *_args: setup.DATABASE_VOLUME)
    monkeypatch.setattr(database, "docker", lambda *_args: pytest.fail("Missing external volume must not be created"))
    with pytest.raises(SystemExit, match="缺少数据库卷"):
        database.database_volume(database.STATE / "settings.json", database.STATE / "database.bootstrap", name)


def test_compose_validation_rejects_volume_drift(monkeypatch, deployed_volume):
    setup, database, name = deployed_volume
    current = {"volumes": {"database": {"external": True, "name": name}},
               "services": {"database": {"volumes": [{"type": "volume", "source": "database", "target": database.PGDATA}]}}}
    monkeypatch.setattr(database, "text", lambda *_args: json.dumps(current))
    database.verify_compose_volume(name)
    current["volumes"]["database"]["name"] = setup.DATABASE_VOLUME
    with pytest.raises(SystemExit, match="数据卷不匹配"):
        database.verify_compose_volume(name)
