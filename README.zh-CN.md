# Magpie 额度看板（非官方）

> 社区开发的 Mira 插件，与 Magpie 官方无关。  
> [English README](README.md)

平时电脑上跑着 Magpie，想在手机或网页上瞄一眼各渠道还剩多少额度、还有多久重置，装上这个插件就能直接看。

Mira 手机端本身就能连回你电脑上的空间，并按需拉起插件的本机只读服务。不需要把 Magpie 暴露到局域网，也不用改防火墙或搭内网穿透，打开手机点一下就能刷新电脑上 Magpie 的最新额度。

## 主要功能

- **独立看板（桌面、网页、手机三端可用）**
  - 打开即刷新，也可以随时点「刷新额度」拉取最新数据（调用 `space.service.call("magpie", "get_quotas", {})`，通常 20ms 左右返回，不走大模型，不花 Token）。
  - 可按需打开「自动刷新：60s」（切到后台会自动暂停）；支持侧栏状态提示（`space.ui.status`，例如 `23%` 或 `耗尽1`）、同渠道多账号 `#1`/`#2` 区分、最近调用时间，以及 `space.storage` 本地缓存。
  - 如果电脑没开 Magpie，或当前环境没挂载本机服务，仍可先点「加载示例预览」看界面，也可以手动粘贴 JSON 导入或让主控跑随包脚本。
- **快照文件查看器（`_magpie_quotas.json` / `magpie_quotas.json`）**
  - 展示渠道总数、正常 / 偏紧（`<25%`）/ 耗尽统计、各时间窗剩余进度条、重置倒计时和关联模型，顶栏同样可以直接刷新。
- **可选技能（`/magpie-quota-viewer`）**
  - 附带一个 Python 3.9+ 标准库脚本 `fetch_magpie_quotas.py`，需要把快照写进工作区文件或配定时刷新时可以直接用。

## 权限和本机程序说明

### 1. 插件页面（`pro.mira/ui/*.html`）
- 只申请 `artifact:read`，用于读取 `_magpie_quotas.json` 和 `magpie_quotas.json`。
- 页面里没有外链和 CDN，也没有 `<form>`、`<input>`、`<textarea>`、`<select>` 输入控件，不会收集、显示或保存任何 Caller Key。

### 2. 本机只读服务（`.mcp.json` + `pro.mira/service/magpie-quota-mcp.mjs`）
插件页面运行在 Mira 沙箱里，没法直接连 `127.0.0.1:3425`。为了让桌面、网页和手机端都能一键刷新本机 Magpie 额度，同时不劳烦大模型跑命令行，插件带了一个无第三方依赖的 Node.js 只读服务：
- **按需启停**：由 Mira 在需要时启动，空闲 60 秒自动停掉；不装系统后台常驻进程，也不用 `npx`/`uvx` 联网下载包。
- **只读单工具**：只开放一个工具 `get_quotas`（声明 `writes: false`、`readOnlyHint: true`、`destructiveHint: false`）。
- **只连本机回环**：自动读取 `~/.mirasim/setting.json` 里配好的 Magpie 回环地址（只取 URL，不读任何密钥或令牌；找不到时默认 `127.0.0.1:3425`），拒绝一切非回环地址（只允许 `127.0.0.1`、`localhost`、`::1`）。
- **不写文件、不起子进程**：只发只读请求 `GET /v1/magpie/quotas`（本机回环默认免 Key；如果你开了回环鉴权，才会读环境变量 `MAGPIE_API_KEY` 且只发给配置好的同源地址）。顺带只读合并 `~/.mirasim/magpie-catalog.json` 里的模型名，返回前按白名单去掉 `email`、`pin`、`actions`、`token` 等非展示字段。

### 3. 可选 Python 脚本（`skills/magpie-quota-viewer/scripts/fetch_magpie_quotas.py`）
只在你或智能体主动运行（或你自建的定时任务触发）时执行，同样只连本机回环（`127.0.0.1`、`localhost`、`::1`），遵循标准 TLS 校验并按白名单过滤字段。支持 `--url`、`--mira-setting`、`--no-mira-setting`、`--catalog-path`、`--no-catalog`、`--key-env`、`--key-file`、`--out`、`--stdout` 和 `--timeout`。

## 怎么用

1. 在 Mira 里安装本插件（需要 Mira `>=0.0.924` 本地宿主，且本机 `PATH` 能直接运行 `node` 18+；开发测试可用 `mirasim-publish plugin dev` 挂载）。
2. 确保电脑上的 Magpie 正在运行（如果已经在 Mira 里接过 Magpie，地址会自动识别，不用再配 Key）。
3. 在桌面、网页或手机打开 **Magpie 额度看板**，打开后会自动拉一次最新数据，后面随时点 **「刷新额度」** 就行。

## 开源协议

MIT
