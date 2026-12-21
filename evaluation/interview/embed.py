"""Embedding worker for `npm run eval:interview`. One JSON request per stdin line, CPU only."""
import argparse
import json
import sys

import torch
from transformers import AutoModel, AutoTokenizer

# Retrieval models expect these instructions. Scores are worse without them.
PREFIXES = {
    "ruri": {"query": "検索クエリ: ", "document": "検索文書: "},
    "e5": {"query": "query: ", "document": "passage: "},
}

parser = argparse.ArgumentParser()
parser.add_argument("--model", required=True)
parser.add_argument("--threads", type=int, default=4)
args = parser.parse_args()
prefixes = next((value for key, value in PREFIXES.items() if key in args.model), {"query": "", "document": ""})
torch.set_num_threads(args.threads)
tokenizer = AutoTokenizer.from_pretrained(args.model)
model = AutoModel.from_pretrained(args.model, dtype=torch.float32).eval()


def embed(texts, kind):
    batch = tokenizer([prefixes[kind] + text for text in texts], padding=True, truncation=True,
                      max_length=512, return_tensors="pt")
    batch.pop("token_type_ids", None)
    with torch.inference_mode():
        hidden = model(**batch).last_hidden_state
    mask = batch["attention_mask"][..., None]
    return torch.nn.functional.normalize((hidden * mask).sum(1) / mask.sum(1), dim=-1).tolist()


for _ in range(5):
    embed(["ウォームアップ"], "query")
print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    print(json.dumps({"vectors": embed(request["texts"], request["kind"])}), flush=True)
