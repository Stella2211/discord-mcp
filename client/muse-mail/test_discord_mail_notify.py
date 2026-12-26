import importlib
import unittest
from pathlib import Path
from unittest.mock import patch

with patch.object(Path, "home", return_value=Path("/mock")):
    notify = importlib.import_module("discord-mail-notify")


class NoticeTest(unittest.TestCase):
    def test_sender_label(self):
        for bot, webhook_id, kind in (
            (False, None, ""),
            (True, None, "・Bot"),
            (False, "456", "・Webhook"),
            (True, "456", "・Webhook"),
        ):
            with self.subTest(bot=bot, webhook_id=webhook_id):
                msg = {
                    "guild_id": "10", "channel_id": "20",
                    "author": {"id": "123", "username": "Sam", "bot": bot},
                    "member": {"nick": "Sam | Design"},
                    "webhook_id": webhook_id,
                    "content": "Lunch at noon?\nSee you there.",
                }
                self.assertEqual(
                    notify.build_notice(msg, "Club", "plans"),
                    "DiscordのClub(10) | #plans(20) に新しい投稿がありました：\n"
                    f"user_id 123{kind} | Sam ／ Design: Lunch at noon?\nSee you there.",
                )

    def test_mentions_keep_display_names_only(self):
        msg = {
            "author": {"id": "123", "global_name": "Sam"},
            "mentions": [{"id": "100000000000000001", "username": "Alex"}],
            "content": "Hello <@100000000000000001>!",
            "attachments": [{"filename": "map.png"}],
        }
        self.assertEqual(
            notify.build_notice(msg, "Club", "plans").split("\n", 1)[1],
            "user_id 123 | Sam: Hello @Alex! [添付: map.png]",
        )


if __name__ == "__main__":
    unittest.main()
