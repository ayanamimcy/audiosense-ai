import asyncio
import unittest

from local_audio_runtime.gpu_stages import RecordingStages


class StageTests(unittest.IsolatedAsyncioTestCase):
    async def test_no_overlap_and_recovery_after_error_without_nvidia(self):
        stages = RecordingStages("cpu")
        entered = asyncio.Event()

        async def review():
            async with stages.run("review"):
                entered.set()
                self.assertEqual(stages.status()["active"]["stage"], "review")

        with self.assertRaises(ValueError):
            async with stages.run("live"):
                next_stage = asyncio.create_task(review())
                await asyncio.sleep(0)
                self.assertFalse(entered.is_set())
                raise ValueError("broken stream")
        await asyncio.wait_for(next_stage, 1)
        self.assertIsNone(stages.status()["active"])
        self.assertEqual(set(stages.status()["latest"]), {"live", "review"})
        self.assertEqual(stages.status()["latest"]["live"]["peakMiB"], {})
