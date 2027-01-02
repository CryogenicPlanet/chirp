"""Vercel function for the stable board image feed."""

import json
import re
from http.server import BaseHTTPRequestHandler
from urllib.parse import quote
from urllib.request import Request, urlopen
from xml.etree import ElementTree as XML

REPO = "cryogenicplanet/chirp"


def releases():
    with urlopen(
        f"https://ghcr.io/token?service=ghcr.io&scope=repository:{REPO}:pull",
        timeout=10,
    ) as response:
        token = json.load(response)["token"]
    last = ""
    while True:
        url = f"https://ghcr.io/v2/{REPO}/tags/list?n=1000&last={quote(last, safe='')}"
        with urlopen(
            Request(url, headers={"Authorization": f"Bearer {token}"}), timeout=10
        ) as response:
            tags = json.load(response)["tags"]
            yield from tags
            if not response.headers.get("Link"):
                return
            if not tags or tags[-1] == last:
                raise ValueError("Registry pagination stalled")
            last = tags[-1]


def feed(tags):
    versions = {tag for tag in tags if re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag)}
    if not versions:
        raise ValueError("No published releases")
    rss = XML.Element("rss", version="2.0")
    channel = XML.SubElement(rss, "channel")
    XML.SubElement(channel, "title").text = "Chirp releases"
    XML.SubElement(channel, "link").text = "https://chirp.wiki/"
    XML.SubElement(
        channel, "description"
    ).text = "Stable self-hosted Chirp board images"
    ordered = sorted(versions, key=lambda v: tuple(map(int, v[1:].split("."))))
    github = "https://github.com/CryogenicPlanet/chirp"
    for index in reversed(range(len(ordered))):
        tag = ordered[index]
        item = XML.SubElement(channel, "item")
        XML.SubElement(item, "title").text = f"Chirp {tag}"
        XML.SubElement(item, "guid", isPermaLink="false").text = tag
        XML.SubElement(item, "link").text = (
            f"{github}/compare/{ordered[index - 1]}...{tag}"
            if index
            else f"{github}/tree/{tag}"
        )
        XML.SubElement(item, "description").text = (
            f"Board image ghcr.io/{REPO}:{tag}. "
            "Existing boards retain their editable app and pages. "
            f'<a href="{github}/blob/{tag}/docs/deploy.md#updating">Upgrade instructions</a>'
        )
    return XML.tostring(rss, encoding="utf-8", xml_declaration=True)


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        try:
            body = feed(releases())
        except (OSError, ValueError, KeyError, TypeError):
            self.send_error(502, "Cannot read published Chirp versions")
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/rss+xml; charset=utf-8")
        self.send_header("Cache-Control", "public, max-age=60, s-maxage=300")
        self.end_headers()
        self.wfile.write(body)
