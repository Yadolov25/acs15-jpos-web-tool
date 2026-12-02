"""Refresh DOC/fw-files.json — the list of firmware files from the Drive folder FW."""

from __future__ import annotations

import json
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

FOLDER_ID = "18YFzjkJTqt9iEO2AGoY0RiO8BwEcHCoX"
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
                "download": f"https://drive.usercontent.google.com/download?id={file_id}&export=download",
            }
        )
    return files


def main() -> int:
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "DOC" / "fw-files.json"

    html = fetch(LIST_URL)
    files = parse_entries(html)
    files.sort(key=lambda item: item["name"].casefold())

    payload = {
        "folder": {"id": FOLDER_ID, "name": "FW", "url": FOLDER_URL},
        "generated": datetime.now(tz=timezone.utc).isoformat(timespec="seconds"),
        "files": files,
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"{output}: {len(files)} files")
    for item in files:
        print(f"  - {item['name']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
