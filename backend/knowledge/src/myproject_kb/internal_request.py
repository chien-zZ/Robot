"""Serve sequential ASGI requests over private, length-prefixed pipes."""

import asyncio
import json
import os
import struct
import sys
from threading import Event, Thread

import httpx
from anyio import Event as AsyncEvent

from .api import create_app, travel_demo_enabled
from .db import configured_database
from .runs_store import run_engine

SIZES = struct.Struct("!II")
MAX_METADATA = 64 * 1024
MAX_REQUEST = 4 * 1024 * 1024
MAX_RESPONSE = 32 * 1024 * 1024


def read_exact(pipe, size, *, allow_eof=False):
    data = bytearray(size)
    view = memoryview(data)
    offset = 0
    while offset < size:
        count = pipe.readinto(view[offset:])
        if not count:
            if allow_eof and offset == 0:
                return None
            raise ValueError("Truncated knowledge frame")
        offset += count
    return data


def read_frames(pipe, loop, inbox, stop, finished):
    # Watch stdin even during active work so a parent that dies releases its child.
    try:
        while (sizes := read_exact(pipe, SIZES.size, allow_eof=True)) is not None:
            header_size, body_size = SIZES.unpack(sizes)
            if not 0 < header_size <= MAX_METADATA or body_size > MAX_REQUEST:
                raise ValueError("Invalid knowledge frame size")
            header = json.loads(read_exact(pipe, header_size))
            body = bytes(read_exact(pipe, body_size))
            asyncio.run_coroutine_threadsafe(inbox.put((header, body)), loop).result()
            del header, body
    except (ValueError, OSError):
        os._exit(1)
    loop.call_soon_threadsafe(stop)
    if not finished.wait(1):
        os._exit(0)


def write_frame(pipe, header, body=b""):
    metadata = json.dumps(header).encode("ascii")
    if len(metadata) > MAX_METADATA or len(metadata) + len(body) > MAX_RESPONSE:
        raise ValueError("Knowledge response exceeds frame limit")
    pipe.write(SIZES.pack(len(metadata), len(body)))
    pipe.write(metadata)
    pipe.write(body)
    pipe.flush()


async def handle(app, output, cleanup_owner, frame, *, travel=None):
    request, body = frame
    if request == {"cleanup": True} and not body:
        cleanup_owner.set()
        return
    if type(request["id"]) is not int:
        raise ValueError("Invalid knowledge request ID")
    if request.get("travel") is True:
        if travel is None:
            status = 403
            result = {"tool": None, "ok": False, "data": None,
                      "error": {"code": "TRAVEL_DENIED", "message": "差旅操作未完成。"}}
        else:
            from .travel_worker import travel_response

            status, result = await asyncio.to_thread(travel_response, travel, request, body)
        header = {"id": request["id"], "status": status, "headers": {"content-type": "application/json"}}
        write_frame(output, header, json.dumps(result, ensure_ascii=False).encode())
        return
    if not request["path"].startswith("/") or request["path"].startswith("//"):
        raise ValueError("Invalid knowledge request")
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://robot.internal", trust_env=False) as client:
        response = await client.request(request["method"], request["path"], headers=request["headers"], content=body)
    header = {"id": request["id"], "status": response.status_code, "headers": dict(response.headers)}
    write_frame(output, header, response.content)


async def main(output, finished, *, travel=None):
    database = configured_database()
    travel_demo = travel_demo_enabled()
    if not travel_demo:
        travel = None
    key = os.environ.get("ROBOT_TRAVEL_SIGNING_KEY") if travel_demo else None
    engine = run_engine(database) if travel is None and key else None
    inbox = asyncio.Queue(maxsize=1)
    loop = asyncio.get_running_loop()
    task = asyncio.current_task()
    reader = Thread(target=read_frames, args=(sys.stdin.buffer.raw, loop, inbox, task.cancel, finished), daemon=True)
    reader.start()
    cleanup_owner = AsyncEvent()
    try:
        if engine is not None:
            from .travel_ticket import TravelWorkflow
            from .travel_worker import TravelWorker

            travel = TravelWorker(TravelWorkflow(database, engine), bytes.fromhex(key))
        app = create_app(database, os.environ["MYPROJECT_KB_SERVICE_TOKEN"], cleanup_owner=cleanup_owner)
        async with app.router.lifespan_context(app):
            write_frame(output, {"ready": True})
            while True:
                await handle(app, output, cleanup_owner, await inbox.get(), travel=travel)
    except asyncio.CancelledError:
        pass
    finally:
        if engine is not None:
            engine.dispose()


if __name__ == "__main__":
    finished = Event()
    # Keep library output away from the protocol.
    with os.fdopen(os.dup(sys.stdout.fileno()), "wb") as output:
        os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
        try:
            asyncio.run(main(output, finished))
        finally:
            finished.set()
