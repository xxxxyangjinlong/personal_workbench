"""常用链接模块：只读链接清单，并把链接页面暴露为 MCP Apps UI。"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
UI = "ui://quick-links/index"


def schema(properties=None, required=None):
    return {"type": "object", "properties": properties or {}, "required": required or [], "additionalProperties": False}


TOOLS = [
    {
        "name": "list_links",
        "description": "列出个人工作台保存的常用链接",
        "inputSchema": schema(),
        "annotations": {"readOnlyHint": True},
        "_meta": {"ui": {"resourceUri": UI}},
    }
]


def load_links():
    value = json.loads((ROOT / "links.json").read_text(encoding="utf-8"))
    links = value.get("links") if isinstance(value, dict) else None
    if not isinstance(links, list):
        raise ValueError("links.json 缺少 links 数组")
    return [item for item in links if isinstance(item, dict) and item.get("name") and item.get("url")]


def call(name, arguments):
    del arguments
    if name != "list_links":
        raise ValueError("Unknown tool")
    links = load_links()
    value = {"links": links}
    return {
        "content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False)}],
        "structuredContent": value,
    }


def handle(message):
    method, params = message.get("method"), message.get("params") or {}
    if method == "initialize":
        return {
            "protocolVersion": "2025-11-25",
            "capabilities": {"tools": {}, "resources": {}},
            "serverInfo": {"name": "quick-links", "version": "0.1.0"},
        }
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": TOOLS}
    if method == "tools/call":
        try:
            return call(params.get("name", ""), params.get("arguments", {}))
        except (OSError, ValueError, json.JSONDecodeError) as error:
            return {"isError": True, "content": [{"type": "text", "text": str(error)}]}
    if method == "resources/list":
        return {"resources": [{"uri": UI, "name": "常用链接", "mimeType": "text/html;profile=mcp-app"}]}
    if method == "resources/read" and params.get("uri") == UI:
        return {"contents": [{"uri": UI, "mimeType": "text/html;profile=mcp-app", "text": (ROOT / "page.html").read_text(encoding="utf-8")}]}
    raise ValueError("Unsupported method")


def serve():
    for line in sys.stdin:
        try:
            message = json.loads(line)
            if "id" not in message:
                continue
            try:
                response = {"jsonrpc": "2.0", "id": message["id"], "result": handle(message)}
            except Exception as error:
                print(str(error), file=sys.stderr, flush=True)
                response = {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32603, "message": "Module request failed"}}
            print(json.dumps(response, ensure_ascii=False), flush=True)
        except json.JSONDecodeError:
            print("Invalid JSON request", file=sys.stderr, flush=True)


if __name__ == "__main__":
    serve()
