"""Local OpenAI-compatible fixture for retry and citation-validation checks."""

import argparse
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from time import monotonic


class Handler(BaseHTTPRequestHandler):
    attempts = 0
    started = monotonic()

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        instructions, payload = body["messages"]
        data = json.loads(payload["content"])
        Handler.attempts += 1
        code = {1: 429, 2: 503}.get(Handler.attempts)
        print(json.dumps({"step": Handler.attempts, "status": code or 200,
                          "elapsed": round(monotonic() - self.started, 3)}), flush=True)
        if code:
            self.output(code, {"error": {"message": "Fixture injected a transient provider response"}})
            return
        relevant = next(row for row in data["evidence"] if "30" in row["quote"] or
                        "thirty" in row["quote"].lower())
        evidence_id = relevant["evidence_id"]
        if instructions["content"].startswith("Draft"):
            content = {"claims": [
                {"statement": "The request timeout is 30 seconds.", "citations": [evidence_id]},
                {"statement": "Unverified fallback.", "citations": ["E9999"]},
            ]}
        else:
            content = {"reviews": [
                {"index": 0, "verdict": "supported", "citations": [evidence_id]},
                {"index": 1, "verdict": "supported", "citations": ["E9999"]},
            ]}
        self.output(200, {"id": "fixture-1", "model": "fixture", "created": 1,
                          "choices": [{"index": 0, "finish_reason": "stop",
                                       "message": {"role": "assistant", "content": json.dumps(content)}}]})

    def output(self, code, payload):
        data = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_args):
        pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=18768)
    args = parser.parse_args()
    HTTPServer(("127.0.0.1", args.port), Handler).serve_forever()
