import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from disposable_postgres import isolated_database, test_cluster


@pytest.fixture(scope="session")
def pg_cluster():
    with test_cluster() as cluster:
        yield cluster


@pytest.fixture
def pg_options(pg_cluster):
    with isolated_database(pg_cluster) as database:
        yield database
