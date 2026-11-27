import argparse
from pathlib import Path

from myproject_model_settings import ModelSettingsError

from .db import migrate
from .embedding import EmbeddingClient, EmbeddingUnavailable
from .embedding_backfill import backfill_embeddings
from .model_settings import MODEL_FIELDS, settings_store


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--database", required=True, type=Path)
    parser.add_argument("command", choices=["migrate", "backfill-embeddings"])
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


if __name__ == "__main__":
    main()
