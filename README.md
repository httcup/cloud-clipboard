# 云便签 v2 · Markdown 云端笔记本

免登录的云端 Markdown 笔记本：多页笔记、实时预览、截图粘贴、跨设备同步。
（融合 httcup/md 零依赖笔记本理念 + webnote.cc 云端分享模式）

## 功能

- **多页笔记**：一个名字一本笔记，页面可新建/删除/搜索（标题+内容），按更新时间排序
- **Markdown 实时预览**：自研渲染器（先转义再拼 HTML，防 XSS），支持标题/列表/待办/引用/表格/代码块/图片
- **截图功能**：📷 一键截取屏幕/窗口（getDisplayMedia）、Ctrl+V 粘贴截图、拖拽/选择图片文件，自动上传云端
- **信息面板**：页数/行数/字符统计、阅读次数、创建/更新/过期时间
- **分享**：编辑/只读分享切换（?view=1 只读视图）、分享链接 + 二维码（内置 qrcode-generator，无 CDN 依赖）
- **安全**：访问密码（SHA-256 哈希）、销毁按钮（连带删除全部图片）
- **导入导出**：单页下载 .md、全部备份合成 .md、导入 .md/.txt 建页
- 数据 30 天未更新自动清理（KV TTL）

## 技术栈

Cloudflare Pages + Pages Functions + Workers KV，零框架原生 JS（无构建步骤）。

## 本地开发

```bash
npm install
npx wrangler pages dev public   # 需先 npx wrangler login
node smoke-test.mjs             # jsdom 交互冒烟测试（19 项）
```

## 部署

push 到 main 分支 → GitHub Actions 自动部署（密钥：`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`）。

## 管理后台

入口：`https://note.139t.cn/admin`（静态页面不鉴权，所有数据接口需管理员密码）。

- **概览**：笔记本/页面/字数/阅读/图片/永久笔记本/回收站/违禁词统计，最近更新列表
- **笔记本管理**：搜索 + 筛选（永久/普通/有密码/只读）、查看任意笔记本全文（绕过访问密码）、重置/清除访问密码、设为/取消永久、彻底删除（连带图片与阅读数）
- **违禁词库**：在线编辑 `cfg:banned`，保存后当前节点立即生效、其余节点最多 60 秒
- **永久名单**：在线增删 `cfg:permanent`，保存时自动重写对应 `n:` / `r:` / `i:` 键的 TTL 立即生效
- **修改密码**：浏览器本地计算 SHA-256 摘要后提交，`cfg:admin_hash` 更新后旧密码立即失效

鉴权：请求头 `x-admin-pw` 携带管理员密码的 SHA-256 十六进制摘要，与 KV 键 `cfg:admin_hash` 比对。

初始化 / 重置管理员密码：

1. GitHub Actions →「设置管理后台密码」→ Run workflow → 输入新密码（≥8 位）；或
2. Cloudflare KV 控制台直接写入 `cfg:admin_hash` = 密码的 SHA-256（64 位小写十六进制）。

本地生成摘要：`node -e "console.log(require('crypto').createHash('sha256').update('你的密码').digest('hex'))"`

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/note/:name` | 读笔记本（含 pages + meta，自动计阅读数） |
| POST | `/api/note/:name` | 保存 `{pages, pw?, password?, readOnly?, imgIds?}` |
| DELETE | `/api/note/:name` | 销毁笔记本及全部图片 |
| POST | `/api/img/:name` | 上传图片（二进制 + `x-img-type` 头，≤8MB） |
| GET | `/api/img/:id` | 读取图片 |
| GET | `/api/admin/auth` | 探测管理员是否已初始化 / 密钥是否正确 |
| GET | `/api/admin/notes` | 后台：全部笔记本摘要 + 统计 |
| GET | `/api/admin/note/:name` | 后台：笔记本详情（绕过访问密码） |
| POST | `/api/admin/note/:name/password` | 后台：重置/清除访问密码 `{password}`（空/null = 清除） |
| DELETE | `/api/admin/note/:name` | 后台：彻底删除笔记本及图片 |
| GET | `/api/admin/config` | 后台：违禁词文本 + 永久名单 |
| POST | `/api/admin/banned` | 后台：保存违禁词 `{text}` |
| POST | `/api/admin/permanent` | 后台：保存永久名单 `{names}` |
| POST | `/api/admin/password` | 后台：更新管理员密码 `{newKey}`（新密码 SHA-256） |

认证：前台笔记用请求头 `x-note-pw` 或查询参数 `?pw=`；后台接口用请求头 `x-admin-pw`（管理员密码摘要）。

## 注意

- 密码遗忘无法找回（无账号体系）
- 只读模式为视图层控制；需强保护请设置访问密码
- KV 单值 25MB 上限，单图 8MB、单页 50 万字符、最多 100 页
