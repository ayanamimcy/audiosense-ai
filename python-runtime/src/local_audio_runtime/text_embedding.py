"""Japanese text embeddings for interview cards. CPU only, loaded on first use."""
import threading

MODEL = "cl-nagoya/ruri-v3-30m"
REVISION = "24899e5de370b56d179604a007c0d727bf144504"
# The model was trained with these instructions.
PREFIXES = {"query": "検索クエリ: ", "document": "検索文書: "}
_lock = threading.Lock()
_loaded = None


def embed(texts, kind):
    global _loaded
    import torch

    with _lock:
        if _loaded is None:
            from transformers import AutoModel, PreTrainedTokenizerFast

            _loaded = (
                # Reads tokenizer.json. AutoTokenizer converts the sentencepiece model instead,
                # which fails with the protobuf version NeMo pins.
                PreTrainedTokenizerFast.from_pretrained(MODEL, revision=REVISION),
                AutoModel.from_pretrained(MODEL, revision=REVISION, dtype=torch.float32).eval(),
            )
        tokenizer, model = _loaded
        batch = tokenizer([PREFIXES[kind] + text for text in texts], padding=True, truncation=True,
                          max_length=512, return_tensors="pt")
        with torch.inference_mode():
            hidden = model(input_ids=batch["input_ids"], attention_mask=batch["attention_mask"]).last_hidden_state
        mask = batch["attention_mask"][..., None]
        return torch.nn.functional.normalize((hidden * mask).sum(1) / mask.sum(1), dim=-1).tolist()
