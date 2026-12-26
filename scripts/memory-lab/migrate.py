"""Run the pinned Hindsight migrations without starting its API or worker."""

import os

from hindsight_api.migrations import run_migrations_for_schemas


if __name__ == "__main__":
    run_migrations_for_schemas(
        os.environ["HINDSIGHT_API_DATABASE_URL"],
        [os.environ["HINDSIGHT_API_DATABASE_SCHEMA"]],
        embedding_dimension=int(os.environ["HINDSIGHT_API_EMBEDDINGS_ONNX_DIMENSIONS"]),
        vector_extension=os.environ["HINDSIGHT_API_VECTOR_EXTENSION"],
        text_search_extension=os.environ["HINDSIGHT_API_TEXT_SEARCH_EXTENSION"],
    )
