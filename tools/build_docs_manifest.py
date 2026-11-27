#!/usr/bin/env python3
"""Build web/DOC/docs.json - the static document index used on GitHub Pages.

The bundled Node server exposes /api/docs and directory listings, but static
hosting (GitHub Pages, any plain file server) provides neither, so the UI falls
back to this manifest. Re-run this script after adding or renaming a document.

usage: python build_docs_manifest.py [DOC directory]
"""

from __future__ import annotations

import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_DIR = Path(__file__).resolve().parents[1] / "DOC"


def read_meta(path: Path) -> tuple[str, str]:
    with path.open("r", encoding="utf-8", errors="replace") as handle:
        head = handle.read(16384)
    title_match = re.search(r"<title[^>]*>(.*?)</title>", head, re.IGNORECASE | re.DOTALL)
    desc_match = re.search(
        r"<meta[^>]+name=[\"']description[\"'][^>]+content=[\"']([^\"']*)[\"']", head, re.IGNORECASE
    ) or re.search(
        r"<meta[^>]+content=[\"']([^\"']*)[\"'][^>]+name=[\"']description[\"']", head, re.IGNORECASE
    )
    title = title_match.group(1).strip() if title_match else ""
    description = desc_match.group(1).strip() if desc_match else ""
    for entity, char in (("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", '"'), ("&#39;", "'")):
        title = title.replace(entity, char)
        description = description.replace(entity, char)
    return title, description


def main() -> int:
    directory = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else DEFAULT_DIR
    files = sorted(p for p in directory.glob("*.htm*") if p.name.lower() != "index.html")

    docs = []
    for path in files:
        title, description = read_meta(path)
        stat = path.stat()
        docs.append(
            {
                "name": path.name,
                "url": f"DOC/{path.name}",
                "title": title or path.name,
                "description": description,
                "size": stat.st_size,
                "modified": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
            }
        )

    docs.sort(key=lambda item: item["title"].casefold())
    payload = {
        "directory": "DOC",
        "generated": datetime.now(tz=timezone.utc).isoformat(timespec="seconds"),
        "docs": docs,
    }
    target = directory / "docs.json"
    target.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"{target}: {len(docs)} documents")
    for doc in docs:
        print(f"  - {doc['title']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
