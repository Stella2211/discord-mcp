"""discord-mail-notify.py の Wake API POST（post_wake）のテスト。

実行: python3 -m unittest test_discord_mail_notify_wake -v
（client/dot のテストと同じ unittest 方式。外部には繋がない）
"""
import importlib.util
import json
import pathlib
import unittest
import urllib.error
from types import SimpleNamespace as NS
from unittest.mock import MagicMock, patch

_spec = importlib.util.spec_from_file_location(
    "discord_mail_notify", pathlib.Path(__file__).with_name("discord-mail-notify.py"))
notify = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(notify)

MSG = {"id": "100000000000000005", "channel_id": "100000000000000002",
       "guild_id": "100000000000000001", "content": "本文は送らない",
       "author": {"username": "someone"}}


def _ok_response():
    resp = MagicMock()
    resp.read.return_value = b"{}"
    resp.__enter__.return_value = resp
    resp.__exit__.return_value = False
    return resp


class PostWakeTest(unittest.TestCase):
    def test_unset_url_does_nothing(self):
        cfg = NS(wake_api_url="")
        with patch.object(notify.urllib.request, "urlopen") as urlopen:
            notify.post_wake(cfg, MSG)
        urlopen.assert_not_called()

    def test_posts_ids_only(self):
        cfg = NS(wake_api_url="http://127.0.0.1:8787/")  # 末尾スラッシュは Config で除去される想定だが関数側でも壊れない
        with patch.object(notify.urllib.request, "urlopen", return_value=_ok_response()) as urlopen:
            notify.post_wake(cfg, MSG)
        req = urlopen.call_args.args[0]
        self.assertTrue(req.full_url.endswith("/notify"))
        body = json.loads(req.data.decode("utf-8"))
        self.assertEqual(body, {
            "message_id": "100000000000000005",
            "channel_id": "100000000000000002",
            "guild_id": "100000000000000001",
        })

    def test_failure_is_swallowed(self):
        cfg = NS(wake_api_url="http://127.0.0.1:8787")
        with patch.object(notify.urllib.request, "urlopen",
                          side_effect=urllib.error.URLError("refused")):
            notify.post_wake(cfg, MSG)  # 例外が出ないこと


if __name__ == "__main__":
    unittest.main()
