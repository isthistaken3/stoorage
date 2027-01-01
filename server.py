#!/usr/bin/env python3
"""Kivero Storage local development server with clean URL routing."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
import json
import mimetypes

HOST = "0.0.0.0"  # Listens on localhost and all network interfaces.
PORT = 1111
ROOT = Path(__file__).resolve().parent / "public"  # Same folder wrangler.jsonc publishes.
PAGES = ("account", "donate", "files", "interest", "support")
SECTIONS = ("features", "security", "pricing", "about")  # Now part of the home page.
ROUTES = {"/": "/index.html", "/home": "/index.html"}
ROUTES.update({f"/{page}": f"/{page}.html" for page in PAGES})
APP_VIEWS = ("home", "recent", "starred", "shared", "trash", "search", "settings", "feedback")
ROUTES.update({f"/files/{view}": "/files.html" for view in APP_VIEWS})
REDIRECTS = {"/index.html": "/"}
REDIRECTS.update({f"/{page}.html": f"/{page}" for page in PAGES})
for section in SECTIONS:
    REDIRECTS[f"/{section}"] = REDIRECTS[f"/{section}.html"] = f"/#{section}"


class StorageHandler(SimpleHTTPRequestHandler):
    def send_head(self):
        """Redirect old URLs to their new address (keep in sync with index.ts)."""
        parts = urlsplit(self.path)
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
        body = json.dumps({
            "ok": False,
            "message": "This is a local preview without a database, so your answers were not saved. "
                       "Run \"npx wrangler dev\" to test the form.",
        }).encode()
        self.send_response(503)
        self.send_header("Content-Type", "application/json")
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
    print(f"Public: http://173.75.227.87:{PORT}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Kivero Storage development server...")
    finally:
        server.server_close()
