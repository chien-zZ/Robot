import json
from pathlib import Path

import pytest


@pytest.fixture
def deployed_volume(monkeypatch, tmp_path):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "scripts"))
    import setup_console as setup
    import setup_console_database as database

    name = "restored-console-volume"
    service = {"image": setup.DATABASE_IMAGE, "volumes": [f"database:{setup.PGDATA}"]}
    compose = {"name": setup.PROJECT, "services": {"database": service},
               "volumes": {"database": {"external": True, "name": name}}}
    compose_path = tmp_path / "compose.json"
    setup.save(compose_path, compose)
    monkeypatch.setattr(setup, "STATE", tmp_path)
    monkeypatch.setattr(database, "STATE", tmp_path)
    monkeypatch.setattr(database, "LEGACY_DATABASE", None)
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


def test_new_storage_needs_explicit_initialization(monkeypatch, deployed_volume):
    setup, database, _ = deployed_volume
    (setup.STATE / "compose.json").unlink()
    monkeypatch.setattr(database, "text", lambda *_args: "")
    monkeypatch.setattr(database, "docker", lambda *_args: pytest.fail("Unselected storage must not be created"))
    settings = setup.STATE / "settings.json"
    marker = setup.STATE / "database.bootstrap"
    with pytest.raises(SystemExit, match="initialize"):
        database.database_volume(settings, marker, setup.DATABASE_VOLUME)
    assert not marker.exists()
    settings.touch()
    with pytest.raises(SystemExit, match="缺少数据库卷"):
        database.database_volume(settings, marker, setup.DATABASE_VOLUME, initialize=True)


def test_prepare_preserves_existing_identity(deployed_volume):
    setup, _, name = deployed_volume
    path = setup.STATE / "settings.json"
    setup.save(path, {"databasePassword": "fixture", "databasePort": 25438, "key": "a" * 64})
    original = path.read_bytes()
    setup.prepare()
    setup.prepare()
    assert path.read_bytes() == original
    assert setup.database_config() == (setup.DATABASE_IMAGE, name)
    assert setup.project_name() == setup.PROJECT
    assert list(json.loads((setup.STATE / "compose.json").read_text())["services"]) == ["database"]


@pytest.mark.parametrize("mounts", [
    [],
    ["different:/var/lib/postgresql/data"],
    ["database:/other"],
    [{"type": "bind", "source": "database", "target": "/var/lib/postgresql/data"}],
])
def test_prepare_rejects_stored_mount_drift_without_rewriting_files(deployed_volume, mounts):
    setup, _, _ = deployed_volume
    config = setup.STATE / "compose.json"
    settings = setup.STATE / "settings.json"
    setup.save(settings, {"databasePassword": "fixture", "databasePort": 25438})
    deployed = json.loads(config.read_bytes())
    deployed["services"]["database"]["volumes"] = mounts
    setup.save(config, deployed)
    before = {path: path.read_bytes() for path in (config, settings)}
    with pytest.raises(SystemExit, match="挂载"):
        setup.prepare()
    assert {path: path.read_bytes() for path in setup.STATE.iterdir()} == before


@pytest.mark.parametrize(("settings", "expected"), [({}, 9090), ({"webChatPort": None}, 9090), ({"webChatPort": 9111}, 9111)])
def test_chat_listener_port(deployed_volume, settings, expected):
    setup, _, _ = deployed_volume
    setup.save(setup.STATE / "settings.json", settings)
    assert setup.listener_port("webChatPort") == expected


def test_existing_compose_requires_explicit_project(deployed_volume):
    setup, _, _ = deployed_volume
    path = setup.STATE / "compose.json"
    setup.save(path, {"services": {}})
    with pytest.raises(SystemExit, match="项目名"):
        setup.project_name()
    setup.save(path, {"name": "selected-project"})
    assert setup.project_name() == "selected-project"


def test_previous_database_never_bootstraps_an_empty_volume(monkeypatch, deployed_volume):
    setup, database, _ = deployed_volume
    (setup.STATE / "compose.json").unlink()
    monkeypatch.setattr(database, "LEGACY_DATABASE", "previous_fixture")
    monkeypatch.setattr(database, "text", lambda *_args: "")
    monkeypatch.setattr(database, "docker", lambda *_args: pytest.fail("Original volume must be recovered"))
    with pytest.raises(SystemExit, match="原库名"):
        database.database_volume(setup.STATE / "settings.json", setup.STATE / "database.bootstrap", setup.DATABASE_VOLUME, initialize=True)


def test_fresh_web_configuration_and_custom_image(deployed_volume):
    setup, _, name = deployed_volume
    compose = setup.STATE / "compose.json"
    compose.unlink()
    setup.prepare()
    config = json.loads(compose.read_text(encoding="utf-8"))
    assert list(config["services"]) == ["database"]
    assert config["services"]["database"]["image"] == setup.DATABASE_IMAGE
    assert config["volumes"]["database"] == {"external": True, "name": setup.DATABASE_VOLUME}
    settings = setup.STATE / "settings.json"
    original = settings.read_bytes()
    assert setup.admin_port() == setup.console_ports()["defaultAdminPort"]
    config["services"]["database"]["image"] = "custom-pg16:test"
    config["volumes"]["database"]["name"] = name
    setup.save(compose, config)
    setup.prepare()
    assert setup.database_config() == ("custom-pg16:test", name)
    assert settings.read_bytes() == original
