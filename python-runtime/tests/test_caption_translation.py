import unittest
from unittest.mock import AsyncMock

from local_audio_runtime.caption_translation import TranslationQueue


class TranslationTests(unittest.IsolatedAsyncioTestCase):
    async def test_final_supersedes_queued_preview_and_drains(self):
        send = AsyncMock()
        queue = TranslationQueue(lambda text: text.upper(), send)
        self.addAsyncCleanup(queue.close)
        await queue.submit(dict(type="partial", id=0, endMs=800, text="draft"))
        await queue.submit(dict(type="final", id=0, endMs=960, text="hello"))
        await queue.finish()
        send.assert_awaited_once_with(dict(type="translation", target="zh", final=True,
                                          id=0, endMs=960, text="HELLO"))

    async def test_preview_rate_limit_and_recovery(self):
        send = AsyncMock()

        def translate(text):
            if text == "fail":
                raise ValueError("test failure")
            return "你好"

        queue = TranslationQueue(translate, send)
        self.addAsyncCleanup(queue.close)
        with self.assertLogs("local_audio_runtime.caption_translation", level="ERROR"):
            await queue.submit(dict(type="partial", id=0, endMs=800, text="fail"))
            await queue.finish()
        self.assertIsNone(send.await_args.args[0]["text"])
        await queue.submit(dict(type="partial", id=0, endMs=1600, text="hi"))
        await queue.finish()
        self.assertEqual(send.await_count, 1)
        await queue.submit(dict(type="final", id=0, endMs=1650, text="hi"))
        await queue.finish()
        self.assertEqual(send.await_args.args[0]["text"], "你好")

    async def test_skip_matching_language_and_tag_other_translations(self):
        send = AsyncMock()
        queue = TranslationQueue(lambda text: "Hello", send, "en")
        self.addAsyncCleanup(queue.close)
        for i, lang in enumerate(["en", "ja"]):
            await queue.submit(dict(type="final", language=lang, id=i, endMs=2000, text="test"))
        await queue.finish()
        send.assert_awaited_once_with(dict(type="translation", id=1, target="en",
                                          endMs=2000, text="Hello", final=True))
