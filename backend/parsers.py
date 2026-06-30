"""Parsers for RWS responses."""

import urllib.parse
from html.parser import HTMLParser


class DirectoryListingParser(HTMLParser):
    """Parse <a href=\"...\">Name</a> entries from a fileservice listing."""

    def __init__(self):
        super().__init__()
        self.entries = []
        self._href = None
        self._text = []

    def handle_starttag(self, tag, attrs):
        if tag.lower() == "a":
            self._href = dict(attrs).get("href")
            self._text = []

    def handle_endtag(self, tag):
        if tag.lower() == "a" and self._href is not None:
            text = "".join(self._text).strip()
            href = self._href.strip()
            if text and href not in ("../", "") and not href.startswith("?"):
                self.entries.append({"name": text, "href": href})
            self._href = None
            self._text = []

    def handle_data(self, data):
        if self._href is not None:
            self._text.append(data)


def parse_json_listing(body, base_path):
    """Try to extract directory entries from a RWS JSON response."""
    entries = []
    for item in body.get("_embedded", {}).get("_state", body.get("_state", [])):
        name = item.get("_title") or item.get("name")
        href = item.get("href", "")
        if name:
            full_path = urllib.parse.urljoin(base_path, href)
            entries.append({
                "name": name,
                "path": full_path,
                "is_dir": href.endswith("/"),
            })
    return entries
