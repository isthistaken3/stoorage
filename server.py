#!/usr/bin/env python3
"""Quick local preview of the pages. It has no accounts or files: for those, run "npx wrangler dev"."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
import json
import mimetypes

HOST = "0.0.0.0"  # Listens on localhost and all network interfaces.
PORT = 1111
ROOT = Path(__file__).resolve().parent / "public"  # Same folder wrangler.jsonc publishes.
PAGES = ("account", "billing", "contact", "donate", "files", "privacy", "support")
SECTIONS = ("features", "security", "pricing", "about")  # Now part of the home page.
ROUTES = {"/": "/index.html"}  # Nobody is logged in here, so it's always the public page (see home.ts).
ROUTES.update({f"/{page}": f"/{page}.html" for page in PAGES})
APP_VIEWS = ("home", "recent", "starred", "shared", "trash", "search", "settings", "feedback")
ROUTES.update({f"/files/{view}": "/files.html" for view in APP_VIEWS})
REDIRECTS = {"/index.html": "/", "/home": "/", "/error.html": "/", "/interest": "/account", "/interest.html": "/account"}
REDIRECTS.update({f"/{page}.html": f"/{page}" for page in PAGES})
for section in SECTIONS:
    REDIRECTS[f"/{section}"] = REDIRECTS[f"/{section}.html"] = f"/#{section}"


class StorageHandler(SimpleHTTPRequestHandler):
    def send_head(self):
        """Redirect old URLs to their new address (keep in sync with index.ts)."""
        parts = urlsplit(self.path)
        if parts.path == "/api/auth/get-session":
            return self.send_json(200, None)  # Nobody is logged in.
        if parts.path.startswith("/api/"):
            return self.send_json(503, {"code": "local_preview", "message":
                "This is the quick preview (server.py), which doesn't have logging in or files. "
                "To use them on this computer, run \"npx wrangler dev\" and open http://localhost:8787."})
        target = REDIRECTS.get(parts.path.rstrip("/"))
        if target is None:
            return super().send_head()
        path, _, fragment = target.partition("#")
        self.send_response(301)
        self.send_header("Location", urlunsplit(("", "", path, parts.query, fragment)))
        self.send_header("Content-Length", "0")
        self.end_headers()
        return None

    def translate_path(self, path):
        """Map clean routes to HTML; the base class safely resolves the rest."""
        route = urlsplit(path).path.rstrip("/") or "/"
        return super().translate_path(ROUTES.get(route, path))

    def do_POST(self):
        """Refuse form submissions: only the Worker can reach the database.

        To test the form for real, run "npx wrangler dev" instead of this server.
        """
        if urlsplit(self.path).path.rstrip("/") != "/api/interest":
            self.send_error(404)
            return
        # Read and discard the answers so the browser gets the reply cleanly.
        self.rfile.read(min(int(self.headers.get("Content-Length") or 0), 65536))
        self.close_connection = True
        self.send_json(503, {
            "ok": False,
            "message": "This is a local preview without a database, so your answers were not saved. "
                       "Run \"npx wrangler dev\" to test the form.",
        })

    def send_json(self, status, content):
        body = json.dumps(content).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_error(self, code, message=None, explain=None):
        """Show the same page as the Worker for unknown addresses."""
        if code != 404 or self.command != "GET":
            super().send_error(code, message, explain)
            return
        body = (ROOT / "error.html").read_bytes()
        self.send_response(404)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def list_directory(self, path):
        self.send_error(404)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    mimetypes.add_type("text/css", ".css")
    mimetypes.add_type("application/javascript", ".js")
    server = ThreadingHTTPServer((HOST, PORT), partial(StorageHandler, directory=ROOT))
    print(f"Serving files from: {ROOT}")
    print(f"Local:  http://127.0.0.1:{PORT}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Kivero Storage development server...")
    finally:
        server.server_close()
