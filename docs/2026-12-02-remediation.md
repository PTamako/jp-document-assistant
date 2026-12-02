# 2026-12-02 文书管理全面整改

## 范围与发布原则

沿用 `jp-document-assistant` 的现有 Vue PWA、单个正式 Cloudflare Worker、专用 D1 和私有 R2。本轮没有数据库迁移，不改变外部 AI/OCR 配额、模型、Cron 频率、Preview 开关或原有跨应用确认要求。

代码与回归通过 PR #145 提交。GitHub PR CI 只测试和构建，不部署；现有 Cloudflare Builds 触发器仅自动监听 `__four_app_coordinated_release_only__`，本轮通过同一触发器手动指定最终 `main` 提交，执行既有构建命令和 `npx wrangler deploy`。生产部署必须另行核实实际 Worker 版本。发布后的 GitHub Production Smoke 会输出 `worker_version`，不能用发布前的成功记录证明新版本已上线。

## 修复清单

| 范围 | 确认的问题 | 已实施处理 |
| --- | --- | --- |
| 原文与分析结果 | 编辑原文先删字段再做业务校验；并发保存或重新解读可能覆盖新原文、留下不一致的派生结果 | 在一个 D1 batch 中以所有者、活跃状态及版本抢占更新，再用唯一审计记录限制后续删除和插入；失败全部回滚。保存接口支持客户端版本，前端传递当前版本；审批历史、已有发送尝试和人工审核保护在事务内复查 |
| JSON / multipart | 仅依赖 Content-Length 或解析后检查，不能阻止无长度、伪造长度和额外字段的大请求 | 按真实流字节数限流并取消超限读取；multipart 在解析前限制整个请求。保留 100,000 字符日文文本与 8 MiB 原件的原有正常使用范围 |
| 文件签名与容量 | 截断 PNG 可被前缀比较误接受；附件已满仍可能先写 R2 | 使用完整签名验证；写入前做附件容量检查，最终引用通过事务内条件更新控制 |
| R2 一致性 | D1 的 ready 状态不代表原件实际存在；修复与永久删除并发可能报告错误成功 | 对明确上传且 SHA 已验证的文件，修复前后复核精确对象键、所有者、状态和现存引用；并发删除后仅在精确键完全没有 D1 记录时补偿清理 |
| 附件恢复与删除 | 恢复过程中移入回收站、改文书或填满附件会产生过期引用；删除重试缺少稳定结果 | 恢复通过文书版本、活跃所有者和容量的原子条件写入；永久删除使用已有 tombstone 返回幂等结果 |
| 备份范围与还原 | 导出包含已删除文书却无法下载其原件；长日文元数据无法往返；损坏 ZIP 可只凭本地记录被接受 | 导出及 UI 明确仅含未删除文书；五份元数据允许有界 8 MiB 请求并验证结构、保留 subtype。ZIP 验证完整中央目录及 EOCD、条目一致性、CRC 和重复路径 |
| 浏览器备份内存 | 下载全部原件之后才检查 ZIP 限额，解密前没有文件上限 | 下载前预估总量，逐响应限制真实字节；32 MiB 内容、60 个条目上限保持不变；解密前拒绝过大文件 |
| Google OAuth | 断开连接或发起新授权后，迟到回调可重新保存旧授权；旧刷新失败可污染新授权 | 浏览器与旧 Gmail 流程共用授权代次与原子保存；断开同时取消 pending。刷新错误只更新原 cipher/iv；相同 Google 账号的其他服务及本地用户授权受到隔离保护 |
| SSO 与跨应用桥 | 公共 proof/HMAC 原始请求无界读取；句子隐私正则误转义；发送时源文书可能已变化 | 保持原始签名字节并有界读取；修正数字及换行检测；派发 claim 中检查文书版本、候选更新时间与内容；返回 SOURCE_CHANGED 时不发送；签名请求禁止跟随重定向 |
| AI / OCR / 翻译 | 预留额度、读取 R2 或处理前一批翻译期间，原文、同意状态、账号或附件可能变化 | 外发前重新检查活跃所有者、原文、provider、逐份 consent 和原件引用；翻译每批复查。供应商响应有界，禁止跟随重定向；保留已尝试和未知结果的不自动重发语义 |
| 前端账号与文书切换 | 压缩、上传、原件读取及恢复的迟到结果可能落入新账号或另一文书界面 | 异步操作固定账号 epoch、文书与详情序号，并在各异步边界复查；切换文书释放旧原件 URL；恢复使用固定账号 API |
| PDF 预览 | 最小 0.25 缩放可突破巨大页面的 canvas 内存预算 | 取消该下限；渲染限制为最多 300 万像素、宽 1800、高 4096；非法或非有限 viewport 在 canvas 分配前拒绝 |
| 依赖 | 开发依赖链 Miniflare 使用的 ws 版本有已公开内存耗尽漏洞 | 仅将 Miniflare 的 ws override 固定为 8.23.0，锁文件同步；保持 Wrangler 4.160.1 及其他依赖不变 |

## 本地验证证据

- Node 24.22.3：`npm run check:syntax` 通过；`npm test` 的 **573 个 Node 测试全部通过，0 跳过、0 失败**。
- Python 3.12.16：**15 个迁移、SQLite 和 OpenAPI 测试全部通过**。PR CI 另使用 Node 22 / Python 3.13 验证。
- `npm run build` 成功。现有 OCR/PDF 大 chunk 及 OpenCV 浏览器外置模块提示仍存在；不能据此代替 Safari 真机内存验收。
- Wrangler 4.160.1 的正式配置 `deploy --dry-run --minify` 成功；压缩后 Worker gzip 106.60 KiB。最终原生资产清单 223 个文件、27,923,650 字节，均通过单文件上限检查。
- `npm audit --json`：本轮锁文件中已知漏洞 **0**。该结果只代表查询时的依赖公告数据库，不代表不存在未知漏洞。
- 新增回归执行真实 Vue handler、完整迁移后的内存 SQLite、模拟 R2 和供应商；覆盖延迟完成、并发更新、故障注入和完整备份往返。没有通过生产文书、真实外部 AI 调用或真实账务写入来跑这些测试。

重点新增测试文件：`ai-dispatch-privacy`、`bridge-sentence-privacy`、`bridge-source-race`、`document-bridge-transport`、`document-file-epoch`、`google-oauth-races`、`original-preview-budget`、`storage-backup-hardening`。现有 `worker`、`http-body-limit`、详情稳定性等测试同步补强。

## 生产基线与回滚

发布前只读核对：正式 Worker `jp-document-assistant`；D1 `22a671c0-3f6c-4707-adf1-b24ac95330c6`；私有 R2 `jp-document-assistant-private`。D1 共有 28 条迁移记录，最新 `0028_document_translation_jobs.sql`，外键检查无错误。

本轮发布前的生产版本为 `a4f23a74-a5c5-48ba-b389-084729a8d313`，部署 ID `0824f782-bb61-4935-a2d7-48676992d99d`，100% 流量。生产发布时间为 2026-11-27 15:42:34 JST。正式写入前必须再次确认没有其他发布覆盖此基线。

若新版本产生回归，可通过现有 Worker 的 deployments API 将该旧版本恢复为 100%。本轮无 schema 迁移；回滚只切换 Worker 代码与相应静态资产，不删除或重置文书数据。实际是否回滚以新版本线上结果为准。

必须保留的配置：原生 Workers Static Assets 的 SPA fallback 与 `run_worker_first` 路径、所有既有 D1/R2/AI/服务绑定和 Secret、兼容日期 `2026-11-11`、`global_fetch_strictly_public`、Preview 关闭、每五分钟 Cron、1% Observability、查询参数脱敏、关闭 invocation logs。

应用内配额保持原值：Workers AI 分析每日 5；OCR 个人/全站每日 5；OCR.space 全站每日 20；Gemini 应用内每日 500、每分钟 15；翻译按 JST 全站每日预留最多 80 段。这些应用内计数不是供应商账户的全局免费余额。

## 验收边界

自动回归和生产公开接口 smoke 不等同于两个真实用户、两台 iPhone 的完整验收。真实 Google 授权回跳、永久脱敏扫描件的 OCR 准确率、真机 ZIP 往返、真实跨应用业务写入和供应商账单余量仍需要对应设备、账号、样本或账单权限。没有以模拟测试冒充这些实际结果。

## 参考

- [整改 PR #145](https://github.com/PTamako/jp-document-assistant/pull/145)
- [ws 维护者安全公告 GHSA-37g9-w4hg-h9qr](https://github.com/websockets/ws/security/advisories/GHSA-37g9-w4hg-h9qr)
- [Cloudflare 原生静态资源直接上传](https://developers.cloudflare.com/workers/static-assets/direct-upload/)
- [Cloudflare Worker multipart metadata](https://developers.cloudflare.com/workers/configuration/multipart-upload-metadata/)
