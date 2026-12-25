# 公众号搜索下载（wechat-mp-fetcher）

一个本地运行的微信公众号文章搜索与下载工具：输入关键词或公众号名称，勾选文章后保存为 Markdown / 纯文本 / HTML / JSON，也可以把所选文章导入到自己的 IMA 知识库。

前端是无框架的单页界面，后端只依赖 Node.js 内置模块；所有数据都留在本机，不需要注册或登录本项目的任何服务器。

## 功能

- **关键词搜索**：按关键词查询公众号文章（基于微信读书搜索接口）。
- **按公众号查询**：输入公众号名称或任意一篇 `mp.weixin.qq.com` 文章链接，列出该公众号的历史文章，支持继续加载更早的文章。
- **勾选下载**：支持单选、全选，一次最多 500 篇；每篇保存为一个文件，自动按「关键词/公众号名_时间」建立目录。
- **多种格式**：Markdown（默认）、纯文本、HTML、JSON。
- **导入 IMA**：把所选文章按原文链接导入自己的 IMA 知识库，可选择知识库和文件夹（可选功能，在「设置」里填写自己的 IMA OpenAPI 凭证即可使用，也可写入配置文件或环境变量）。
- **本地数据**：设置与任务历史保存在本机，任务可取消、失败可重试；关闭窗口即退出。

## 下载安装包

不想克隆仓库的话，可以直接到 [Releases](https://github.com/jren8523-oss/wechat-mp-fetcher/releases) 页面下载最新的 `wechat-mp-fetcher-<版本号>.zip`：

1. 解压到任意目录；
2. 按下方「环境要求」安装 Node.js 和 `agent-browser`；
3. 双击目录里的 `start.bat`。

安装包只包含项目源码，不包含 Node.js 运行时，也不包含任何个人数据、登录态或凭证。

## 环境要求

- **Windows**（当前仅支持 Windows：选择文件夹、打开目录依赖系统组件）
- **Node.js 18 或更高版本**：<https://nodejs.org/>
- **agent-browser**（用于打开浏览器页面、扫码登录微信读书并执行查询）：

  ```bash
  npm install -g agent-browser
  ```

  首次运行时会自动准备所需的浏览器内核。

## 快速开始

1. 克隆仓库并进入目录：

   ```bash
   git clone https://github.com/jren8523-oss/wechat-mp-fetcher.git
   cd wechat-mp-fetcher
   ```

2. 启动（任选其一）：
   - 双击 `start.bat`
   - 或在终端执行 `node start.mjs`

   程序会自动选择一个空闲端口启动本地服务，并用默认浏览器打开页面。

3. 首次使用点击右上角的登录状态，用微信扫码登录**自己的**微信读书账号。每个用户/电脑需各自扫码一次；登录态由 `agent-browser` 按独立会话保存在本机用户目录，之后启动无需重复扫码，也不会上传。
4. 输入关键词或公众号名称 → 查询 → 勾选文章 → 选择下载格式 → 下载。默认保存到 `下载\公众号文章`，可在「设置」中修改。
5. 需要导入 IMA 时，打开「设置」→「IMA 知识库」，到 <https://ima.qq.com/agent-interface> 申请自己的 Client ID 与 API Key 填入并保存；也可以写入 `%USERPROFILE%\.config\ima\client_id` 和 `%USERPROFILE%\.config\ima\api_key`（或设置环境变量 `IMA_CLIENT_ID`、`IMA_API_KEY`）。「设置」里还可查看微信读书登录状态、安装 `agent-browser` 的提示，并测试 IMA 凭证是否可用。

启动参数：`node start.mjs --no-open` 只启动服务、不自动打开浏览器（也可设置环境变量 `MPF_NO_OPEN=1`）。

## 本机数据位置

| 数据 | 位置 |
| --- | --- |
| 设置、任务历史 | `%LOCALAPPDATA%\wechat-mp-fetcher`（可用环境变量 `MPF_DATA_DIR` 指定其他目录） |
| 微信读书登录态 | `%USERPROFILE%\.agent-browser` |
| IMA 凭证 | 「设置」中填写后保存在本机设置文件；或 `%USERPROFILE%\.config\ima`（或环境变量） |
| 下载的文章 | 默认 `%USERPROFILE%\Downloads\公众号文章` |

以上目录都不会被提交到 git 仓库（见 `.gitignore`）。

## 项目结构

```text
.
├── start.mjs                 # 独立启动入口：选择空闲端口、启动本地服务、打开浏览器
├── start.bat                 # Windows 双击启动脚本
├── plugin/
│   ├── package.json
│   ├── icon.png
│   ├── .minimax-plugin/      # 插件清单（保留，不影响独立运行）
│   └── miniapp/
│       ├── miniapp.json
│       ├── client/           # 前端：index.html / app.js / styles.css（无构建、无第三方依赖）
│       └── node/
│           ├── server.mjs    # 本地 HTTP 服务与 JSON API
│           └── lib/          # 任务队列、浏览器控制、微信读书、IMA、导出、存储等模块
├── LICENSE
└── README.md
```

## 工作原理

- **查询**：调用 `agent-browser` 在已登录的 `weread.qq.com` 页面中请求搜索接口，获取文章标题、公众号、日期和原文链接。
- **下载**：Node 直接抓取所选文章的 `mp.weixin.qq.com` 公开页面，解析正文后按所选格式写入本地文件。
- **IMA 导入**：调用 IMA OpenAPI，按原文链接导入到指定知识库；凭证只发送给 `ima.qq.com`。

## 说明与限制

- 搜索依赖微信读书的网页接口，属于非官方用法；接口或页面改版可能导致功能失效。登录失效时在页面里重新扫码即可。
- 连续抓取大量文章可能触发微信的访问限制，请合理控制频率和数量。
- 本项目与腾讯、微信、微信读书、IMA 均无关联。
- 文章版权归原作者所有，请仅作个人学习留存，不要二次分发。

## 参与贡献

欢迎提交 Issue 和 Pull Request。提交前请确认没有把个人数据、登录态、凭证或本机路径带进仓库。

## 发布新版本（维护者）

1. 修改 `package.json` 中的 `version` 并提交；
2. 打 tag 并推送：`git tag v1.0.0 && git push origin v1.0.0`；
3. GitHub Actions（`.github/workflows/release.yml`）会自动把该 tag 已提交的文件打包为 `wechat-mp-fetcher-1.0.0.zip`，并发布到 Releases。

本地也可以先打包检查：`npm run release:zip`（输出到 `dist/`，只包含已提交的文件）。

## 许可证

[MIT](LICENSE)
