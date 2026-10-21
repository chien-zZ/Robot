from collections.abc import Generator
from uuid import UUID

from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.config import settings
from app.models import Base, User

LOCAL_USER_ID = UUID("00000000-0000-4000-8000-000000000001")

engine_options = {"pool_pre_ping": True}
if settings.database_url.startswith("sqlite"):
    engine_options["connect_args"] = {"check_same_thread": False}
engine = create_engine(settings.database_url, **engine_options)
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def get_db() -> Generator[Session, None, None]:
    with SessionLocal() as session:
        yield session


def get_current_user_id(session: Session) -> UUID:
    user = session.scalar(select(User).where(User.id == LOCAL_USER_ID))
    if user is None:
        session.add(User(id=LOCAL_USER_ID, email=None))
        session.commit()
    return LOCAL_USER_ID


def create_schema_for_tests() -> None:
    Base.metadata.create_all(engine)
