import io
import subprocess
import unittest
from unittest.mock import MagicMock, patch
from xml.etree import ElementTree as XML

from packages.landing.api.rss import feed
from scripts import chirp_updates as updates


class UpdateTests(unittest.TestCase):
    def test_numeric_stable_versions_only(self):
        rss = feed(["v1.2.0", "v1.10.0", "v1.2.0", "canary", "v2.0.0-rc", "sha-abc"])
        self.assertEqual(
            [n.text for n in XML.fromstring(rss).findall("./channel/item/guid")],
            ["v1.10.0", "v1.2.0"],
        )
        first = XML.fromstring(rss).find("./channel/item")
        self.assertTrue(first.findtext("link").endswith("/compare/v1.2.0...v1.10.0"))
        self.assertIn(
            "/blob/v1.10.0/docs/deploy.md#updating", first.findtext("description")
        )
        with self.assertRaises(ValueError):
            feed(["canary"])

    def test_registry_disagreement(self):
        release, latest = MagicMock(), MagicMock()
        for response, char in [(release, "a"), (latest, "b")]:
            response.__enter__.return_value.headers = {
                "Docker-Content-Digest": "sha256:" + char * 64
            }
        with patch.object(
            updates,
            "urlopen",
            side_effect=[io.BytesIO(b'{"token":"test"}'), release, latest],
        ):
            with self.assertRaisesRegex(ValueError, "does not match"):
                updates.verified_image("v1.0.0")

    def run_check(self, *args):
        with (
            patch("sys.argv", ["check", *args]),
            patch.object(updates, "urlopen", return_value=io.BytesIO(feed(["v1.0.0"]))),
        ):
            updates.main()

    @patch.object(updates, "verified_image", return_value="pinned")
    @patch("subprocess.run")
    def test_opt_in_and_no_downgrade(self, run, verify):
        self.run_check("v0.9.0")
        self.run_check("v1.0.0", "--install", "./apply")
        self.run_check("v1.1.0", "--install", "./apply")
        run.assert_not_called()
        verify.assert_called_once_with("v1.0.0")
        run.side_effect = subprocess.CalledProcessError(1, "apply")
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_check("v0.9.0", "--install", "./apply")
        self.assertEqual(run.call_args.args[0], ["./apply", "v1.0.0", "pinned"])
        self.assertTrue(run.call_args.kwargs["check"])

    @patch.object(updates, "verified_image", return_value="pinned")
    @patch("subprocess.run")
    def test_install_matches_review(self, run, verify):
        args = ("v0.8.0", "--install", "./apply", "--expected")
        with self.assertRaisesRegex(ValueError, "version changed"):
            self.run_check(*args, "v0.9.0", "pinned")
        verify.assert_not_called()
        with self.assertRaisesRegex(ValueError, "digest changed"):
            self.run_check(*args, "v1.0.0", "old")
        run.assert_not_called()
        self.run_check(*args, "v1.0.0", "pinned")
        run.assert_called_once()

    @patch.dict("os.environ", CHIRP_ACCESS="test")
    @patch.object(updates, "build_opener")
    @patch.object(updates, "verified_image", return_value="pinned")
    @patch("subprocess.run")
    def test_rechecks_automatic_policy(self, run, verify, opener):
        args = (
            "v0.8.0",
            "--install",
            "./apply",
            "--expected",
            "v1.0.0",
            "pinned",
            "--automatic",
            "https://board.test",
        )
        opener.return_value.open.side_effect = [
            io.BytesIO(b'{"policy":"off"}'),
            TimeoutError(),
            io.BytesIO(b'{"policy":"automatic"}'),
        ]
        with self.assertRaises(ValueError):
            self.run_check(*args)
        with self.assertRaises(TimeoutError):
            self.run_check(*args)
        run.assert_not_called()
        self.run_check(*args)
        run.assert_called_once()
        self.assertNotIn("CHIRP_ACCESS", run.call_args.kwargs["env"])

    @patch.dict("os.environ", CHIRP_ACCESS="test")
    @patch.object(updates, "build_opener")
    def test_notice_reuses_key_and_body(self, opener):
        send = opener.return_value.open
        send.side_effect = [io.BytesIO(b'{"id":"m"}') for _ in range(2)]
        for _ in range(2):
            updates.notify("https://example.org", "v1.0.0", "pinned")
        a, b = [call.args[0] for call in send.call_args_list]
        self.assertEqual(a.data, b.data)
        self.assertEqual(a.headers["Idempotency-key"], b.headers["Idempotency-key"])
