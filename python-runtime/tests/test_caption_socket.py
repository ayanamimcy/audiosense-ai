import contextlib
import threading
import time
import unittest
from unittest import mock

import numpy as np
from fastapi.testclient import TestClient

from local_audio_runtime import captions, server
from local_audio_runtime.captions import FRAME


class Decoder:
    language = "ja"

    def __init__(self, delay):
        self.delay = delay
        self.previews = 0
        self.gate = threading.Event()

    def __call__(self, audio, final):
        # Hold the first decode until every packet is queued, like a runtime that fell behind.
        self.gate.wait(5)
        self.previews += not final
        time.sleep(self.delay)
        return "ja", "final" if final else "draft"


@contextlib.asynccontextmanager
async def no_stage(name):
    yield


class CaptionSocketTests(unittest.TestCase):
    def setUp(self):
        self.decoder = Decoder(0.01)
        patches = [
            mock.patch.object(captions, "open_decoder", lambda config, language: self.decoder),
            mock.patch.object(captions, "StreamingVad", lambda: lambda frame: float(abs(frame[0]) > 0.1)),
            mock.patch.object(server.manager, "release_models", lambda: None),
            mock.patch.object(server.stages, "run", no_stage),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def test_backlog_is_decoded_once_and_finals_survive(self):
        packet = np.full(FRAME * 2, 6000, dtype="<i2").tobytes()  # 64 ms of speech
        with TestClient(server.app).websocket_connect("/ws/captions?language=ja") as socket:
            self.assertEqual(socket.receive_json()["type"], "ready")
            for _ in range(150):  # 9.6 s
                socket.send_bytes(packet)
            for _ in range(35):  # 2.2 s of silence ends the sentence
                socket.send_bytes(bytes(len(packet)))
            time.sleep(0.2)
            self.decoder.gate.set()
            events = []
            while (event := socket.receive_json())["type"] != "final":
                events.append(event)
            events.append(event)
            socket.send_text("stop")
            self.assertEqual(socket.receive_json()["type"], "done")
        # 9.6 s of live audio would take 12 previews. Late audio only needs the newest ones.
        self.assertLess(self.decoder.previews, 6)
        self.assertEqual([e["type"] for e in events if e["type"] == "final"], ["final"])
