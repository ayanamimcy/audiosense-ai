"""Minimal OpenAI-compatible chat server for measurements. One request at a time, loopback only."""
import argparse
from http.server import BaseHTTPRequestHandler, HTTPServer
import json

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

parser = argparse.ArgumentParser()
parser.add_argument("--model", default="Qwen/Qwen3-4B-Instruct-2507")
parser.add_argument("--port", type=int, default=18080)
args = parser.parse_args()
tokenizer = AutoTokenizer.from_pretrained(args.model)
model = AutoModelForCausalLM.from_pretrained(args.model, dtype=torch.bfloat16).to("cuda").eval()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        inputs = tokenizer.apply_chat_template(
            body["messages"], add_generation_prompt=True, return_tensors="pt", return_dict=True).to("cuda")
        with torch.inference_mode():
            output = model.generate(**inputs, do_sample=False, max_new_tokens=16)
        text = tokenizer.decode(output[0, inputs.input_ids.shape[1]:], skip_special_tokens=True)
        reply = json.dumps({"choices": [{"message": {"content": text}}]}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)


server = HTTPServer(("127.0.0.1", args.port), Handler)
print("ready", flush=True)
server.serve_forever()
