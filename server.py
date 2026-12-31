#!/usr/bin/env python3
"""Stoorage local development server with clean URL routing."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
import mimetypes

HOST = "0.0.0.0"  # Listens on localhost and all network interfaces.
PORT = 1111
ROOT = Path(__file__).resolve().parent / "public"  # Same folder wrangler.jsonc publishes.
PAGES = ("donate", "support")
SECTIONS = ("features", "security", "pricing", "about")  # Now part of the home page.
ROUTES = {"/": "/index.html", "/home": "/index.html"}
ROUTES.update({f"/{page}": f"/{page}.html" for page in PAGES})
REDIRECTS = {"/index.html": "/"}
REDIRECTS.update({f"/{page}.html": f"/{page}" for page in PAGES})
for section in SECTIONS:
    REDIRECTS[f"/{section}"] = REDIRECTS[f"/{section}.html"] = f"/#{section}"


class StoorageHandler(SimpleHTTPRequestHandler):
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

    def list_directory(self, path):
        self.send_error(404)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    mimetypes.add_type("text/css", ".css")
    mimetypes.add_type("application/javascript", ".js")
    server = ThreadingHTTPServer((HOST, PORT), partial(StoorageHandler, directory=ROOT))
    print(f"Serving files from: {ROOT}")
    print(f"Local:  http://127.0.0.1:{PORT}")
    print(f"Public: http://173.75.227.87:{PORT}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Stoorage development server...")
    finally:
        server.server_close()
