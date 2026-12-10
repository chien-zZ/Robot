"""Run one Robot knowledge request over pipes without opening a socket."""

import asyncio
import json
import os
import sys

import httpx

from .api import create_app
from .db import configured_database


async def main() -> None:
    request = json.loads(sys.stdin.buffer.readline())
    body = sys.stdin.buffer.read()
    app = create_app(configured_database(), os.environ["MYPROJECT_KB_SERVICE_TOKEN"])
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://robot.internal") as client:
            response = await client.request(
                request["method"], request["path"], headers=request["headers"], content=body
            )
    header = {"status": response.status_code, "headers": dict(response.headers)}
    sys.stdout.buffer.write(json.dumps(header).encode("ascii") + b"\n" + response.content)


if __name__ == "__main__":
    asyncio.run(main())
