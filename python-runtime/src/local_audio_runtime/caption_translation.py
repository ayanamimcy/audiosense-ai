"""Local multilingual subtitles. One bounded worker per live caption session."""
import asyncio
import logging
from concurrent.futures import ThreadPoolExecutor

logger = logging.getLogger(__name__)

MODEL = "tencent/HY-MT1.5-1.8B"
REVISION = "dbad03788f49709801014c95d481a514c272ca52"
_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="subtitle-mt")


class LocalGenerator:
    def __init__(self, device, model, revision):
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer

        if device == "auto":
            device = "cuda" if torch.cuda.is_available() else "cpu"
        dtype = torch.float32
        if device.startswith("cuda"):
            dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
        self.tokenizer = AutoTokenizer.from_pretrained(model, revision=revision)
        self.model = AutoModelForCausalLM.from_pretrained(
            model, revision=revision, dtype=dtype, use_safetensors=True,
        ).to(device).eval()

    def generate(self, prompt, limit):
        import torch

        tokens = self.tokenizer.apply_chat_template(
            [{"role": "user", "content": prompt}], tokenize=True,
            add_generation_prompt=True, return_tensors="pt", return_dict=True,
        ).to(self.model.device)
        with torch.inference_mode():
            result = self.model.generate(
                input_ids=tokens.input_ids, attention_mask=tokens.attention_mask,
                do_sample=False, max_new_tokens=limit,
            )
        translated = self.tokenizer.decode(
            result[0, tokens.input_ids.shape[1]:], skip_special_tokens=True,
        ).strip()
        if not translated:
            raise ValueError("Empty translation")
        return translated


LANGUAGES = {"zh": "简体中文", "ja": "日语", "en": "英语", "ko": "韩语",
             "fr": "法语", "de": "德语", "es": "西班牙语"}


class CaptionTranslator(LocalGenerator):
    def __init__(self, device):
        super().__init__(device, MODEL, REVISION)

    def __call__(self, text, target="zh"):
        prompt = f"将以下文本翻译为{LANGUAGES[target]}，注意只需要输出翻译后的结果，不要额外解释：\n\n" + text
        return self.generate(prompt, 256)


class TranslationQueue:
    def __init__(self, translate, send, target="zh"):
        self.target = target
        self.translate = translate
        self.send = send
        self.queue = asyncio.Queue(maxsize=6)
        self.last_preview = -1600
        self.final_id = -1
        self.worker = asyncio.create_task(self._run())

    async def submit(self, event):
        if event["type"] == "final":
            self.final_id = event["id"]
            self.last_preview = -1600
        elif event["endMs"] - self.last_preview < 1600 or not self.queue.empty():
            return
        if not event["text"] or event.get("language") == self.target:
            return
        if self.queue.full():
            await self.send(self._message(event, None))
            return
        if event["type"] == "partial":
            self.last_preview = event["endMs"]
        self.queue.put_nowait(event)

    def _message(self, event, text):
        return {"type": "translation", "id": event["id"], "endMs": event["endMs"],
                "final": event["type"] == "final", "target": self.target, "text": text}

    def _obsolete(self, event):
        return event["type"] == "partial" and event["id"] <= self.final_id

    async def _run(self):
        while True:
            event = await self.queue.get()
            try:
                if self._obsolete(event):
                    continue
                try:
                    text = await asyncio.get_running_loop().run_in_executor(
                        _executor, self.translate, event["text"]
                    )
                except Exception:
                    logger.exception("Caption translation failed")
                    text = None
                if not self._obsolete(event):
                    await self.send(self._message(event, text))
            finally:
                self.queue.task_done()

    async def finish(self):
        try:
            await asyncio.wait_for(self.queue.join(), 3)
        except TimeoutError:
            logger.warning("Caption translation drain timed out")

    async def close(self):
        self.worker.cancel()
        await asyncio.gather(self.worker, return_exceptions=True)

        # Cancelling an asyncio future cannot stop an in-flight GPU generation.
        self.translate = None
        await asyncio.get_running_loop().run_in_executor(_executor, lambda: None)


def open_translation(device, send, target):
    pending = _executor.submit(CaptionTranslator, device)
    return TranslationQueue(lambda text: pending.result()(text, target), send, target)
