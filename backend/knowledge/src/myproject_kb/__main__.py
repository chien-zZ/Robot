import argparse

from myproject_model_settings import ModelSettingsError

from .db import configured_database, require_current
from .embedding import EmbeddingClient, EmbeddingUnavailable
from .embedding_backfill import backfill_embeddings
from .model_settings import MODEL_FIELDS, settings_store


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["check", "backfill-embeddings"])
    args = parser.parse_args()
    if args.command == "check":
        require_current(configured_database())
    elif args.command == "backfill-embeddings":
        try:
            # 一次回填只使用一份快照，以免混用不同模型的向量。
            embedding = EmbeddingClient.from_configuration(
                settings_store().read(MODEL_FIELDS["embedding"])
            )
            if embedding is None:
                parser.error("Configure the embedding base URL and model before backfilling")
            count = backfill_embeddings(configured_database(), embedding)
        except EmbeddingUnavailable:
            parser.exit(1, "Embedding backfill interrupted. Completed batches can be reused.\n")
        except (ModelSettingsError, OSError):
            parser.exit(1, "Embedding model settings unavailable.\n")
        print(f"新增嵌入索引片段数：{count}")


if __name__ == "__main__":
    main()
