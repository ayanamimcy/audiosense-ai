"""Serialize recording stages and sample total NVIDIA device memory, including CTranslate2."""
import asyncio
from contextlib import asynccontextmanager, suppress
import logging
import shutil

logger = logging.getLogger(__name__)


class RecordingStages:
    def __init__(self, device):
        self.lock = asyncio.Lock()
        self.smi = shutil.which("nvidia-smi") if device.startswith(("cuda", "auto")) else None
        self.active = None
        self.latest = {}

    def status(self):
        return {"active": self.active, "latest": self.latest.copy()}

    async def _sample(self, stats):
        if not self.smi:
            return
        process = None
        try:
            process = await asyncio.create_subprocess_exec(
                self.smi, "--query-gpu=index,memory.used", "--format=csv,noheader,nounits",
                "--loop-ms=200", stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            async for line in process.stdout:
                fields = line.decode().strip().split(", ")
                if len(fields) != 2 or not all(x.isdigit() for x in fields):
                    continue
                gpu, used = fields[0], int(fields[1])
                peaks = stats["peakMiB"]
                peaks[gpu] = max(used, peaks.get(gpu, 0))
                stats["samples"] += 1
        except OSError:
            logger.debug("GPU sampling unavailable", exc_info=True)
        finally:
            if process is not None and process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.wait()

    @asynccontextmanager
    async def run(self, name):
        async with self.lock:
            start = asyncio.get_running_loop().time()
            stats = {"stage": name, "peakMiB": {}, "samples": 0}
            self.active = stats
            monitor = asyncio.create_task(self._sample(stats))
            try:
                yield
            finally:
                monitor.cancel()
                await asyncio.gather(monitor, return_exceptions=True)
                stats["elapsedMs"] = round((asyncio.get_running_loop().time() - start) * 1000)
                self.latest[name] = stats
                self.active = None
                logger.info("Recording stage %s", stats)
