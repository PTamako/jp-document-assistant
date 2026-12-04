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
Vue 3 / Vite / Cloudflare Workers Static Assets / D1 / プライベート R2 / OCR・AI アダプター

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
再利用条件はまだ確定していません。LICENSE ファイルが追加されるまでは、MIT 等のオープンソースライセンスが付与されていると解釈しないでください。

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
Vue 3, Vite, Cloudflare Workers Static Assets, D1, private R2, and OCR/AI adapters.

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
Reuse terms have not yet been selected. Do not assume an MIT or other open-source license applies until a LICENSE file is added.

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
Vue 3、Vite、Cloudflare Workers Static Assets、D1、私有 R2，以及 OCR/AI 适配器。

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

本ソフトウェアは MIT License の下で公開されています。詳細はリポジトリの LICENSE を参照してください。第三者の素材・データには別途ライセンスが適用される場合があります。

This software is released under the MIT License. See LICENSE for details. Third-party assets and datasets may be subject to separate terms.

本项目采用 MIT License，详情请查看仓库中的 LICENSE 文件。第三方素材和数据可能适用独立的授权条件。
