# 日本生活文書アシスタント | JP Document Assistant

<p align="center">
  <strong>日本の書類を、読み取り・理解・整理する。</strong><br>
  <em>Capture, understand, and organize documents for everyday life in Japan.</em>
</p>

<p align="center">
  <a href="#日本語">日本語</a> · <a href="#english">English</a> · <a href="#简体中文">简体中文</a>
</p>

---

## 日本語

日本で暮らす人向けの、スマートフォン中心のプライベート文書管理 PWA です。書類画像や PDF の OCR、内容の確認、翻訳、項目抽出、タスク整理をサポートします。

### 主な機能
- 写真・PDF の取り込みと文書管理
- OCR による文字抽出（利用可能なローカル・外部エンジンを選択）
- 原文、翻訳、AI による説明、抽出項目の確認
- 支払日・期限などの情報からタスクを整理
- 添付ファイルのプライベート保存
- バックアップ ZIP の作成と復元
- Gmail / Google Drive 連携（ユーザーが認可・設定した場合）
- HomeFlow・家計簿・知学との連携機能（対応環境で個別設定した場合）

### 技術スタック
- **フロントエンド：** Vue 3、JavaScript、Vite。PDF.js などの文書表示・解析ライブラリを使用します。
- **静的ファイル配信：Cloudflare Workers Static Assets。** `dist/` 内のフロントエンド成果物を配信します。
- **バックエンド：Cloudflare Workers。** `worker/index.js` が API、認証、文書処理、サーバー側連携を実行します。API パスは Worker にルーティングし、通常の静的ファイルは Assets binding から配信します。
- **データ：** Cloudflare D1（メタデータ・アプリケーション状態）とプライベート R2（文書ファイル）。
- **AI：** Cloudflare Workers AI binding と Google Gemini API。具体的なモデル名と用途は下記を参照してください。
- **ブラウザー内処理：** 隔離された Web Worker 上の PaddleOCR、ONNX Runtime Web によるローカル翻訳。ブラウザー内 Web Worker は Cloudflare Workers とは別の実行環境です。
- **アプリ間通信：** HomeFlow、家計簿、知学への Cloudflare Service Bindings。

### AI モデル・OCR・翻訳エンジン
- **Google Gemini API：** `gemini-3.5-flash-lite`。文書内容の中国語要約・説明・構造化候補の生成に使用します。
- **Cloudflare Workers AI：** `@cf/qwen/qwen3.8-27b`（文書分析）、`@cf/moondream/moondream3.1-9B-A2B`（画像 OCR）。
- **端末内 OCR：** PaddleOCR PP-OCRv6 Small（隔離 Worker）。端末内で画像を処理します。
- **端末内翻訳：** OPUS-MT Japanese→Chinese（約 77.5M parameters）、ONNX Runtime Web で実行。公開モデル重みを取得しますが、文書本文は翻訳のためにサーバーへ送信しません。
- **外部 OCR：** OCR.space Engine 3。ユーザーが送信先と対象ファイルを確認・同意した場合のみ利用します。
- OCR 結果・AI の抽出内容は候補であり、原文と照合して人が確認する必要があります。

### 外部サービス・Google 連携
- **Gmail API：** `gmail.readonly` の読み取り専用権限。メール一覧・本文はユーザー操作に応じて読み込み、自動的な全メール同期ではありません。
- **Google Drive Picker：** `drive.file`。ユーザーが Picker で明示的に選んだファイルのみを読み込みます。
- **HomeFlow SSO：** OAuth 2.0 Authorization Code + PKCE（S256）とサーバー側 Service Binding で本人情報を検証します。Google OAuth とは別の認証経路です。
- Gmail の長期接続を有効にする場合、Refresh Token はサーバー側 D1 に AES-GCM で暗号化して保存します。Google OAuth Client、審査、Secret 等の設定はセルフホスト側で用意してください。

### ローカル開発
必要環境: Node.js >=20.19、Python 3

```bash
npm ci
npm run check:syntax
npm test
npm run build
npm run dev
```

### セルフホストについて
現在の設定は作者の既存 Worker、D1、R2、および他の個人用サービスとの連携を前提にしています。**そのままデプロイしないでください。** 自分の Cloudflare アカウントに専用 Worker / D1 / プライベート R2 を作成し、Service Binding、OAuth 設定、Secret、オリジン URL をすべて自分用に置き換えてください。Google OAuth と外部 OCR / AI は各サービスの規約・料金・権限を確認し、ユーザーの明示的な同意を得て有効化してください。作者の本番サービスやデータベースへの接続を設定しないでください。

### プライバシーと安全
- 書類には氏名、住所、口座、在留情報などの機微情報が含まれる場合があります。
- OCR・翻訳・AI に外部送信する前に、送信先と対象データをユーザーに明示してください。
- OAuth トークン、API キー、署名 Secret は Git にコミットしないでください。
- R2 は非公開にし、アクセスは認証済み API 経由に限定してください。
- テストには架空データまたは適切に匿名化したデータを使用してください。

### ライセンス
本ソフトウェアは MIT License の下で公開されています。詳細はリポジトリの LICENSE を参照してください。第三者の素材・データには別途ライセンスが適用される場合があります。

---

## English

A mobile-first private document management PWA for people living in Japan. It helps capture documents, extract text, understand content, translate, review structured fields, and turn important dates into tasks.

### Features
- Import and organize photos and PDF documents
- OCR using available local or external engines
- Review original text, translations, AI explanations, and extracted fields
- Organize tasks from due dates and payment-related information
- Private attachment storage
- ZIP backup and restore
- Optional Gmail and Google Drive integrations with user authorization
- Optional integrations with HomeFlow, Kakeibo, and the study platform when separately configured

### Tech stack
- **Frontend:** Vue 3, JavaScript, and Vite, with document libraries such as PDF.js.
- **Static file delivery — Cloudflare Workers Static Assets:** serves the built frontend files from `dist/`.
- **Backend — Cloudflare Workers:** `worker/index.js` handles APIs, authentication, document processing, and server-side integrations. API paths are routed to the Worker; ordinary static files are served through the Assets binding.
- **Data:** Cloudflare D1 for metadata/application state and private R2 for document files.
- **AI:** Cloudflare Workers AI binding and the Google Gemini API. See the model section below for exact model identifiers and roles.
- **In-browser processing:** PaddleOCR in an isolated Web Worker and local translation with ONNX Runtime Web. A browser Web Worker is a different runtime from Cloudflare Workers.
- **App-to-app communication:** Cloudflare Service Bindings to HomeFlow, Kakeibo, and Zhixue.

### AI models, OCR, and translation
- **Google Gemini API:** `gemini-3.5-flash-lite` for Chinese document summaries, explanations, and structured suggestions.
- **Cloudflare Workers AI:** `@cf/qwen/qwen3.8-27b` for document analysis and `@cf/moondream/moondream3.1-9B-A2B` for image OCR.
- **On-device OCR:** PaddleOCR PP-OCRv6 Small in an isolated browser Worker.
- **On-device translation:** OPUS-MT Japanese-to-Chinese (about 77.5M parameters) using ONNX Runtime Web. Public model weights are downloaded; document text is not uploaded for this local translation path.
- **External OCR:** OCR.space Engine 3, used only after the user confirms the destination and explicitly consents to sending the selected file.
- OCR and AI extraction are suggestions, not verified facts. Users must review results against the original document.

### External services and Google integrations
- **Gmail API:** read-only `gmail.readonly` access. Messages are fetched in response to user actions; this is not automatic full-mailbox synchronization.
- **Google Drive Picker:** `drive.file` access to files explicitly selected by the user in the Picker.
- **HomeFlow SSO:** OAuth 2.0 Authorization Code + PKCE (S256) with server-side Service Binding verification. This is separate from Google OAuth.
- When persistent Gmail access is configured, refresh tokens are encrypted with AES-GCM in server-side D1. Self-hosters must configure their own Google OAuth client, secrets, and any required verification.

### Local development
Requirements: Node.js >=20.19 and Python 3.

```bash
npm ci
npm run check:syntax
npm test
npm run build
npm run dev
```

### Self-hosting
The current configuration is designed for the author's existing Worker, D1, R2, and private service integrations. **Do not deploy it as-is.** Create your own Cloudflare Worker, D1 database, and private R2 bucket. Replace all Service Bindings, OAuth settings, secrets, and origin URLs. Review the terms, billing, and permission scopes of Google OAuth, external OCR, and AI providers; enable them only with explicit user consent. Never configure a connection to the author's production services or databases.

### Privacy and security
- Documents may contain sensitive personal information such as names, addresses, financial details, or residency records.
- Clearly disclose the destination and data scope before sending content to external OCR, translation, or AI providers.
- Never commit OAuth tokens, API keys, or signing secrets.
- Keep R2 private and expose files only through authenticated APIs.
- Use synthetic or properly anonymized data for tests.

### License
本ソフトウェアは MIT License の下で公開されています。詳細はリポジトリの LICENSE を参照してください。第三者の素材・データには別途ライセンスが適用される場合があります。

---

## 简体中文

这是一款面向在日本生活人群的手机优先私人文书管理 PWA，支持导入文件、OCR 文字识别、内容理解、翻译、字段核验和待办整理。

### 主要功能
- 照片和 PDF 导入、文书管理
- 使用可用的本机或外部引擎进行 OCR
- 原文、翻译、AI 解读和提取字段核验
- 根据截止日期、付款日期等信息整理待办
- 私有附件存储
- ZIP 备份与恢复
- 用户授权后连接 Gmail 和 Google Drive
- 在独立配置的情况下，与 HomeFlow、家计簿和知学平台联动

### 技术栈
- **前端：** Vue 3、JavaScript、Vite，并使用 PDF.js 等文档处理库。
- **静态文件托管：Cloudflare Workers Static Assets。** 提供 `dist/` 中构建好的前端文件。
- **后端：Cloudflare Workers。** `worker/index.js` 负责 API、身份认证、文书处理和服务端联动。API 路径交给 Worker 执行，普通静态文件通过 Assets binding 提供。
- **数据存储：** Cloudflare D1（元数据和应用状态）以及私有 R2（文书文件）。
- **AI：** Cloudflare Workers AI binding 和 Google Gemini API；具体模型名称与用途见下方模型章节。
- **浏览器本地处理：** 在隔离的 Web Worker 中运行 PaddleOCR，并通过 ONNX Runtime Web 执行本地翻译。浏览器 Web Worker 与 Cloudflare Workers 是两种不同的运行环境。
- **平台间通信：** 通过 Cloudflare Service Bindings 连接 HomeFlow、家计簿和知学。

### AI 模型、OCR 与翻译引擎
- **Google Gemini API：** `gemini-3.5-flash-lite`，用于生成中文文书摘要、解释和结构化候选信息。
- **Cloudflare Workers AI：** `@cf/qwen/qwen3.8-27b` 用于文书分析；`@cf/moondream/moondream3.1-9B-A2B` 用于图片 OCR。
- **设备本地 OCR：** PaddleOCR PP-OCRv6 Small，在隔离的浏览器 Worker 中运行。
- **设备本地翻译：** OPUS-MT 日译中模型（约 7750 万参数），通过 ONNX Runtime Web 在本机运行。只下载公开模型权重；这条本地翻译路径不会把文书正文上传到服务器。
- **外部 OCR：** OCR.space Engine 3。只有用户确认目标服务并明确同意发送所选文件后才会调用。
- OCR 和 AI 提取结果都只是候选内容，不代表已经核实，用户需要对照原件确认。

### 外部服务与 Google 联动
- **Gmail API：** 使用 `gmail.readonly` 只读权限。根据用户操作读取邮件，不会自动同步整个邮箱。
- **Google Drive Picker：** 使用 `drive.file`，只读取用户在 Picker 中主动选择的文件。
- **HomeFlow 单点登录：** 使用 OAuth 2.0 Authorization Code + PKCE（S256）和服务端 Service Binding 验证身份，与 Google OAuth 是两套独立认证。
- 配置 Gmail 长期连接时，Refresh Token 会使用 AES-GCM 加密后保存在服务端 D1。自行部署者需要配置自己的 Google OAuth 客户端、Secret，并完成必要的 Google 审核。

### 本地开发
需要 Node.js >=20.19 和 Python 3。

```bash
npm ci
npm run check:syntax
npm test
npm run build
npm run dev
```

### 独立部署
当前配置依赖作者现有的 Worker、D1、R2 和个人服务联动。**不要直接部署当前配置。** 请在自己的 Cloudflare 账号中创建 Worker、D1 和私有 R2，并替换所有 Service Binding、OAuth 配置、Secret 和源站 URL。Google OAuth、外部 OCR 和 AI 服务需要自行确认服务条款、费用和授权范围，并在获得用户明确同意后启用。不要连接作者的生产服务或数据库。

### 隐私与安全
- 文书可能包含姓名、地址、财务信息或在留信息等敏感资料。
- 向外部 OCR、翻译或 AI 服务发送内容前，必须向用户说明接收方和数据范围。
- 不要提交 OAuth Token、API Key 或签名 Secret。
- R2 必须保持私有，文件只能通过经过认证的 API 访问。
- 测试使用虚构数据或充分匿名化的数据。

### 许可证

本项目采用 MIT License，详情请查看仓库中的 LICENSE 文件。第三方素材和数据可能适用独立的授权条件。
undefined

## 四つのアプリの構成と連携

文書助手は文書・OCR・翻訳・Google 連携を担当します。HomeFlow との署名付き API 連携、および知学への単語・例文同期は、対応する機能設定と Secret が有効な環境でのみ動作します。

```mermaid
flowchart TD
  HF["HomeFlow<br/>中央 ID・家庭・タスク"]
  KB["家計簿<br/>取引・カード・資産"]
  DA["日本生活文書アシスタント<br/>文書・OCR・翻訳・Google"]
  ZX["知学<br/>学習・問題集・語彙"]
  HF -->|OAuth 2.0 + PKCE / SSO| KB
  HF -->|OAuth 2.0 + PKCE / SSO| DA
  HF -->|OAuth 2.0 + PKCE / SSO| ZX
  KB -->|許可された読み取り専用データ| HF
  DA -->|署名付き API / 対応機能のみ| HF
  DA -->|単語・例文同期 / 対応機能のみ| ZX
```

### データとセキュリティの境界
- 各アプリは独立した Worker / D1 / R2 と業務データを持ち、データベースを直接共有しません。連携は認証済み API、Cloudflare Service Binding、署名付きリクエストなど、個別に設定された経路を使用します。
- SSO は OAuth 2.0 Authorization Code + PKCE（S256）による独自の本人確認連携です。汎用 OIDC（ID Token / JWKS）ではありません。Google OAuth は別の認可フローです。
- SSO でログインできても、帳簿・文書・学習データへのアクセス権が自動付与されるわけではありません。各アプリが自分のセッション、ロール、データ権限を検証します。
- 家計簿の SSO 応答は `ledger_access: false` を明示します。HomeFlow での表示連携は読み取り専用で、家計簿の書き込み権限とは別です。
- 連携機能には対応する Service Binding、client 登録、環境変数 / Secret、機能フラグが必要です。コードが存在するだけで、任意のセルフホスト環境ですぐに連携するわけではありません。
- 各アプリを単独でセルフホストする場合、不要な連携を無効化し、自分の Cloudflare リソースと Secret を設定してください。

## Architecture and integration across the four apps

The document assistant handles documents, OCR, translation, and Google integrations. Signed APIs to HomeFlow and vocabulary/example sync to Zhixue work only when the relevant feature flags and secrets are configured.

```mermaid
flowchart TD
  HF["HomeFlow<br/>Identity / household / tasks"]
  KB["Kakeibo<br/>Transactions / cards / assets"]
  DA["JP Document Assistant<br/>Documents / OCR / translation / Google"]
  ZX["Zhixue<br/>Study / questions / vocabulary"]
  HF -->|OAuth 2.0 + PKCE / SSO| KB
  HF -->|OAuth 2.0 + PKCE / SSO| DA
  HF -->|OAuth 2.0 + PKCE / SSO| ZX
  KB -->|Permitted read-only data| HF
  DA -->|Signed API / when enabled| HF
  DA -->|Vocabulary and examples / when enabled| ZX
```

### Data and security boundaries
- Each app owns its Worker, D1/R2 storage, and business data. They do not share databases directly. Integrations use separately configured authenticated APIs, Cloudflare Service Bindings, or signed requests.
- SSO is a custom identity flow based on OAuth 2.0 Authorization Code + PKCE (S256), not a general-purpose OIDC provider (no ID Token or JWKS). Google OAuth is a separate authorization flow.
- Signing in does not automatically grant access to ledger, document, or study data. Each app validates its own session, role, and data permissions.
- Kakeibo's SSO response explicitly sets `ledger_access: false`. HomeFlow's bookkeeping view is read-only and does not grant write access to Kakeibo.
- Integrations require the relevant Service Bindings, registered clients, environment variables/secrets, and feature flags. The presence of code alone does not make integrations active in an arbitrary self-hosted deployment.
- Disable unused integrations and configure your own Cloudflare resources and secrets when self-hosting an app independently.

## 四个平台的架构与联动

文书助手负责文书、OCR、翻译和 Google 服务。与 HomeFlow 的签名 API 联动、向知学同步单词和例句，都需要在对应功能开关及 Secret 配置完成后才会运行。

```mermaid
flowchart TD
  HF["HomeFlow<br/>统一身份 / 家庭 / 任务"]
  KB["家计簿<br/>交易 / 卡片 / 资产"]
  DA["日本生活文书助手<br/>文书 / OCR / 翻译 / Google"]
  ZX["知学<br/>学习 / 题库 / 词汇"]
  HF -->|OAuth 2.0 + PKCE / SSO| KB
  HF -->|OAuth 2.0 + PKCE / SSO| DA
  HF -->|OAuth 2.0 + PKCE / SSO| ZX
  KB -->|获准的只读数据| HF
  DA -->|签名 API / 启用后| HF
  DA -->|单词和例句同步 / 启用后| ZX
```

### 数据与安全边界
- 每个平台拥有独立的 Worker、D1/R2 和业务数据，不直接共用数据库。平台间通过单独配置的认证 API、Cloudflare Service Binding 或签名请求通信。
- SSO 使用 OAuth 2.0 Authorization Code + PKCE（S256）实现定制身份验证，并非通用 OIDC（不提供 ID Token / JWKS）。Google OAuth 是另一套独立授权流程。
- SSO 登录成功不代表自动获得账本、文书或学习数据权限；每个平台仍需验证自己的会话、角色和数据访问权限。
- 家计簿的 SSO 响应明确返回 `ledger_access: false`。HomeFlow 中的家计簿数据联动是只读的，不会授予家计簿写入权限。
- 联动需要正确配置 Service Binding、客户端登记、环境变量 / Secret 和功能开关。代码中存在接口，不代表任意自部署环境已自动启用。
- 单独自部署某个平台时，应关闭不需要的联动，并替换为自己的 Cloudflare 资源和 Secret。
