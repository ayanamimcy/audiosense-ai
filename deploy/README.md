# AudioSense 双机 Docker 部署

[App 模板](app.compose.yml) 用于 Portainer 管理的 App 和 Worker。[GPU 模板](runtime.compose.yml) 只包含推理服务，适合合并到已有的 GPU 栈。两个模板默认使用本地候选镜像和 `pull_policy: never`。使用 GHCR 时，先在对应主机拉取同一版本的镜像，并设置 `APP_IMAGE` 和 `LOCAL_AUDIO_RUNTIME_IMAGE`。

## 部署变量

- App 主机需要提供 `DATABASE_URL`、`PG_NETWORK`、`CORS_ORIGIN`、`LOCAL_AUDIO_ENGINE_URL`、`APP_DATA_PATH` 和 `APP_UPLOAD_PATH`。沿用原有密钥和挂载。检查上传目录的网络文件系统是否已挂载，备份 PostgreSQL、上传目录和运行数据目录。
- GPU 主机设置 `MODEL_CACHE_PATH`、`GPU_UPLOAD_PATH` 和 `TORCH_CACHE_PATH`，按实际硬件调整 CPU 绑定。原有栈内只替换对应服务，不覆盖其他服务。将模型缓存同时挂载到 `/models` 和 `/cache/huggingface`。
- 真实参数保存在管理端或被忽略的 `deploy/local/` 目录。两台机器之间通过 HTTP 上传音频，无需共享上传目录。限制推理端口 8765 的访问范围，避免公网直连。
- HTTPS 代理应透传原始 Host、Origin 和 WebSocket Upgrade，转发 `/api/captions`（含查询参数）到 App 的 5090 端口。核对长连接超时和上传大小限制。

## 已验证的模型和构建

| 模型 | 快照 |
|---|---|
| mobiuslabsgmbh/faster-whisper-large-v3-turbo | 0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf |
| Systran/faster-whisper-large-v3（录音后全文识别） | edaa852ec7e145841d8ffdb056a99866b5f0a478 |
| dena-ai/Haas-ja-v1.0-dialogue（日语实时字幕） | 8722f3f855b2d6a1327d46c2d8d3dfaa842b5890 |
| tencent/HY-MT1.5-1.8B | dbad03788f49709801014c95d481a514c272ca52 |
| Qwen/Qwen3-4B-Instruct-2507 | cdbee75f17c01a7cc42f958dc650907174af0554 |

需要重建时，从仓库根目录在对应主机分别运行以下命令。给重新构建的镜像分配新标签。CUDA 增量构建固定已验证的原镜像摘要，复用其 Torch 2.8、Faster Whisper 1.2.1 和 Transformers 4.57.6。依赖变更时使用完整 CUDA 构建。日语实时字幕需要 haas-asr（NeMo 2.7.3），只有完整构建包含它；增量镜像的日语字幕会退回 turbo。首次加载 Haas 时 Triton 需要编译内核，约 10 秒。

```sh
docker build --target app-runtime -t audiosense-app:next .
docker build -f deploy/Dockerfile.runtime-update -t audiosense-runtime:next python-runtime
# Full CUDA rebuild when dependencies change
docker build -f python-runtime/Dockerfile.cuda -t audiosense-runtime:full-next python-runtime
```

## 后续切换及回滚

1. 保存现有栈配置、镜像摘要与数据备份。确认无在线录音和处理中任务，检查自动更新策略。先完成隔离验证。
2. 只更新 GPU 栈的推理服务，等待健康检查。空闲时执行下方自检。探针只做字幕握手和两句构造文本校对，仍需真实音频冒烟测试。
3. 在 Portainer 中同步更新 app 和 worker。检查数据库迁移状态、`/api/health` 和 Worker 日志。通过实际 HTTPS 域名录音，确认 WebSocket、双语字幕、上传、终稿与播放。
4. 需要回滚时先还原 App 和 Worker，再还原 GPU 服务。使用维护前记录的原镜像摘要或备份标签，不依赖变化中的 latest。不要删除卷、数据库或密钥。

```sh
docker exec -i local-audio-runtime python - < deploy/check-runtime.py
```

## 隔离验证记录

[测试栈](check.compose.yml) 使用独立项目名、临时 PostgreSQL 17 + pgvector、随机测试密码、独立数据卷和上传卷。GPU 测试容器只绑定 127.0.0.1:18767，开启 HF_HUB_OFFLINE 并只读挂载模型。通过 SSH 隧道将 App 端的 `./relay/runtime.sock` 接入 GPU 测试容器。测试栈需先设置临时 CHECK_PASSWORD、启动 db、在 checkdb 启用 vector 和执行迁移，再启动 relay、app、worker。测试入口只绑定 127.0.0.1:15090，注册仅在隔离栈开放。

Chrome 模拟麦克风播放公开的日英混合样本。冷启动第一次在 19 秒内未等到两条译文。随后两次录音均完成，数据库每条录音含两段原文与两条中文译文，任务与校对状态均为 completed。两次录后识别分别为 1.71 和 1.54 秒，校对为 27.36 和 2.98 秒。最高采样整卡占用 9,099 MiB。自检脚本在热进程中耗时 4.2 秒。建议预热后再开始第一场会议。

测试没有使用生产数据库、NFS 数据或 HF 凭证。未验证生产 HTTPS 代理、多人说话人识别及 iPhone 真机。临时测试项目、数据库、卷、隧道及 GPU 测试容器已清理。
