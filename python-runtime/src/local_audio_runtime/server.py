from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
import struct
import tempfile
import threading

from fastapi import Request, FastAPI, File, Form, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from starlette.websockets import WebSocketState
import uvicorn

from .gpu_stages import RecordingStages
from .backends import release_accelerator_memory
from .catalog import get_backend_catalog
from .cancellation import CancellationRegistry, TranscriptionCancelledError
from .config import load_config
from .live_engine import LiveModeConfig, LiveModeEngine, LiveModeState
from .model_manager import ModelManager
from .recording_review import ReviewRequest, batches, load_reviewer, review_batch
from .schemas import EmbeddingRequest, HealthResponse, TranscriptionRequest, TranscriptionResponse

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [local-audio-runtime] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)

config = load_config()
manager = ModelManager(config)
stages = RecordingStages(config.device)
app = FastAPI(title="AudioSense Local Audio Runtime")
_active_live_session: LiveModeSession | None = None
_session_lock = asyncio.Lock()
_cancellations = CancellationRegistry()


def _run_transcription(
    *,
    file_path: str,
    language: str | None = None,
    diarization: bool = False,
    word_timestamps: bool = False,
    task: str = "transcribe",
    translation_target_language: str | None = None,
    expected_speakers: int | None = None,
    backend: str | None = None,
    model_name: str | None = None,
    diarization_strategy: str | None = None,
    hf_token: str | None = None,
    request_id: str | None = None,
    cancellation_event: threading.Event | None = None,
) -> TranscriptionResponse:
    if not Path(file_path).exists():
        raise HTTPException(status_code=404, detail="Audio file not found")

    event = cancellation_event or _cancellations.begin(request_id)
    owns_event = cancellation_event is None

    try:
        _cancellations.raise_if_cancelled(event)
        result = manager.transcribe_file(
            file_path=file_path,
            language=language,
            diarization=diarization,
            word_timestamps=word_timestamps,
            task=task,
            translation_target_language=translation_target_language,
            expected_speakers=expected_speakers,
            backend=backend,
            model_name=model_name,
            diarization_strategy=diarization_strategy,
            hf_token=hf_token,
            cancellation_check=lambda: _cancellations.raise_if_cancelled(event),
        )
        _cancellations.raise_if_cancelled(event)
        return TranscriptionResponse(**result)
    except TranscriptionCancelledError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Local transcription failed")
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        if owns_event:
            _cancellations.finish(request_id, event)


@app.on_event("startup")
def on_startup() -> None:
    logger.info("Local audio runtime starting on %s:%s", config.host, config.port)
    from .captions import preload_haas

    # Restoring Haas takes about 15 s; do it before the first Japanese caption session.
    if config.device != "cpu":
        threading.Thread(target=preload_haas, name="preload-haas", daemon=True).start()
    if config.preload:
        try:
            manager.preload()
        except Exception:
            logger.exception("Failed to preload local transcription model")


@app.get("/health", response_model=HealthResponse)
def health() -> HealthResponse:
    return HealthResponse(ok=True, runtime={**manager.health(), "recordingStages": stages.status()})


@app.get("/capabilities")
def capabilities() -> dict[str, object]:
    catalog = get_backend_catalog()
    return {
        "backends": catalog.get("backends", []),
        "defaults": {
            "backend": config.backend,
            "model_name": config.model_name,
            "diarization_strategy": config.diarization_strategy,
        },
    }


@app.post("/interview/embeddings")
def interview_embeddings(payload: EmbeddingRequest) -> dict[str, object]:
    # CPU only, so it neither waits for nor takes the GPU stage lock.
    from .text_embedding import MODEL, embed

    return {"model": MODEL, "vectors": embed(payload.texts, payload.kind)}


@app.post("/transcribe", response_model=TranscriptionResponse)
async def transcribe(payload: TranscriptionRequest) -> TranscriptionResponse:
    async with stages.lock:
        return await asyncio.to_thread(_run_transcription, **payload.model_dump())


@app.post("/transcriptions/{request_id}/cancel")
def cancel_transcription(request_id: str) -> dict[str, bool]:
    return {"cancelled": _cancellations.cancel(request_id)}


@app.post("/transcribe-file", response_model=TranscriptionResponse)
async def transcribe_file(
    file: UploadFile = File(...),
    language: str | None = Form(default=None),
    bilingual_recording: bool = Form(default=False),
    diarization: bool = Form(default=False),
    word_timestamps: bool = Form(default=False),
    task: str = Form(default="transcribe"),
    translation_target_language: str | None = Form(default=None),
    expected_speakers: int | None = Form(default=None),
    backend: str | None = Form(default=None),
    model_name: str | None = Form(default=None),
    diarization_strategy: str | None = Form(default=None),
    hf_token: str | None = Form(default=None),
    request_id: str | None = Form(default=None),
) -> TranscriptionResponse:
    suffix = Path(file.filename or "").suffix
    temp_path: str | None = None
    event = _cancellations.begin(request_id)

    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as temp_file:
            temp_path = temp_file.name
            while True:
                _cancellations.raise_if_cancelled(event)
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                temp_file.write(chunk)

        _cancellations.raise_if_cancelled(event)

        async with stages.run("transcription"):
            try:
                return await asyncio.to_thread(
                    _run_transcription,
                    file_path=temp_path,
                    language="ja-en" if bilingual_recording and not language else (language or None),
                    diarization=diarization,
                    word_timestamps=word_timestamps,
                    task=task,
                    translation_target_language=(translation_target_language or None),
                    expected_speakers=expected_speakers,
                    backend=(backend or None),
                    model_name=(model_name or None),
                    diarization_strategy=(diarization_strategy or None),
                    hf_token=(hf_token or None),
                    request_id=request_id,
                    cancellation_event=event,
                )
            finally:
                if bilingual_recording:
                    await asyncio.to_thread(manager.release_models)
    except TranscriptionCancelledError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    finally:
        _cancellations.finish(request_id, event)
        await file.close()
        if temp_path:
            Path(temp_path).unlink(missing_ok=True)


def _parse_audio_message(audio_data: bytes) -> tuple[bytes, int]:
    if len(audio_data) > 4:
        try:
            metadata_len = struct.unpack("<I", audio_data[:4])[0]
            if 0 < metadata_len <= len(audio_data) - 4:
                metadata_raw = audio_data[4 : 4 + metadata_len]
                metadata = json.loads(metadata_raw.decode("utf-8"))
                sample_rate = int(metadata.get("sample_rate", 16000))
                return audio_data[4 + metadata_len :], sample_rate
        except Exception:
            pass
    return audio_data, 16000


class LiveModeSession:
    def __init__(self, websocket: WebSocket) -> None:
        self.websocket = websocket
        self._loop = asyncio.get_running_loop()
        self._engine: LiveModeEngine | None = None
        self._message_queue: asyncio.Queue[dict[str, object]] = asyncio.Queue()
        self._running = False

    async def send_message(self, msg_type: str, data: dict | None = None) -> None:
        if self.websocket.client_state == WebSocketState.DISCONNECTED:
            return
        if self.websocket.application_state == WebSocketState.DISCONNECTED:
            return

        try:
            await self.websocket.send_json(
                {
                    "type": msg_type,
                    "data": data or {},
                    "timestamp": asyncio.get_event_loop().time(),
                }
            )
        except RuntimeError:
            logger.debug("Skipping websocket message after connection closed: %s", msg_type)

    def _queue_message(self, msg_type: str, data: dict | None = None) -> None:
        self._loop.call_soon_threadsafe(
            self._message_queue.put_nowait,
            {"type": msg_type, "data": data or {}},
        )

    def _on_sentence(self, text: str) -> None:
        self._queue_message("sentence", {"text": text})

    def _on_state_change(self, state: LiveModeState) -> None:
        self._queue_message("state", {"state": state.name})

    async def start_engine(self, config_data: dict | None = None) -> bool:
        if self._engine and self._engine.is_running:
            await self.send_message("error", {"message": "Engine already running"})
            return False

        live_config = LiveModeConfig()
        if config_data:
            if "backend" in config_data:
                live_config.backend = str(config_data["backend"] or "").strip().lower()
            if "model" in config_data:
                live_config.model = str(config_data["model"] or "").strip()
            if "language" in config_data:
                live_config.language = str(config_data["language"] or "").strip().lower()
            if "translation_enabled" in config_data:
                live_config.translation_enabled = bool(config_data["translation_enabled"])
            if "translation_target_language" in config_data:
                live_config.translation_target_language = str(
                    config_data["translation_target_language"] or "en"
                ).strip().lower()

        self._engine = LiveModeEngine(
            manager=manager,
            config=config,
            live_config=live_config,
            on_sentence=self._on_sentence,
            on_state_change=self._on_state_change,
        )
        if self._engine.start():
            self._running = True
            return True

        await self.send_message("error", {"message": "Failed to start live engine"})
        return False

    async def stop_engine(self) -> None:
        self._running = False
        if self._engine:
            self._engine.stop()
            self._engine = None
        await self.send_message("state", {"state": "STOPPED"})

    async def clear_history(self) -> None:
        if self._engine:
            self._engine.clear_history()
        await self.send_message("history_cleared", {})

    async def get_history(self) -> None:
        history = self._engine.sentence_history if self._engine else []
        await self.send_message("history", {"sentences": history})

    async def cleanup(self) -> None:
        await self.stop_engine()

    async def process_messages(self) -> None:
        while True:
            try:
                msg = await asyncio.wait_for(self._message_queue.get(), timeout=0.1)
                await self.send_message(str(msg["type"]), msg.get("data") if isinstance(msg.get("data"), dict) else {})
            except TimeoutError:
                if not self._running and self._message_queue.empty():
                    break
                continue


async def _handle_client_message(session: LiveModeSession, message: dict) -> None:
    msg_type = str(message.get("type", ""))
    data = message.get("data", {})
    if not isinstance(data, dict):
        data = {}

    if msg_type == "start":
        await session.start_engine(data.get("config") if isinstance(data.get("config"), dict) else {})
    elif msg_type == "stop":
        await session.stop_engine()
    elif msg_type == "get_history":
        await session.get_history()
    elif msg_type == "clear_history":
        await session.clear_history()
    elif msg_type == "ping":
        await session.send_message("pong", {})
    else:
        await session.send_message("error", {"message": f"Unknown message type: {msg_type}"})


@app.websocket("/ws/live")
async def live_mode_endpoint(websocket: WebSocket) -> None:
    global _active_live_session

    await websocket.accept()
    session: LiveModeSession | None = None

    try:
        async with _session_lock:
            if _active_live_session is not None:
                await websocket.send_json(
                    {
                        "type": "error",
                        "data": {"message": "Another Live Mode session is already active"},
                        "timestamp": asyncio.get_event_loop().time(),
                    }
                )
                await websocket.close()
                return

            session = LiveModeSession(websocket)
            _active_live_session = session

        await session.send_message("connected", {"mode": "live"})
        message_task = asyncio.create_task(session.process_messages())

        try:
            while True:
                message = await websocket.receive()

                if message.get("type") == "websocket.disconnect":
                    break

                if "bytes" in message and isinstance(message["bytes"], (bytes, bytearray)):
                    audio_payload, sample_rate = _parse_audio_message(bytes(message["bytes"]))
                    if session._engine and session._engine.is_running:
                        session._engine.feed_audio(audio_payload, sample_rate)
                    continue

                if "text" in message and message["text"]:
                    try:
                        decoded = json.loads(str(message["text"]))
                    except json.JSONDecodeError:
                        await session.send_message("error", {"message": "Invalid JSON message"})
                        continue
                    if isinstance(decoded, dict):
                        await _handle_client_message(session, decoded)
        finally:
            message_task.cancel()
            try:
                await message_task
            except asyncio.CancelledError:
                pass

    except WebSocketDisconnect:
        logger.info("Live Mode websocket disconnected")
    finally:
        if session is not None:
            await session.cleanup()
        async with _session_lock:
            if _active_live_session is session:
                _active_live_session = None


_review_lock = asyncio.Lock()


@app.post("/recordings/review")
async def review_recording(payload: ReviewRequest, request: Request):
    async with _review_lock:
        pending = iter(batches(payload.segments))
        reviewed = []
        candidates = set(payload.join_candidates)
        if not payload.proofread:
            # Translation only: HY-MT scored higher than the reviewer on Japanese
            # (evaluation/live_asr), so skip loading the reviewer entirely.
            reviewed = [{"id": i, "text": text, "translation": None, "join": False, "proofread_ok": True,
                         "ok": payload.target == "off" or bool(payload.languages)
                         and payload.languages[i] == payload.target}
                        for i, text in enumerate(payload.segments)]
        while len(reviewed) < len(payload.segments):
            async with stages.run("review"):
                if await request.is_disconnected():
                    raise HTTPException(status_code=409, detail="Review cancelled")
                await asyncio.to_thread(manager.release_models)
                model = await asyncio.to_thread(load_reviewer, config.device)
                try:
                    for start, end in pending:
                        if await request.is_disconnected():
                            raise HTTPException(status_code=409, detail="Review cancelled")
                        reviewed.extend(await asyncio.to_thread(
                            review_batch, model, payload.segments, start, end,
                            payload.target, payload.languages, payload.proofread, candidates,
                        ))
                        # Give a new live stream the GPU at the next batch boundary.
                        if _caption_lock.locked():
                            break
                finally:
                    del model
                    await asyncio.to_thread(release_accelerator_memory)
        missing = [row for row in reviewed if payload.target != "off" and not row["translation"]
                   and (not payload.languages or payload.languages[row["id"]] != payload.target)]
        if missing:
            from .caption_translation import CaptionTranslator
            from .recording_review import usable_translation
            # Load the specialist only after releasing the reviewer.
            while missing:
                async with stages.run("review"):
                    await asyncio.to_thread(manager.release_models)
                    translator = None
                    try:
                        translator = await asyncio.to_thread(CaptionTranslator, config.device)
                        while missing:
                            if await request.is_disconnected():
                                raise HTTPException(status_code=409, detail="Review cancelled")
                            row = missing.pop()
                            try:
                                value = await asyncio.to_thread(translator, row["text"], payload.target)
                                if usable_translation(row["text"], value, payload.target):
                                    row["translation"] = value
                                    row["ok"] = row.get("proofread_ok", False)
                            except ValueError:
                                pass
                            if _caption_lock.locked():
                                break
                    except (OSError, RuntimeError):
                        # Keep successful rows even when optional weights are unavailable.
                        break
                    finally:
                        del translator
                        await asyncio.to_thread(release_accelerator_memory)
        return {"segments": reviewed}


_caption_lock = asyncio.Lock()
# Lives as long as a caption session with mode=answer.
_recognizer: asyncio.Task | None = None


@app.post("/interview/recognize")
async def interview_recognize(request: Request) -> dict[str, str]:
    from .question_recognition import MAX_SECONDS, RATE

    limit = MAX_SECONDS * RATE * 2
    pcm = bytearray()
    async for chunk in request.stream():
        pcm.extend(chunk)
        if len(pcm) > limit:
            raise HTTPException(status_code=413, detail="Audio is too long")
    if not pcm or len(pcm) % 2:
        raise HTTPException(status_code=400, detail="Expected mono 16 kHz PCM16")
    task = _recognizer
    if task is None:
        raise HTTPException(status_code=409, detail="No interview session is active")
    try:
        # Shielded: one abandoned request must not cancel loading for the next one.
        recognizer = await asyncio.shield(task)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Question recognition is unavailable") from exc
    return {"text": await asyncio.to_thread(recognizer, bytes(pcm))}


def _log_recognizer_failure(task: asyncio.Task) -> None:
    if not task.cancelled() and task.exception():
        logger.error("Could not load question recognition", exc_info=task.exception())


# At most about 30 s of browser packets in one decode, so a long outage cannot build one huge batch.
CATCH_UP_MESSAGES = 480


def _is_audio(message) -> bool:
    return message["type"] == "websocket.receive" and message.get("bytes") is not None


async def _read_socket(websocket: WebSocket, inbox: asyncio.Queue) -> None:
    try:
        while True:
            message = await websocket.receive()
            inbox.put_nowait(message)
            if message["type"] == "websocket.disconnect":
                return
    except Exception:
        # The caption loop must not wait for its idle timeout on a socket that is already gone.
        inbox.put_nowait({"type": "websocket.disconnect"})


@app.websocket("/ws/captions")
async def captions_socket(websocket: WebSocket) -> None:
    from .captions import Captions, DualCaptions, StreamingVad, open_decoder
    from .caption_translation import LANGUAGES, open_translation
    from .question_recognition import QuestionRecognizer

    global _recognizer
    translations = reader = None
    await websocket.accept()
    language = websocket.query_params.get("language", "auto")
    target = websocket.query_params.get("target", "off")
    mode = websocket.query_params.get("mode")
    dual = websocket.query_params.get("tracks") == "2"
    frame_bytes = 4 if dual else 2
    if language not in (*LANGUAGES, "auto") or target not in (*LANGUAGES, "off"):
        await websocket.close(code=1008, reason="Unsupported language")
        return
    if _caption_lock.locked():
        await websocket.close(code=1013, reason="Captions in use")
        return
    async with _caption_lock, stages.run("live"):
        decoder = stream = None
        try:
            await asyncio.to_thread(manager.release_models)
            decoder = await asyncio.to_thread(open_decoder, config, language)
            if dual:
                stream = await asyncio.to_thread(DualCaptions, StreamingVad, decoder)
            else:
                stream = Captions(await asyncio.to_thread(StreamingVad), decoder, pauses=mode == "interview")
            if target not in ("off", language):
                translations = open_translation(config.device, websocket.send_json, target)
            if mode == "answer":
                _recognizer = asyncio.create_task(asyncio.to_thread(QuestionRecognizer, config))
                _recognizer.add_done_callback(_log_recognizer_failure)
            await websocket.send_json({"type": "ready", "target": target if translations else None})
            # Read in the background, so audio that arrives during a decode is waiting as one batch.
            inbox: asyncio.Queue = asyncio.Queue()
            reader = asyncio.create_task(_read_socket(websocket, inbox))
            while True:
                batch = [await asyncio.wait_for(inbox.get(), timeout=30)]
                while not inbox.empty() and len(batch) < CATCH_UP_MESSAGES and _is_audio(batch[-1]):
                    batch.append(inbox.get_nowait())
                if batch[-1]["type"] == "websocket.disconnect":
                    return
                stop = batch[-1].get("text") == "stop"
                chunks = [message.get("bytes", b"") for message in (batch[:-1] if stop else batch)]
                if any(not pcm or len(pcm) > 32000 or len(pcm) % frame_bytes for pcm in chunks):
                    await websocket.close(code=1003, reason="Expected 16 kHz PCM16")
                    return
                pcm = b"".join(chunks)
                for event in await asyncio.to_thread(stream.feed, pcm, stop, len(chunks) > 1):
                    await websocket.send_json(event)
                    if translations and event.get("track") != "self":
                        await translations.submit(event)
                if stop:
                    if translations:
                        await translations.finish()
                    await websocket.send_json({"type": "done"})
                    await websocket.close()
                    return
        except WebSocketDisconnect:
            return
        except TimeoutError:
            await websocket.close(code=1008, reason="Idle")
        except Exception:
            logger.exception("Caption session failed")
            if websocket.application_state == WebSocketState.CONNECTED:
                await websocket.close(code=1011)
        finally:
            if reader is not None:
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)
            if translations:
                await translations.close()
            if hasattr(decoder, "close"):
                await asyncio.to_thread(decoder.close)
            if _recognizer is not None:
                loading, _recognizer = _recognizer, None
                await asyncio.wait([loading])
                del loading
            del stream, decoder
            await asyncio.to_thread(release_accelerator_memory)


def main() -> None:
    uvicorn.run(
        app,
        host=config.host,
        port=config.port,
        log_level="info",
    )


if __name__ == "__main__":
    main()
