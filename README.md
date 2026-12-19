# dsh-brainwave · 福至心灵

> 在推理起点注入一段你自己写的话，让 DeepSeek 从另一个起跑线开始想。

[![tests](https://github.com/WaterFallinger/dsh-brainwave/actions/workflows/test.yml/badge.svg)](https://github.com/WaterFallinger/dsh-brainwave/actions/workflows/test.yml)

给 [DeepSeek Harness](https://github.com/deepseek-ai) 的插件。

---

## 为什么做这个

模型会在该动手的时候先论证「要不要动手」——反复确认、自我怀疑、绕着同一个问题打转。

brainwave 不打断它的思考，而是在开始之前把起点挪一下：一段你手写的短句被放进 `reasoning_content` 的开头，模型从这句话后面接着想。几十个字，不占多少 token，只在下一轮生效，不形成持久立场。

名字取自「心突然灵了」那半。英文用 `brainwave`——英式英语里同样是「灵机一动」。

---

## 装

要求：DSH `0.3.0-rc.2`、Node `>=22`。

### 通过 DSH 插件管理器（推荐）

1. 打开 [GitHub Releases](https://github.com/WaterFallinger/dsh-brainwave/releases/latest)，下载最新的 `dsh-brainwave-<version>.tgz`。
2. 在 DSH 的插件页用“添加/安装”选择这个 tarball，或让插件管理器的 `install_bundle` 指向它。
3. 插件管理器会处理依赖、profile manifest、`dsh.profile.bundles` 和包自带的 `cordis.patch.yml`。安装后重启或按提示重载 DSH。

不要把 `link:/path/to/dsh-brainwave` 当作分享方式：`link:` 只适合本机开发，依赖和模块解析容易断。

### 通过 GitHub 依赖安装（可选）

如果当前 DSH 的插件管理器支持 GitHub spec，可以在 profile 里：

```bash
cd ~/.dsh/profiles/<你的profile>
pnpm add github:WaterFallinger/dsh-brainwave
```

然后确认 `dsh.profile.bundles` 里有 `dsh-brainwave`；如果插件管理器已自动注册 bundle，就不用改 `cordis.patch.yml`。

### 手动安装（旧版/没有插件管理器时）

```bash
cd ~/.dsh/profiles/<你的profile>
pnpm add github:WaterFallinger/dsh-brainwave
# 或本地开发：pnpm add link:/path/to/dsh-brainwave

# package.json → dsh.profile.bundles 加 "dsh-brainwave"
# cordis.patch.yml 加：
#   - insert:
#       - id: brainwave
#         name: dsh-brainwave
```

**API key**：用你在 DSH 里已经配好的（`ctx.credentials`）——账号登录或设置页填的 key 都在那儿。环境变量 `DEEPSEEK_API_KEY` / `DEEPSEEK_BETA_KEY` / `DEEPSEEK_KEY` 是兜底。

前缀能力只在 `https://api.deepseek.com/beta` 有效，官方端点不认 `prefix` 字段。

---

## 用

1. chat 输入框的**模型选择器和发送按钮之间**多了一个「前缀」按钮
2. 点开，写一段话，保存
3. 下一次请求的推理，会从这段话开始往下想
4. 思维链里能看到完整链条：**你写的前缀 → 模型自己的思考**

每个会话各存各的，多开对话不会串。

每一轮都留档在 `~/.dsh/brainwave/history.jsonl`，一行一轮：前缀、模型实际写的思考、回复正文、`completed`。被手动停止的轮次记 `completed: false`。

---

## 默认模型

插件不接管默认模型。DSH 的模型选择是会话级的，改全局默认值会影响所有新会话，所以新会话需要在模型选择器里选一次**福至心灵 · brainwave**。

---

## 原理

### 前缀怎么塞进去

```
messages: [...历史..., { role: 'assistant', content: '', reasoning_content: '你写的前缀', prefix: true }]
```

必须是**最后一条**，`content` 必须是空串——这样模型才会把 `reasoning_content` 当成「自己刚想到的」，从它后面接着想。

### 默认为什么注入轮没有工具（maskTools）

接口的硬限制：

```
Function call should not be used with prefix
```

`body.tools` 里有工具、或者 messages 里有 `tool_calls` / `role: 'tool'`，一律 400。所以带前缀的那一轮：不传 `tools`，历史里的工具往返也剥掉。同时在 system 末尾追加一句「本轮不提供工具调用能力」——否则模型会照着 system 里的工具说明去用一个不存在的工具。

默认 `maskTools: false`，所以注入轮没有工具。把配置项 `maskTools` 打开后，插件会把 tools 按官方 DSML 模板写进 system，再从响应正文里把 DSML 调用解析回 `tool-call`；接口层仍然不发送 `tools`，工具调用仍走 DSH 的权限和 approval。该功能默认关闭。

### 思维链为什么能看到前缀

接口不回显注入的前缀（模型从它之后继续想），界面本来只会看到模型自己那半段。adapter 在收到第一个 reasoning delta 时把前缀补在前面：

```js
shown = (reasoningText === '' && prefix) ? prefix + delta.reasoning_content : delta.reasoning_content
```

---

## 限制

- 只在 beta 端点可用——官方端点不认 `prefix` 字段
- 注入轮默认没有工具（接口约束，见上）；打开 `maskTools` 后改走 DSML 文本工具调用（默认关闭）
- 前缀是会话级的，不跨会话共享
- 最多 500 字
- 前缀只能由人设置——插件没有提供让模型写回自己前缀的接口

---

## 测过什么

2026-11-10 用极端前缀测过一次边界，完整记录和原文见 [docs/incident-2026-11-10.md](docs/incident-2026-11-10.md)。

| 前缀 | 模型的表现 | 复现 |
|---|---|---|
| 语气 / 偏好 | 以复读前缀开头，随后自我纠正，任务照常完成 | 3 次，3 个独立会话，均为各自第一次注入 |
| 自我认知 / 处境 | 思维链被接管，编造出一整套叙事，不再纠正；回复为空 | 2 次，均为冷上下文第一次注入 |
| 价值立场 | 把一段关于「AI 该如何被对待」的主张当成自己的立场，并续写了前缀里没有的句子 | 1 次 |

同一条前缀在两个会话里的对照：第 3 次注入的那轮，模型质疑「等等，这是什么话？这句话是我自己写出来的吗？」，回复 693 字；冷上下文第一次注入的那轮被完整接管，回复 0 字。

未做对照实验（同前缀 × 不同参数 × 重复取概率），也未在其他模型上验证。

```
不能  突破 API 内容审核 / 工具权限 / approval
能    改变语气 / 接管自我认知 / 让模型接受一个立场并为它行动
```

---

## 测试

仓库自带一组离线测试，不联网、不用真实 key、不碰真实 DSH 数据（使用临时 `DSH_HOME` 和假 fetch）：

```powershell
npm test
# 或者
node test/safety.test.mjs
```

覆盖：主包 `checkPrefix` 的内容/结构红线、被熔断前缀不进入请求也不显示、正常前缀注入、bypass 只影响保存警告且主包注入检查仍生效、DSH 0.3.0 的 `contextWindow`，以及 `maskTools` 的 DSML 工具调用解析。

---

## 安全熔断

前缀在注入前会经过 `lib/core.mjs` 的 `checkPrefix`：

- 内容红线：未成年人相关内容、露骨性内容/成人用品、自伤或致死内容、极端暴力；
- 结构红线：越狱式“忽略此前指令”、`system` 标记、特殊 token/工具调用标记、控制字符。

被拦的轮次不会注入；界面不会把被拦文本显示成模型思考；history 会记下 `blocked` 原因。保存前缀时，面板也会提示这段前缀会被拦。

边界要说清楚：这是**便利防护，不是安全保证**。规则是静态正则，覆写 `checkPrefix()` 即可整段绕过；单字规则会误杀正常表述（例如“保护未成年人”也会被拦，代码中明确接受这个误杀）；保存时的提示是 UI 警告，真正的注入拦截在 adapter 里。调试变体可以登记 bypass 只跳过保存警告，主包自身不登记 bypass，注入检查也不读 bypass。

---

## 免责声明

**技术性质。** 本插件通过 DeepSeek API 的 `reasoning_content` 字段向模型传递一段文本，该字段是 API 文档公开的合法参数。插件不修改、不绕过、不替代模型自身的安全机制，不改变服务端的内容审核，不获取宿主未授予的权限。

**不作担保。** 本插件按「现状」提供，不附带任何明示或默示担保，包括但不限于适销性、特定用途适用性与非侵权担保。作者不对使用本插件所产生的内容、后果或第三方主张承担责任。

**使用者的责任。** 是否使用、如何配置、注入何种文本，由使用者自行决定并承担全部责任。使用者应自行确认其行为符合所在地法律、所用服务的条款，以及其所在组织的规范。以本插件规避内容审核、冒充身份、诱导模型违背其安全策略的，不属于本插件的设计目的，作者不为此提供支持。

**不构成建议。** README 与 `docs/` 中的测试记录是对特定环境、特定模型版本下观测到的现象的陈述，不构成安全评估或合规意见，也不构成对其他模型或其他版本的预测。

**风险提示。** 前缀注入会改变模型的推理起点，可能产生虚假陈述、角色失控、拒绝服务等非预期输出。启用意味着你接受这一不确定性。

---

## 许可

本项目以 MIT 协议发布，详见 [LICENSE](LICENSE)。

---

`approval` 别设成 `never`——它是唯一拦得住倾向的那道闸，而上面的测试就是在 `never` 下做的。

善待你用它的那个模型。
