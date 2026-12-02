"""A cache-busting version token for static assets.

Appended as ?v=<token> to app.js / style.css / icon links so a redeploy always forces
browsers to fetch the new file instead of a stale cached copy (which otherwise
causes "X is not defined" errors when new HTML calls into newer JS).
"""
import hashlib
from pathlib import Path


def _compute() -> str:
    digest = hashlib.md5()
    base = Path("app/static")
    # every file a page links with ?v=: one left off the list keeps its old copy in browsers (and in the phone app's
    # service worker, which caches /static/ by full address) after a deploy
    for name in ("app.js", "style.css", "tokens.css", "skin.css", "shell.js", "shell.css", "look.css", "weather.js", "weather.css",
                 "favicon.svg", "icons/icon-180.png", "../nexus/static/app.js", "../nexus/static/app.css", "../nexus/static/bundle.css"):
        try:
            digest.update((base / name).read_bytes())
        except OSError:
            pass
    return digest.hexdigest()[:8]


STATIC_VERSION = _compute()
