import asyncio
import unittest

from fastapi.testclient import TestClient

from local_audio_runtime import server


class RecognizeTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(server.app)
        self.addCleanup(setattr, server, "_recognizer", None)

    def post(self, data):
        return self.client.post("/interview/recognize", content=data)

    def test_needs_an_active_session(self):
        self.assertEqual(self.post(bytes(2)).status_code, 409)

    def test_rejects_bad_audio(self):
        self.assertEqual(self.post(b"").status_code, 400)
        self.assertEqual(self.post(b"abc").status_code, 400)
        self.assertEqual(self.post(bytes(30 * 32000 + 2)).status_code, 413)

    def test_recognizes_and_reports_a_failed_load(self):
        async def loaded():
            return lambda pcm: f"{len(pcm)} bytes"

        async def broken():
            raise RuntimeError("no weights")

        async def call(task):
            server._recognizer = asyncio.ensure_future(task)

            class Request:
                async def stream(self):
                    yield bytes(4)

            return await server.interview_recognize(Request())

        self.assertEqual(asyncio.run(call(loaded())), {"text": "4 bytes"})
        with self.assertRaises(server.HTTPException) as caught:
            asyncio.run(call(broken()))
        self.assertEqual(caught.exception.status_code, 503)


if __name__ == "__main__":
    unittest.main()
