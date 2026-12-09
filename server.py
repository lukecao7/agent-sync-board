#!/usr/bin/env python3
"""Read-only local HTTP server for Agent Sync Board (127.0.0.1 only)."""
from __future__ import annotations

import argparse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import time
from urllib.parse import parse_qs, urlparse

from scanner import collect_board_state, execute_sync_action, get_item_detail, preview_sync_action

PUBLIC_DIR = Path(__file__).resolve().parent / "public"
MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
}


class StateCache:
    def __init__(self, ttl_seconds: float = 15.0) -> None:
        self.ttl = ttl_seconds
        self._store: dict[tuple[bool, bool], tuple[float, dict]] = {}

    def get(self, *, check_remote: bool, include_demo: bool, refresh: bool = False) -> dict:
        key = (check_remote, include_demo)
        now = time.monotonic()
        if not refresh and key in self._store:
            ts, payload = self._store[key]
            if now - ts < self.ttl:
                return payload
        payload = collect_board_state(check_remote=check_remote, include_demo=include_demo)
        self._store[key] = (now, payload)
        return payload


def make_handler(cache: StateCache):
    class ReadOnlyBoardHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args) -> None:
            # Keep logs concise and clean
            return

        def _send_json(self, payload: dict, status: int = HTTPStatus.OK) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _send_file(self, file_path: Path) -> None:
            try:
                resolved = file_path.resolve()
                public_root = PUBLIC_DIR.resolve()
                if not str(resolved).startswith(str(public_root) + "/") or not resolved.is_file():
                    self._send_json({"ok": False, "error": "Not found"}, HTTPStatus.NOT_FOUND)
                    return
                data = resolved.read_bytes()
            except OSError:
                self._send_json({"ok": False, "error": "Unable to read asset"}, HTTPStatus.INTERNAL_SERVER_ERROR)
                return

            ctype = MIME_TYPES.get(resolved.suffix.lower(), "application/octet-stream")
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)

        def _reject_write(self) -> None:
            self._send_json(
                {
                    "ok": False,
                    "error": "Agent Sync Board 当前为只读看板，不接受写入、修改定时任务或远端推送请求。",
                },
                HTTPStatus.METHOD_NOT_ALLOWED,
            )

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path != "/api/sync-action":
                self._reject_write()
                return
            if self.headers.get("X-Agent-Sync-Confirm") != "1":
                self._send_json({"ok": False, "error": "缺少显式确认标识"}, HTTPStatus.FORBIDDEN)
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(min(length, 8192))
                body = json.loads(raw.decode("utf-8")) if raw else {}
            except (ValueError, json.JSONDecodeError):
                self._send_json({"ok": False, "error": "无效请求体"}, HTTPStatus.BAD_REQUEST)
                return
            if not body.get("confirmed"):
                self._send_json({"ok": False, "error": "需用户点击确认后才执行上传"}, HTTPStatus.FORBIDDEN)
                return
            res = execute_sync_action(str(body.get("kind", "")), str(body.get("id", "")))
            cache._store.clear()
            status = HTTPStatus.OK if res.get("ok") else HTTPStatus.CONFLICT
            self._send_json(res, status)

        def do_PUT(self) -> None:
            self._reject_write()

        def do_PATCH(self) -> None:
            self._reject_write()

        def do_DELETE(self) -> None:
            self._reject_write()

        def do_HEAD(self) -> None:
            self.do_GET()

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if path == "/api/health":
                self._send_json({"ok": True, "service": "agent-sync-board", "read_only": True})
                return

            if path == "/api/state":
                include_demo = qs.get("demo", ["0"])[0] in ("1", "true", "yes")
                check_remote = qs.get("remote", ["1"])[0] not in ("0", "false", "no")
                refresh = qs.get("refresh", ["0"])[0] in ("1", "true", "yes")
                payload = cache.get(check_remote=check_remote, include_demo=include_demo, refresh=refresh)
                self._send_json(payload)
                return

            if path == "/api/snapshot":
                refresh = qs.get("refresh", ["0"])[0] in ("1", "true", "yes")
                payload = cache.get(check_remote=False, include_demo=False, refresh=refresh)
                self._send_json(payload["shareable_snapshot"])
                return

            if path == "/api/detail":
                kind = qs.get("kind", [""])[0]
                item_id = qs.get("id", [""])[0]
                detail = get_item_detail(kind, item_id)
                if not detail:
                    self._send_json({"ok": False, "error": "Not found"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_json({"ok": True, "detail": detail})
                return

            if path == "/api/sync-plan":
                kind = qs.get("kind", [""])[0]
                item_id = qs.get("id", [""])[0]
                plan = preview_sync_action(kind, item_id)
                if not plan:
                    self._send_json({"ok": False, "error": "Not found"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_json({"ok": True, "plan": plan})
                return

            if path in ("/", "/index.html"):
                self._send_file(PUBLIC_DIR / "index.html")
                return

            rel = path.lstrip("/")
            if rel in ("styles.css", "app.js"):
                self._send_file(PUBLIC_DIR / rel)
                return

            self._send_json({"ok": False, "error": "Not found"}, HTTPStatus.NOT_FOUND)

    return ReadOnlyBoardHandler


def create_server(host: str = "127.0.0.1", port: int = 4391) -> ThreadingHTTPServer:
    if host not in ("127.0.0.1", "localhost"):
        raise ValueError("Agent Sync Board only binds to localhost (127.0.0.1).")
    cache = StateCache()
    return ThreadingHTTPServer((host, port), make_handler(cache))


def main() -> int:
    parser = argparse.ArgumentParser(description="Run Agent Sync Board local read-only server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4391)
    args = parser.parse_args()

    httpd = create_server(args.host, args.port)
    print(f"Agent Sync Board listening on http://{args.host}:{args.port} (read-only)", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
