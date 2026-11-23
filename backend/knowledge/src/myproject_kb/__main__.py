import argparse
import os
from pathlib import Path

import uvicorn
from myproject_model_settings import ModelSettingsError

from .api import create_app
from .db import migrate
from .embedding import EmbeddingClient, EmbeddingUnavailable
from .embedding_backfill import backfill_embeddings
from .model_settings import MODEL_FIELDS, settings_store


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--database", required=True, type=Path)
    parser.add_argument("command", choices=["migrate", "serve", "backfill-embeddings"])
    parser.add_argument("--port", default=18002, type=int)
    args = parser.parse_args()
    if args.command == "migrate":
        migrate(args.database)
    elif args.command == "backfill-embeddings":
        try:
            # 一次回填只使用一份快照，以免混用不同模型的向量。
            embedding = EmbeddingClient.from_configuration(
                settings_store().read(MODEL_FIELDS["embedding"])
            )
            if embedding is None:
                parser.error("Configure the embedding base URL and model before backfilling")
            count = backfill_embeddings(args.database, embedding)
        except EmbeddingUnavailable:
            parser.exit(1, "Embedding backfill interrupted. Completed batches can be reused.\n")
        except (ModelSettingsError, OSError):
            parser.exit(1, "Embedding model settings unavailable.\n")
        print(f"新增嵌入索引片段数：{count}")
    else:
        app = create_app(args.database, os.environ.get("MYPROJECT_KB_SERVICE_TOKEN", ""))
        uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False)


if __name__ == "__main__":
    main()
