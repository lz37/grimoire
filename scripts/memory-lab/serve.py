"""Observe ONNX forwards in the lab without reading their inputs or results."""

import json
import os
import time

import onnxruntime


GRAPHS = {
    os.environ["HINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_PATH"]: "embedding",
    os.environ["HINDSIGHT_API_RERANKER_ONNX_MODEL_PATH"]: "rerank",
}


def serve(receipts):
    class ObservedSession(onnxruntime.InferenceSession):
        def __init__(self, path_or_bytes, *args, **kwargs):
            super().__init__(path_or_bytes, *args, **kwargs)
            self.lab_graph = GRAPHS.get(os.fspath(path_or_bytes)) if not isinstance(path_or_bytes, bytes) else None

        def run(self, output_names, input_feed, run_options=None):
            if self.lab_graph is None:
                return super().run(output_names, input_feed, run_options)
            started = time.perf_counter_ns()
            outputs = super().run(output_names, input_feed, run_options)
            record = {
                "graph": self.lab_graph,
                "providers": self.get_providers(),
                "elapsed_ns": time.perf_counter_ns() - started,
            }
            os.write(receipts, (json.dumps(record, separators=(",", ":")) + "\n").encode())
            return outputs

    onnxruntime.InferenceSession = ObservedSession
    from hindsight_api.main import main

    main()


if __name__ == "__main__":
    fd = os.open(os.environ["LAB_ONNX_RECEIPTS"], os.O_WRONLY | os.O_APPEND | os.O_CLOEXEC)
    try:
        serve(fd)
    finally:
        os.close(fd)
