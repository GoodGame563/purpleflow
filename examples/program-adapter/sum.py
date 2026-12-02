"""Minimal Harness CLI adapter example: one JSON request in, one JSON reply out."""
import json
import sys

request = json.load(sys.stdin)
envelope = {
    "protocol": 1,
    "method": request["method"],
    "key": request["key"],
    "operation": request["operation"],
}

if request["method"] == "preflight":
    envelope.update(state="ready", checked=["runtime", "config", "connection"])
elif request["method"] == "execute":
    total = request["input"]["x"] + request["input"]["y"]
    envelope.update(state="succeeded", output={"sum": total}, artifacts={"receipt": str(total)})
else:
    envelope.update(state="unknown")

sys.stdout.write(json.dumps(envelope, ensure_ascii=False, separators=(",", ":")))
