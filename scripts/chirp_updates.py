"""Check the stable release feed from the deployment host. No changes by default."""

import argparse
import json
import os
import re
import subprocess
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen
from xml.etree import ElementTree as XML

REPO = "cryogenicplanet/chirp"


def version(tag):
    if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag):
        raise ValueError(f"Expected vMAJOR.MINOR.PATCH, got {tag!r}")
    return tuple(map(int, tag[1:].split(".")))


def verified_image(tag):
    with urlopen(
        f"https://ghcr.io/token?service=ghcr.io&scope=repository:{REPO}:pull",
        timeout=10,
    ) as response:
        token = json.load(response)["token"]

    def digest(ref):
        headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json",
        }
        request = Request(
            f"https://ghcr.io/v2/{REPO}/manifests/{ref}", headers=headers, method="HEAD"
        )
        with urlopen(request, timeout=10) as response:
            return response.headers.get("Docker-Content-Digest", "")

    pinned = digest(tag)
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", pinned) or pinned != digest("latest"):
        raise ValueError("Release does not match the registry's current stable image")
    return f"ghcr.io/{REPO}@{pinned}"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def notify(board, tag, image):
    origin = urlsplit(board)
    if (
        origin.scheme != "https"
        or not origin.hostname
        or origin.path not in ("", "/")
        or origin.query
        or origin.fragment
        or origin.username
    ):
        raise ValueError("Expected an HTTPS board origin")
    body = {
        "topic": "internal/updates",
        "body": f"Chirp {tag} available. {image} (https://chirp.wiki/rss)",
    }
    headers = {
        "Authorization": "Bearer " + os.environ["CHIRP_ACCESS"],
        "Idempotency-Key": f"chirp-release-{tag}",
        "Content-Type": "application/json",
    }
    request = Request(
        board.rstrip("/") + "/api/messages", json.dumps(body).encode(), headers
    )
    with build_opener(NoRedirect()).open(request, timeout=10) as response:
        if not json.load(response)["id"]:
            raise ValueError("Missing message receipt")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("current", help="installed stable version, e.g. v0.6.0")
    parser.add_argument(
        "--notify", metavar="BOARD", help="post to internal/updates using CHIRP_ACCESS"
    )
    parser.add_argument(
        "--install",
        metavar="HOOK",
        help="run a local executable with version and pinned image",
    )
    parser.add_argument(
        "--expected",
        nargs=2,
        metavar=("VERSION", "IMAGE"),
        help="require the exact version and digest-pinned image from the reviewed check",
    )
    args = parser.parse_args()
    current = version(args.current)
    with urlopen("https://chirp.wiki/rss", timeout=15) as response:
        data = response.read(2_000_001)
        if len(data) > 2_000_000:
            raise ValueError("Release feed too large")
        rss = XML.fromstring(data)
    tag = max(
        rss.findall("./channel/item/guid"), key=lambda node: version(node.text or "")
    ).text
    if args.expected and tag != args.expected[0]:
        raise ValueError("Latest version changed since review")
    if version(tag) <= current:
        print(f"No newer stable version than {args.current}")
        return
    image = verified_image(tag)
    if args.expected and image != args.expected[1]:
        raise ValueError("Image digest changed since review")
    print(tag, image, flush=True)
    if args.notify:
        notify(args.notify, tag, image)
    if args.install:
        env = os.environ.copy()
        env.pop("CHIRP_ACCESS", None)
        subprocess.run([args.install, tag, image], check=True, env=env)


if __name__ == "__main__":
    main()
