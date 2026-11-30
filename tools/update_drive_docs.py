#!/usr/bin/env python3
"""Refresh DOC/drive-docs.json from the public Google Drive folder.

The browser cannot read drive.google.com directly (CORS), so the list is
refreshed server-side: this script runs on a schedule in GitHub Actions and
commits the manifest. The site re-fetches the manifest every time the
documentation section is opened.

usage: python tools/update_drive_docs.py [output.json]
"""

from __future__ import annotations

import json
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

FOLDER_ID = "1vLiJOqKaBISrVerQ0PVYCpb6b7ZCoXY5"
FOLDER_URL = f"https://drive.google.com/drive/folders/{FOLDER_ID}?usp=sharing"
LIST_URL = f"https://drive.google.com/embeddedfolderview?id={FOLDER_ID}#list"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)


def fetch(url: str) -> str:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Language": "ru,en"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read().decode("utf-8", errors="replace")


def parse_entries(html: str) -> list[dict]:
    chunks = re.split(r'<div class="flip-entry" id="entry-([^"]+)"', html)
    files: list[dict] = []
    seen: set[str] = set()
    for index in range(1, len(chunks) - 1, 2):
        file_id = chunks[index].strip()
        body = chunks[index + 1]
        title = re.search(r"flip-entry-title[^>]*>([^<]+)<", body)
        if not title or file_id in seen:
            continue
        seen.add(file_id)
        files.append(
            {
                "name": title.group(1).strip(),
                "id": file_id,
                "url": f"https://drive.google.com/file/d/{file_id}/view",
            }
        )
    return files


def main() -> int:
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "DOC" / "drive-docs.json"

    html = fetch(LIST_URL)
    folder_name = re.search(r"<title>([^<]*)</title>", html)
    files = parse_entries(html)
    files.sort(key=lambda item: item["name"].casefold())

    payload = {
        "folder": {
            "id": FOLDER_ID,
            "name": (folder_name.group(1).strip() if folder_name else "ACS-15"),
            "url": FOLDER_URL,
        },
        "generated": datetime.now(tz=timezone.utc).isoformat(timespec="seconds"),
        "files": files,
    }

    previous = None
    if output.exists():
        try:
            previous = json.loads(output.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            previous = None

    # Ничего не изменилось — не трогаем файл, чтобы не плодить коммиты,
    # но обновляем время проверки.
    if previous and previous.get("files") == files:
        payload["generated"] = datetime.now(tz=timezone.utc).isoformat(timespec="seconds")
        previous.update({"generated": payload["generated"], "folder": payload["folder"]})
        payload = previous

    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"{output}: {len(files)} files")
    for item in files:
        print(f"  - {item['name']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
