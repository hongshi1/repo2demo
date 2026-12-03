# Video Agent 验收记录

Repo2Demo 提供两条入口。录制教程根据本地应用的可重放场景生成视频。分析视频将 MP4 和可选 SRT 转成按时间组织的证据，并把查询结果链接回源视频。

| 能力 | 实现与验收 |
| --- | --- |
| Planner–Executor–Critic | 摘要和证据检索由查询路由，证据缺失时在匹配语音附近定向重跑 OCR。移除样例的预建 OCR 索引后，重读三帧并从 2.3 秒处重新找回超时值为 30 的画面。LangChain4j 使用两次调用生成和复核结论，程序校验引用 ID。 |
| 时序多模态 VideoContext | 并行执行 ASR 与关键帧 OCR，并把可选 SRT 保留为独立来源。真实录制教程通过语音、字幕、画面和时间戳检查。索引画面通过 JPEG 接口返回。 |
| 长视频检索和恢复 | 使用按分钟组织的章节、全片概览、BM25/语义向量 RRF、预算化证据选择和独立提取检查点。把同一实录片段拼接成约 7 分钟的测试视频。在音频检查点落盘后停止 Worker，恢复后的日志记录了复用音频检查点，解析输出包含 99 段 ASR、3 段字幕和 129 段 OCR。 |
| 任务调度和幂等 | 本地双进程模式运行真实 RocketMQ、Redis、MySQL 和 MinIO。使用 Redisson 处理锁、SHA-256 内容键和 MySQL 任务状态。一次完成请求重放和一次相同文件重复提交产生同一任务 ID，数据库记录一次执行。长视频中断后恢复的任务记录两次尝试。MinIO 可查到视频、字幕、VideoContext、索引和检查点对象。 |
| 分片上传 | 浏览器按 4 MiB 分片上传，Redis 登记回执，服务端逐片校验并流式合并。验收以合法 MP4 填充箱将样例扩展到 1,073,741,952 字节，共 257 个分片。第 18 个分片发送 64 KiB 后关闭连接，已完成分片仍可查询。续传完成后整文件 SHA-256 和尾端范围读取一致。 |
| 限流和退避 | Redis 使用服务器时间原子计算令牌。连续创建上传时第 9 次触发 429。本地 OpenAI 兼容夹具依次返回 429、503、200，LangChain4j 调用方在约 0.34 秒与 0.64 秒后重试。另一次复核调用完成后，程序拦截了不存在的证据引用。 |

长视频测试使用重复的真实录制片段。1 GiB 测试核查传输和恢复，该文件的画面时长保持原样。模型接口记录来自本地故障注入夹具。

定向补帧可用真实超时教程单独复测。在安装媒体依赖的 Python 环境运行 `python scripts/check-targeted-ocr.py tutorial.mp4 video-context.json`。脚本在临时目录中只保留语音与字幕，询问超时值并核对返回的画面文字、JPEG 和采样位置；终端会显示实际选中的讲解、读取帧数和找回证据的时间。

## 如何复测

| 路径 | 代码入口 | 可重复执行的检查 |
| --- | --- | --- |
| 从本地应用录制教程 | `worker/plan.mjs`、`worker/run.mjs` | `npm run demo` 生成真实操作录屏，`runs/cli/verification.json` 记录每步的预期校验结果与截图。 |
| Agent 核验与多模态索引 | `media/analyze.py`、`media/media.py`、`VideoClaims.java` | 用超时配置教程运行 `scripts/check-video-analysis.py`，检查 ASR、字幕、OCR、可回看的截图和可追溯引用。配置本地模型夹具后可加 `--check-model-fixture`。 |
| 混合检索、预算与检查点 | `media/retrieval.py`、`media/analyze.py` | `media/tests/test_evidence.py` 检查 RRF、重复证据的预算、相隔一分钟的画面以及视觉提取失败后的音频检查点复用。通过环境变量指定本地 Sentence Transformers 权重可复测真实向量检索。 |
| 分布式调度、内容去重 | `VideoBroker.java`、`VideoJobLedger.java`、`VideoAdmission.java` | 按 README 启动 RocketMQ、MySQL、Redis 和两个 Java 进程。对该实例运行视频验收脚本可检查重复上传是否返回同一 ID，结合 MySQL 任务尝试次数核对执行次数。 |
| 续传与完整性 | `VideoUploads.java` | 常规视频脚本测试坏分片、重复分片、续传和范围读取。`scripts/check-large-upload.py` 使用单独的大文件传输用例。 |
| 限流与模型重试 | `VideoAdmission.java`、`VideoClaims.java` | 启用 Redis 后连续创建上传以观察 429。本地模型夹具依次注入 429、503，并在草稿和复核中引用一个不存在的 ID，用 `--check-model-fixture` 核对最终只保留一条有依据的结论。 |
| 从证据到成片 | `src/cut-editor.js`、`VideoCuts.java`、`media/render_cut.py` | 视频验收脚本加 `--check-cut`，会并发保存同一份草稿、导出两个版本、检查旧链接并解码全部输出帧。浏览器脚本和媒体回归另测编辑冲突、音画顺序与静音素材。 |

完整的本地单机复测用浏览器重新录制了 Config Studio 的三个操作。16.92 秒的录屏提取出 4 段语音、3 段字幕和 5 段画面文字。实际查询使用 BM25 与 all-MiniLM-L6-v2 向量，模型协议使用本地故障夹具。两次并发保存只有一次成功，两个顺序不同的短片均完成下载与解码。上表的双进程、长视频和 GiB 级结果来自前述分布式验收。
