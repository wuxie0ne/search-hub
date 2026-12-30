# 渠道搜索质量多维度评估与选型指南

> **文档定位**：本文档是 SearchHub **渠道选型、路由优先级/权重配置及搜索质量回归验证** 的活文档（Living Document）。  
> **维护要求**：每次新增或修改 Provider 适配器、调整路由/融合/截断策略，或完成新一轮线上质量实测后，必须同步更新本文件中的实测数据、评分矩阵与变更记录（参见 [AGENTS.md](../AGENTS.md)）。

---

## 一、评估维度与评分标准（1–5 分）

- **响应速度**：依据线上服务端平均延迟与 P95 延迟（5 分 `<600 ms`，4 分 `600–1,200 ms`，3 分 `1,200–2,000 ms`，2 分 `2,000–3,500 ms`，1 分 `>3,500 ms`）。
- **Token 经济性**：单位搜索的 Context 开销与信息密度（5 分摘要精炼不爆炸，1 分动辄上万 Token 或过短不足以一跳解答）。
- **官方文档精准度**：API/框架查询直接命中官方文档（如 `vite.dev`、`react.dev`、`orm.drizzle.team`、`nodejs.org`、`ts.sdk.modelcontextprotocol.io`）的比例。
- **报错与 Issue 定位**：精确错误码、堆栈信息、双引号短语及 GitHub Issue/PR 召回质量。
- **中文技术检索**：中文查询下的技术深度、社区准确度与抗低质搬运/CSDN 噪声能力。
- **时效性与日期质量**：`freshness` 真实过滤准确度、`publishedAt` 覆盖率、抗过期旧文泄漏能力。
- **过滤与协议合规**：`includeDomains`、`excludeDomains`、`language`、`region` 与 `includeContent` 的支持度与遵循率。
- **稳定性**：连续压测成功率、抗限流/反爬稳定性。

---

## 二、多维度实测对比总表

> **数据来源**：2026-12-02 对线上 SearchHub MCP 实例（`https://search.example.com/mcp`）执行 5 轮在线实测（第 1 轮 10 个核心开发场景 + 第 2 轮 8 个通用开发场景 + 第 3 轮 5 个实时场景 + 第 4 轮边界/复合过滤 + 第 5 轮抓取）。  
> **注**：下文耗时与 Token 为优化代码合入前的实测基线；后续回归测试应在同一表格追加或更新最新基线。

### 2.1 已实测渠道（6 / 13）

| 渠道             | 访问模式 / Key              |      实测均耗时 (R1 / R2)       |    P95 (R1 / R2)    | 5 条均 Token (优化前) | 速度 |   Token 效率   | 官方文档 | 报错 / Issue | 中文技术 |               时效性               |         过滤合规          |       稳定性       | 综合定位                                                          |
| :--------------- | :-------------------------- | :-----------------------------: | :-----------------: | :-------------------: | :--: | :------------: | :------: | :----------: | :------: | :--------------------------------: | :-----------------------: | :----------------: | :---------------------------------------------------------------- |
| **`keenable`**   | Public Keyless (`optional`) |       **357 ms / 427 ms**       | **559 ms / 582 ms** |    ~3,086 / ~3,792    |  5   |      3.5       | **4.8**  |   **5.0**    |   4.0    |           3.0 _(无日期)_           |     1.0 _(无过滤器)_      |      **5.0**       | **日常开发主力首选**（极快 + GitHub/源码/官方文档极准）           |
| **`exa`**        | API Key × 2 (`optional`)    |       2,495 ms / 1,593 ms       | 6,255 ms / 2,456 ms |    ~7,626 / ~7,856    | 2.5  | 2.0 _(未裁剪)_ | **5.0**  |     4.2      |   4.2    |        **5.0** _(日期完整)_        |    4.5 _(缺 language)_    |        4.5         | **高精度文档 / 学术 / 时效校对核心源**                            |
| **`tavily`**     | API Key × 2 (`required`)    |       1,467 ms / 1,474 ms       | 2,807 ms / 2,079 ms |    ~2,176 / ~2,183    | 3.5  |    **4.5**     |   3.2    |     3.0      |   3.3    | 3.0 _(`news`强/`general`易漏旧文)_ |    4.5 _(缺 language)_    |      **5.0**       | **均衡补位 + `news` 通道**（需搭配加权 RRF 防 SEO 抢首位）        |
| **`anysearch`**  | Keyless REST (`optional`)   |       2,064 ms / 1,854 ms       | 6,599 ms / 3,402 ms |    **~618 / ~697**    | 2.5  |  4.0 _(偏短)_  |   3.8    |     3.5      | **4.3**  |    2.0 _(无日期/无 freshness)_     | 3.5 _(唯一支持 language)_ |        4.2         | **中文技术与低 Token 补充源**（不宜做唯一硬过滤源）               |
| **`parallel`**   | Keyless MCP (`optional`)    | — / ~1,200–1,400 ms _(R2 并入)_ |          —          |        中偏高         | 3.5  |      3.0       |   4.0    |     3.8      |    —     |        2.0 _(无 freshness)_        |     1.0 _(无过滤器)_      |        4.5         | **无过滤通用并行补充源**（在 R2 `parallel` 融合中提升了官方命中） |
| **`duckduckgo`** | HTML SERP (`optional`)      |           904 ms / —            |    1,064 ms / —     |         ~763          | 4.0  |      4.0       |   3.0    |     2.0      |   2.5    |                1.5                 |   2.0 _(多域名已修复)_    | 2.0 _(易反爬失败)_ | **零 Key 最终兜底（`priority=900`）**                             |

### 2.2 待实测渠道（7 / 13，已精简冗余渠道并引入 Linkup / SearXNG）

以下渠道已完成适配器实现与离线单测（`simulated`），尚未在当前线上环境中配置 Key / 自建实例或完成多场景实测。此前冗余或低性价比的 `serpapi`、`kagi`、`perplexity`、`firecrawl`、`jina` 已从目录中精简移除。后续启用验证后请按同样维度补全数据：

| 渠道 ID   | 定位与已知特性（代码级 & 公开免费额度参考）                              | 支持过滤器                                                            | 拟验证重点场景                                    |  状态  |
| :-------- | :----------------------------------------------------------------------- | :-------------------------------------------------------------------- | :------------------------------------------------ | :----: |
| `linkup`  | **新增**：AI Agent 事实溯源检索（公开免费额度约 4,000 次，支持日期区间） | `freshness`, `includeDomains`, `excludeDomains`                       | 事实核验、新闻时效、`Exa`/`Tavily` 停用后主力补位 | 待实测 |
| `bocha`   | 中文网页/新闻搜索（国内直连低延迟，新用户送测试额度）                    | `freshness`                                                           | 中文工程排错、中文实时资讯主力                    | 待实测 |
| `serper`  | Google SERP API（一次性送 2,500 次免绑卡，约 $0.3–$1/千次）              | `language`, `region`, `freshness`, `includeDomains`, `excludeDomains` | 精准报错栈、StackOverflow/官方中文文档            | 待实测 |
| `brave`   | 独立索引（每月赠送 $5 免费额度，约 1k–2k 次）                            | `language`, `region`, `freshness`                                     | 英文文档、独立索引多样性、实时搜索                | 待实测 |
| `zhipu`   | 智谱 Web Search（¥0.01–¥0.03/次，Coding 套餐常附带额度）                 | `freshness`                                                           | 中文实时资讯与开发知识                            | 待实测 |
| `metaso`  | 秘塔中文搜索（注册送 5,000 积分）                                        | 无过滤器                                                              | 中文技术文档与百科解析                            | 待实测 |
| `searxng` | **新增**：自托管/自定义 SearXNG JSON 元搜索（需在后台配置 `baseUrl`）    | `language`, `freshness`, `includeDomains`, `excludeDomains`           | 零第三方按次计费的全面过滤器自建补位              | 待实测 |

---

## 三、分渠道深度画像与避坑指南

### 1. Keenable (`keenable`)

- **优势**：实测所有渠道中速度最快（均耗时 357–427 ms，P95 < 590 ms）；在 GitHub Issue/PR、源码路径（如 `vitejs/vite/docs/guide/migration.md`、`pnpm` 签名校验 Issue）以及 React/Node/PostgreSQL 官方文档上命中率极高；免费公共端点开箱即用。
- **短板**：不支持任何结构化过滤器（`freshness`、`includeDomains`、`language` 均不支持），无 `publishedAt` 字段；偶尔会返回较长单条摘要（最高实测 12,536 字符，现已通过 `normalizer.ts` 默认 1,200 字符上限控制）。
- **建议**：在通用开发查询中应设为高优先级主渠道（如 `priority=90, weight=2`），在传入 `freshness`/`includeDomains` 时由路由自动跳过。

### 2. Exa (`exa`)

- **优势**：官方文档准确率全库第一（稳定命中 `vite.dev`、`react.dev`、`postgresql.org`、`fastapi.tiangolo.com`、`ts.sdk.modelcontextprotocol.io`、`sqlite.org`）；唯一支持 `academic_search`；**实效性校验能力最强**（`freshness` 查询下 `publishedAt` 覆盖完整，中文当日早报实测 5/5 为当日新闻）。
- **短板**：延迟波动大（R1 P95 达 6,255 ms），容易触发 `auto` 软超时；未限制时单条摘要高达 17,624 字符（已通过 `exa.ts` highlights 预算 + `normalizer.ts` 上限修复）；自身摘要页 `exa.ai/library/...` 偶发出现在结果首位但不可被 `fetch_url` 直接抓取（429）。
- **建议**：配置较高权重（`priority=100, weight=2`），作为高质量语义/官方/学术/实时校验主力。

### 3. Tavily (`tavily`)

- **优势**：延迟中等、稳定性 100%、摘要长度本身非常克制（~1,100 字符）；唯一原生声明 `news_search`；支持 `freshness`、`includeDomains`、`excludeDomains`（合规率 100%）。
- **短板**：在通用开发查询中更容易把 AI 生成的 SEO 站点（如 `nexgismo.com`、`ubos.tech`、`bfzli.com`）或跑偏博客（如 Hono 报错返回 `laracasts.com`）排在 Top-1；`topic="general"` 时常不返回 `publishedAt` 且可能混入早年重抓页面；中文实时新闻偏慢或倾向返回英文媒体。
- **建议**：权重设为 `1`（`priority=100, weight=1`）配合加权 RRF 与单域名上限，作为广度补位与 `news` 通道，不建议单独主导日常代码排错 Top-1。

### 4. AnySearch (`anysearch`)

- **优势**：Token 极省（5 条约 618–697 tok）；唯一声明支持 `language` 与 `region` 过滤器；中文开发场景（如腾讯云、掘金、知乎、Vue/pnpm 中文社区）与 StackOverflow 覆盖较好。
- **短板**：单条摘要仅 127–139 字符，信息量偏少，难以一跳完成复杂代码修改；P95 延迟较高（3.4–6.6 s）；双引号精确短语查询召回偏少（实测 1 条）。
- **建议**：作为中文与多源补充（`priority=115, weight=1`），由路由软性调度而非硬性淘汰其他渠道。

### 5. Parallel (`parallel`)

- **优势**：第 2 轮并入 `parallel` 策略后表现为多源官方/文档补位稳定，与 `exa + tavily` 协同提升了 `react.dev`、`postgresql.org` 排位。
- **短板**：不支持结构化过滤器；无裁剪时多段 `excerpts` 拼接偏长（适配器已加 `2,000` 字符保护）。
- **建议**：设为 `priority=110, weight=1`，在无过滤的 `parallel`/`auto` 扩展中作为辅助源。

### 6. DuckDuckGo (`duckduckgo`)

- **优势**：完全零配置免 Key，本地 HTML 解析。
- **短板**：复杂报错栈或带特殊符号查询易触发反爬 HTTP 202/403 导致整路失败（R1 失败率 4/10）；不支持 `language` 与高可靠 `freshness`。
- **建议**：保持 `priority=900` 仅作全部主渠道失败时的最后兜底。

---

## 四、场景化路由与参数选型矩阵

| 使用场景                         | 推荐后台配置 / 策略                                           | 推荐请求参数                                                  | 说明与预期收益                                                                                |
| :------------------------------- | :------------------------------------------------------------ | :------------------------------------------------------------ | :-------------------------------------------------------------------------------------------- |
| **日常应用开发默认**             | `keenable`(p=90,w=2) + `exa`(p=100,w=2) + `tavily`(p=100,w=1) | `strategy: "auto"`, `maxResults: 5`                           | 兼顾 `keenable` 的 ~400ms 极速与 `exa` 的官方文档精准度，默认 Token 从 1.2 万降至 ~2,500 以内 |
| **复杂排错 / 多视角调研**        | 同上，或启用 `parallel`                                       | `strategy: "parallel"`, `maxResults: 5–8`                     | 实测比原 2.5s `auto` 更稳且去重提升官方排名                                                   |
| **精确版本 Issue / GitHub 源码** | 优先 `keenable` 或 `exa`                                      | `includeDomains: ["github.com"]`                              | `includeDomains` 过滤自动走 `exa + tavily`，或用 `single: "keenable"` 极速直查                |
| **中文技术文档与报错**           | 建议后续启用 `bocha` / `metaso`；当前使用软性 `language`      | `language: "zh"`, `strategy: "auto"`                          | 路由软化 `language` 后不会再抛弃 `keenable`/`exa`，也不会与 `freshness` 冲突报错 400          |
| **实时资讯 / CVE / 新版本动态**  | `exa` + `tavily` 协同                                         | `intent: "news"`（或 `general`）+ `freshness: "week"`/`"day"` | `ranking.ts` 后置时效校准会压低无日期与过期页面，`exa` 补足当日中文新闻与日期                 |
| **学术 / 算法原理**              | `exa`                                                         | `intent: "academic"`, `maxResults: 5`                         | 直接检索研究论文与 DOI                                                                        |
| **Deep Read 网页阅读**           | `fetch_url` / `fetch_many`                                    | `maxCharacters: 6000–8000`                                    | GitHub `/blob/` 自动直取 raw Markdown；VitePress/MkDocs 代码块与标题提取已增强                |

---

## 五、渠道开发与实战使用经验、教训与注意点

### 5.1 适配器开发经验与避坑清单

1. **`includeContent` 必须端到端核对上游请求参数**：[tavily.ts](../apps/server/src/providers/adapters/tavily.ts) 曾出现解析阶段读取 `r.raw_content` 但请求体漏传 `include_raw_content` 的死代码，导致 `includeContent=true` 对 Tavily 毫无效果。新增或修改适配器必须用单测断言发出的 JSON 请求体字段。
2. **多域名过滤语义陷阱（`AND` vs `OR`）**：SERP 类渠道（如 [duckduckgo.ts](../apps/server/src/providers/adapters/duckduckgo.ts)）直接拼接 `site:a site:b` 会变成 `AND` 逻辑而恒返回 0 条，必须改为 `(site:a OR site:b)`。
3. **Snippet 长度需“适配器预算 + 归一化兜底”双重防护**：Exa 未限制 `maxCharacters` 时单条 snippet 可达 17,624 字符（单次 5 条 >10k tokens），Keenable 最高达 12,536 字符，Parallel 拼接全部 `excerpts` 也易膨胀。因此在适配器侧收紧参数（如 Exa `numSentences: 3, highlightsPerUrl: 1`），同时在 [normalizer.ts](../apps/server/src/core/normalizer.ts) 统一执行 `DEFAULT_SNIPPET_MAX_CHARS = 1_200` 词边界截断。
4. **严格声明能力，避免误导路由**：仅声明上游真实可稳定工作的过滤器和意图。例如 `anysearch` 遇到复杂双引号+负向错误码查询会返回 0 条且耗时 4.4s；`tavily` 会忽略 `-term` 负向词并返回被排除仓库（实测 `-mygo-cloudmusic` 仍返回 3 条 `mygo-cloudmusic`）。
5. **Node 24 SSRF 与压缩响应细节**：[ssrf.ts](../apps/server/src/security/ssrf.ts) 自定义 `lookup` 必须在 `opts.all` 为真时返回数组 `[{ address, family }]`；启用 `Accept-Encoding: gzip, deflate, br` 时务必用 `maxOutputLength` 防止压缩炸弹并在异常格式时安全回退原文。

### 5.2 路由、融合与缓存使用教训

1. **不要让所有主力渠道同 `priority=100, weight=1`**：否则路由只按数据库插入顺序（`tavily -> exa`）截断前 2 个，导致 357–427ms 的 `keenable` 在 `auto` / `parallel` 中长期被“饿死”。建议显式拉开梯度（如 `keenable: p=90, w=2`，`exa: p=100, w=2`，`tavily: p=100, w=1`），并在 [ranking.ts](../apps/server/src/core/ranking.ts) 用 `weight` 参与加权 RRF。
2. **Hedged `auto` 软超时与 Abort 记账**：旧版 `2,500ms` 软超时在 `exa` 稍慢时把 `auto` 拖成比 `parallel` 更慢，且被 abort 的请求不记入 `attempts[]`。收紧至 `1,400ms` 并记录 `status: "skipped", errorCode: "timeout"`（不计入熔断失败）才能兼顾延迟与可观测性。
3. **硬过滤与软偏好必须分离**：将 `language` / `region` 当作硬交集门槛会导致 `language="zh" + freshness="month"` 直接 400 报错（因为支持 `language` 的 `anysearch` 不支持 `freshness`）。应在路由器中对 `auto`/`parallel` 软化 `language`/`region`（优先排序支持者，对不支持者剥离该字段后保留执行）。
4. **实时搜索需要后置日期校准与 `news` 多源协同**：`tavily` 在 `topic="general"` 时常返回无 `publishedAt` 的 2022/2023/2025 旧文，而 `exa` 返回完整日期与当日中文快讯。传入 `freshness` 后必须在融合阶段对过期与无日期结果降权；`intent="news"` 在 `auto`/`parallel` 下应允许带 `freshness` 的 `web_search` 渠道（如 `exa`）协同补位。
5. **无损合并 + 内联操作符提取 + 子集缓存复用**：RRF 合并同 URL 时不可整对象覆盖丢失 `publishedAt`/`content`；应识别 Agent 真实常用的内联 `site:` / `-site:` / `-term` 操作符（但不误伤 `-460` 这类负向错误码）；缓存键应剥离 `maxResults`，让 `maxResults=5` 命中后可被 `maxResults=3` 直接切片复用。

### 5.3 MCP 与 `fetch_url` 实战注意点

1. **MCP 默认体量控制**：Agent 只传 `{ query }` 时，旧版默认 `maxResults=10` + 完整 `attempts` 单次消耗 1.15 万–1.25 万 tokens；将 MCP 默认 `maxResults` 降至 `5` 并默认省略 `attempts` 与 `normalizedUrl`（通过 `verbose: true` 按需开启），可大幅延长长会话可用上下文。
2. **GitHub `/blob/` 与文档站抓取特征**：从 OpenCode / Antigravity 真实会话可见，Agent 高频直接拉取 `llms.txt` 与 `raw.githubusercontent.com`。对 `github.com/.../blob/...` 自动走 `raw.githubusercontent.com` 快速通道可避免 HTML 包裹丢失代码块；对文档站需补齐 `<h1>` / `og:title` 标题兜底与 VitePress 零宽锚点清理。
3. **反爬站点预期管理**：StackOverflow (`403`)、CSDN (`521`)、Exa 自有聚合页 (`429`) 在直接 HTTP 抓取时仍可能被拦截，生产环境建议结合 `includeContent=true` 或配置备用 Extract/Reader 通道。

---

## 六、真实 Agent Harness 会话案例提取、分类与优化总结

为避免“拍脑袋造测试题”，SearchHub 提供了基于真实 Agent 会话历史（Antigravity `transcript.jsonl`、OpenCode `opencode.db`、以及本地 `data/searchhub.db`）的自动化案例提取与分析链路：

### 6.1 真实会话统计与两类测试集（提取自 63 条有效检索、去重 57 条）

使用 [extract-benchmark-cases.ts](../scripts/extract-benchmark-cases.ts) 扫描本地 Antigravity 历史会话（18 条真实检索）、OpenCode 会话库（6 条）及 SearchHub 基准前日志（39 条），得到真实 Agent 查询习惯画像：

- **查询语法特征**：平均长度 `55` 字符；**`14%` 含精确引号 `"..."`**、**`14%` 含中文**、**`11%` 含年份词（2024–2026）**、**`5%` 含布尔 `OR`**、**`2%` 含内联 `site:`**、**`2%` 含负向排除 `-term`**。
- **第一类：大多数相似问题的搜索（高频查询模式）**
  1. **框架 / 基础设施官方文档与最佳实践**（`22` 次，**`34.9%`**）：如 `Next.js 15 App Router migration breaking changes`、`React 19 upgrade guide`。
  2. **GitHub 仓库 / 开源生态与源码定位**（`19` 次，**`30.2%`**）：如 `github.com/egoist/mygo latest release changelog 2026`、`github "mygo" "android" app "egoist/mygo" -mygo-cloudmusic`。
  3. **精确符号 / 引号短语 / 错误码排查**（`12` 次，**`19.0%`**）：如 `OpenCode "You've used today's free messages" free model daily limit`、`"/api/radio/like" eapi weapi 301 -460 NeteaseCloudMusicApi`。
  4. **中英混合技术与国内生态 API**（`9` 次，**`14.3%`**）：如 `微信支付 V3 API 签名验证 Node.js 实现`、`网易云音乐 扫码登录 unikey type 1 3 多端互踢 顶号`。
  5. **版本演进与时效性动态**（`8` 次，**`12.7%`**）：如 `Python 3.14 release date and new features`、`best open source Android music player 2026 Kotlin Compose Media3 lightweight GitHub`。
- **第二类：有价值/复杂问题的搜索（同一问题重复多次检索，共提炼 9 组写入 [benchmark-cases.json](./benchmark-cases.json)）**
  - 代表案例包括：`React 19` 架构演进（5 次改写）、Android 开源音乐播放器选型（5 次改写）、`rinchao0721/Melodia` 仓库定位（`site:` + 特征词 2 次改写）、网易云多端互踢与接口协议（2 次改写）、`PostgreSQL` 慢查询优化（失败重试 3 次）、`Next.js 15` 缓存迁移（2 次改写）、OpenCode 免费额度报错（2 次改写）、`egoist/mygo -mygo-cloudmusic` 精确排歧（2 次改写）。

### 6.2 真实 Harness 查询线上实测暴露的新问题与对应优化

对提取出的 10 条代表性真实 harness 查询进行线上实测（线上 SearchHub MCP 实例）后发现：

1. **`site:github.com/rinchao0721/Melodia` 导致 `tavily` 直接报错失败**：内联 `site:domain/path` 占满查询词时 Tavily 上游失败 -> **优化**：[normalizer.ts](../apps/server/src/core/normalizer.ts) 新增 `parseInlineQueryOperators`，自动拆出 `includeDomains: ["github.com"]` 与 `cleanedQuery: "rinchao0721/Melodia"` 喂给支持的渠道。
2. **`github "mygo" "android" app "egoist/mygo" -mygo-cloudmusic` 中 `tavily`/`auto` 忽略负向词**：`exa` (4,598ms) 与 `keenable` (364ms) 均 100% 排除了 `mygo-cloudmusic`，但 `auto` 在 1.4s 软超时中止 `exa` 后，仅剩的 `tavily` 前 3 条全部是 `mygo-cloudmusic` -> **优化**：`parseInlineQueryOperators` 提取 `-mygo-cloudmusic`（同时安全跳过 `-460` 等数字错误码），通过 `filterNegativeTerms` 在路由层强制过滤违规结果并允许降级至 `keenable`/`exa`。
3. **`"/api/radio/like" eapi weapi 301 -460 NeteaseCloudMusicApi` 导致 `anysearch` 返回 0 条（4,425ms）**：多引号+布尔表达对部分引擎过严 -> **优化**：[router.ts](../apps/server/src/router/router.ts) 新增 `relaxBooleanQuery` 零结果弛豫回退（当未发生系统级故障但结果为空且原查询含引号/`OR` 时，去掉引号和 `OR` 自动补查一次）。

### 6.3 案例提取与回归命令

```bash
# 从本地 SearchHub SQLite + Antigravity + OpenCode 会话提取并更新案例库
pnpm exec tsx scripts/extract-benchmark-cases.ts \
  --transcripts ~/.gemini/antigravity-cli/brain \
  --opencode-db ~/.local/share/opencode/opencode.db \
  --db ./data/searchhub.db \
  --out ./docs/benchmark-cases.json \
  --merge --markdown

# 也可通过 mise 快捷提取本地日志
mise run bench:extract

# 使用真实提取的语料库执行线上对比基准
pnpm exec tsx scripts/test-search-real.ts --cases docs/benchmark-cases.json
```

---

## 七、质量基线与回归变更日志（Changelog）

### 2026-12-07 — 协商 Markdown 的质量判断与 HTML 回退

以 `3b77608` 为基线，在同一台机器上匿名读取公开 URL。每格依次记录返回表示、正文字符数和实际 HTTP 请求数，请求数包括重定向。对比两种 Accept 时，仅调整 `text/markdown` 请求项。

| 页面                                   | 基线默认 Accept       | 基线 HTML Accept   | 改动后默认 Accept     |
| :------------------------------------- | :-------------------- | :----------------- | :-------------------- |
| `react.dev/learn`                      | MDX，15,888，1 次     | HTML，16,147，1 次 | HTML，16,147，2 次    |
| `hono.dev/docs/api/routing`            | Markdown，6,581，1 次 | HTML，5,401，1 次  | Markdown，6,581，1 次 |
| `vite.dev/guide/`                      | HTML，10,607，1 次    | HTML，10,607，1 次 | HTML，10,607，1 次    |
| `tailwindcss.com/docs/installation`    | HTML，2,567，2 次     | HTML，2,567，2 次  | HTML，2,567，2 次     |
| `docs.astro.build/en/getting-started/` | HTML，2,145，1 次     | HTML，2,145，1 次  | HTML，2,145，1 次     |
| `svelte.dev/docs/svelte/overview`      | HTML，1,155，1 次     | HTML，1,155，1 次  | HTML，1,155，1 次     |

- **官方文档可读性**：React 恢复 `Quick Start – React` 标题，行首 JSX 标签从 26 处降为 0，12 个标题均无 MDX 注释。选中的正文与单独请求 HTML 时逐字节一致。其余五站正文 SHA-256 与默认基线一致。Drizzle Overview、Hono `llms.txt`、GitHub raw Migration、arXiv HTML 和摘要也与基线逐字节一致，分别为 5,683 / 5,925 / 8,006 / 53,068 / 1,788 字符。
- **开销与边界**：6 站中有 2 站协商为 Markdown 或 MDX，只有 React 触发回退。单次样本中 React 默认基线为 81 ms，回退后为 431 ms，正文按 chars/3.5 从约 4,539 增至 4,613 token。带 JSX 示例或 frontmatter 的普通教程可能触发一次额外请求。请求和 DNS 等待共享一个超时预算，同步 HTML 转换仍受既有 2 MiB 输入限制。回退失败时保留原文并记录原因。本轮仅验证公开页面读取。

<details>
<summary>复测命令</summary>

在已安装依赖的仓库根目录运行。输出字段包括正文 SHA-256 和含重定向的请求数。

```bash
node --import tsx --input-type=module <<'JS'
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import https from "node:https";

const request = https.request;
let requests = 0;
let preferHtml = false;
https.request = (url, options, callback) => {
  requests++;
  if (preferHtml) {
    const { Accept, ...headers } = options.headers;
    options = { ...options, headers: { ...headers, Accept: Accept.replace("text/markdown,", "") } };
  }
  return request(url, options, callback);
};
syncBuiltinESMExports();

const baseline = "./apps/server/src/security/.baseline-" + randomUUID() + ".ts";
writeFileSync(baseline, execFileSync("git", ["show", "3b77608:apps/server/src/security/ssrf.ts"]));
try {
  const { fetchPublicText: before } = await import(baseline);
  const { fetchPublicText: after } = await import("./apps/server/src/security/ssrf.ts");
  for (const url of [
    "https://react.dev/learn",
    "https://hono.dev/docs/api/routing",
    "https://vite.dev/guide/",
    "https://tailwindcss.com/docs/installation",
    "https://docs.astro.build/en/getting-started/",
    "https://svelte.dev/docs/svelte/overview"
  ]) {
    for (const [mode, fetcher] of [["before", before], ["before-html", before], ["after", after]]) {
      preferHtml = mode === "before-html";
      requests = 0;
      const page = await fetcher(url, { timeoutMs: 12_000 });
      console.log({
        url, mode, requests, kind: page.kind, title: page.title, chars: page.content.length,
        sha256: createHash("sha256").update(page.content).digest("hex")
      });
    }
  }
} finally {
  unlinkSync(baseline);
}
JS
```

</details>

### 2026-12-07 — 严格时效下按可用结果继续兜底

- **固定样例**：两家主渠道各返回一条十天前的结果，第三家兼容渠道返回当天结果。旧版 `auto` 在过滤前计满 `minResults=1`，尝试两家渠道后返回 0 条。修复后 `auto`、`parallel` 和 `fallback` 均继续尝试第三家，并返回符合时效条件的 1 条结果。
- **验收范围**：仅在启用严格时效筛选时按最终融合可保留的去重结果计数。沿用单请求时限、现有对无日期结果的标记和非严格筛选策略。本轮使用离线供应商样例，线上延迟、token、官方文档召回和中文搜索基线仍沿用上一轮。

### 2026-12-07 — 按需大纲与章节定位

- **公开 URL 单轮实测**：arXiv `1706.03762v7` 的 53,068 字符正文返回 30 个标题，序列化大纲 1,703 字符。第二次按大纲返回的偏移直接命中 `6.2 Model Variations` 和 Table 3，8,000 字符正文来自缓存。两次序列化结果共 10,301 字符（按 chars/3.5 约 2,943 token），首次抓取 649 ms，缓存续读低于 1 ms。Drizzle Overview 和 Hono AWS Lambda 页面分别得到 6 个和 9 个标题。Hono 当前文档中的 `Access RequestContext` 章节示例使用 `c.env.event.requestContext`，调研中的 `getRequestContext` 字符串已从此样例的验收条件移除。
- **契约与边界**：REST 和 MCP 单页抓取支持 `headingsOnly`，按最终 Markdown 的 UTF-16 偏移续读；大纲最多 50 条、序列化上限 4,000 字符。批量抓取的 `maxTotalCharacters` 约束正文合计，低预算也遵守上限。固定样例覆盖围栏代码块、中文和 emoji 偏移，以及超过 500,000 的续读位置。未做搜索任务级 A/B 或延迟分位数评估。

### 2026-12-07 — GitHub Issue/PR 匿名阅读

- **公开 URL 单轮实测**：Next.js PR #72905 保留 `Use side_effect flag instead of depending as a strong dependency`，从 1,504 字符空壳变为 1,164 字符 Markdown（约 333 token，耗时 1,055 ms）。Node.js #53692 经 `/issues/` 链接实际指向已合并的 PR，正文和普通评论共 2,437 字符（约 696 token，947 ms），原 HTML 提取为 55,527 字符。Hono raw Migration 仍为 8,006 字符（236 ms）。字符和延迟均为单次采样。
- **取舍**：匿名 API 走现有安全传输。有评论时取最多一页、每页 8 条，按 6,000 字符预算优先保留正文，省略内容时报告质量提示。[GitHub 匿名主限额](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)为每个出口 IP 每小时 60 次请求。评论接口限流时仍返回已取得的正文。固定样例验证 403 / 429 与 `retryAfterSec`，公开样例未触发限流。本轮没有对搜索排名、时效或过滤器开展新评测。

### 2026-12-07 — 网页抓取类型与失败诊断

- **匿名公开 URL 单轮实测**：arXiv PDF `2604.10739v1`（原先返回 512,506 字符乱码）与 `1706.03762v7`（原先触发 2 MiB 上限）均在响应头阶段拒绝，分别耗时 114 / 107 ms。诊断对象均为 387 字节，各包含保留论文版本号的 HTML 和摘要候选。耗时含网络请求，单轮数据仅作基线。
- **正文回归**：Drizzle Overview 5,683 字符、Hono `llms.txt` 5,925 字符、GitHub raw Migration 8,006 字符、arXiv HTML 53,068 字符和摘要 1,788 字符，均与调研基线长度一致且无提取告警。Next.js PR #72905 提取 1,504 字符并报告 `thin_extraction`（约 270 KB 解压后的 HTML）。低提取比例仅作提示，长时间线噪音仍需站点级回归。
- **边界与契约**：REST 通过 `error.details` 返回诊断，MCP 在单页错误或批量逐页错误中返回同一组字段。网页抓取的 2 MiB 上限同时约束传输和解压后的正文。固定样例覆盖误标 PDF/HTML、GitHub raw、大小限制和重定向验证。本轮范围为网页阅读，搜索排名、中文搜索、时效和过滤器沿用既有基线。

### 2026-12-05 (B) — 渠道目录精简调优与高性价比补位（16 → 13 渠道）

- **精简低性价比/冗余渠道（5 个）**：移除 `serpapi`（与 `serper` 重叠且更贵）、`kagi`（无长期免费额度）、`perplexity`（重合成非原始检索）、`firecrawl` / `jina`（搜索非核心优势，正文抓取代由内置 SSRF Readability+Turndown 承担）。
- **新增高价值补位渠道（2 个）**：
  1. [linkup.ts](../apps/server/src/providers/adapters/linkup.ts)（`linkup`）：支持 `freshness`（映射 `fromDate`/`toDate`）、`includeDomains`/`excludeDomains` 与 `news_search`，免费额度高、适合替代停用的 `exa`/`tavily` 承担时效与事实溯源。
  2. [searxng.ts](../apps/server/src/providers/adapters/searxng.ts)（`searxng`）：支持 `format=json` 元搜索，覆盖 `language`/`freshness`/`includeDomains`/`excludeDomains` 与 `news`/`academic`，配置自建实例 `baseUrl` 即可零按次费用补齐完整过滤器。
- **优先级与权重分层（[container.ts](../apps/server/src/app/container.ts) & `data/searchhub.db`）**：`keenable`(p=90,w=2) → `parallel`(p=95,w=2) → `exa`/`linkup`(p=100,w=2)、`tavily`(p=100,w=1) → `bocha`/`brave`/`serper`(p=105,w=2) → `zhipu`(p=110,w=1) → `metaso`/`searxng`(p=115,w=1) → `anysearch`(p=120,w=1) → `duckduckgo`(p=900,w=1)。

### 2026-12-05 — 失败诊断透明化、过滤降级与 Fetch 分页/元信息增强

- **触发场景**：模拟停用主力付费渠道（`exa` / `tavily`）并传 `intent="news"` + `freshness="month"` 时，发现路由因 `freshness` 硬过滤淘汰无过滤器的免费渠道（`keenable` / `anysearch` / `parallel`）且全败时丢弃 `attempts` 诊断信息，`get_provider_status` 携带全量 `metadata` 过重，且 `fetch_url`/`fetch_many` 缺少 `offset` 分页与 `publishedAt`。
- **已合入优化**：
  1. [router.ts](../apps/server/src/router/router.ts) 与 [search-service.ts](../apps/server/src/app/search-service.ts)：`RouterError` 附带 `attempts`、`skippedByFilters` 与 `hint`（并写入 `search_logs.attemptsJson`）；非 `strictFilters` 下在所有 `freshness` 渠道不可用或全败时自动降级到无 `freshness` 渠道执行，并在响应 `ignoredFilters` 中显式声明。
  2. [search-service.ts](../apps/server/src/app/search-service.ts) 与 [mcp/server.ts](../apps/server/src/mcp/server.ts)：精简 `get_provider_status`（移除重复 `metadata`，新增 `summary.usable`/`unusable` 与逐渠道 `usable`/`reason`）；MCP 工具错误返回结构化 `attempts`/`errorCode`/`hint` 并补充通用失败/过滤/分页说明。
  3. [ssrf.ts](../apps/server/src/security/ssrf.ts) 与 [core/types.ts](../apps/server/src/core/types.ts)：新增 `FetchError`（区分 `timeout`/`dns_error`/`tls_error`/`http_error`/`ssrf_blocked` 等），支持 `offset`/`totalLength`/`nextOffset` 分页与全文缓存复用，提取网页 `publishedAt` 并清理无 `alt` 图片占位噪音，`fetch_many` 上限放宽至 10（并发上限 5）。
  4. [circuit.ts](../apps/server/src/router/circuit.ts)、[router.ts](../apps/server/src/router/router.ts) 与 [mcp/server.ts](../apps/server/src/mcp/server.ts)（基于真实 `flash` 子 Agent 禁用 `exa`/`tavily` 复测发现）：将 `freshness` 降级改为按 `autoMaxProviders`/`parallelMaxProviders` 并发融合（一次同时带上 `keenable + parallel`）；为 `credentialMode: "optional"` 的匿名调用增加 `quota_exhausted`（5 分钟直接冷却）与连续 `rate_limited` 熔断；`get_provider_status` 进一步移除 `capabilities`/`supportedFilters` 减少 ~70% Token；MCP `search_web` 新增可选 `maxSnippetChars`、`search_many` 默认启用 `maxSnippetChars=500` 防止批量查询响应膨胀。

### 2026-12-02 (B) — 真实 Agent Harness 会话提取、双桶分类与内联操作符优化

- **提取语料**：扫描 Antigravity（18 条）、OpenCode（6 条）、SearchHub SQLite（39 条）共 63 条真实历史检索，生成可复用基准语料 [benchmark-cases.json](./benchmark-cases.json)（5 类高频模式 + 9 组重复/改写检索案例），新增 `mise run bench:extract` 与 `test-search-real.ts --cases`。
- **真实 Harness 实测发现与代码修复**：
  1. [normalizer.ts](../apps/server/src/core/normalizer.ts) 新增 `parseInlineQueryOperators`（解析 `site:` / `-site:` / `-term`，安全忽略 `-460` 数字错误码）、`relaxBooleanQuery` 与 `filterNegativeTerms`。
  2. [router.ts](../apps/server/src/router/router.ts) 集成内联域名映射（修复 `tavily` 在 `site:github.com/owner/repo` 失败）、负向词强过滤（修复 `tavily` 忽略 `-mygo-cloudmusic`）、精确单域免受 `maxPerDomain=2` 限制，以及布尔查询空结果弛豫回退。

### 2026-12-02 (A) — 初始 5 轮在线评测 + 全量核心优化落地

- **基线实测结论**（优化前线上 SearchHub MCP 实例 `https://search.example.com/mcp`）：
  - Round 1（10 开发者查询 × 7 模式）：`auto` 均耗时 `1,269 ms`（P95 `2,501 ms`），`parallel` 均耗时 `880 ms`（P95 `1,207 ms`），`keenable` `357 ms`（P95 `559 ms`）；`exa` 单次 5 条平均 `~7,626 tok`。
  - Round 2–5（8 通用开发 + 5 实时 + 边界/过滤 + 7 网页抓取）：默认 `maxResults=10` 单次高达 `11,455–12,470 tok`；`general + freshness` 出现 2022/2023/2025 过期内容泄漏；`language + freshness` 报错 400；DuckDuckGo 多 `includeDomains` 返回 0 条；Tavily `includeContent=true` 失效；`fetch_url` 在 `hono.dev` 丢失 title、GitHub `/blob/` 丢失代码块、SO/CSDN/Exa 遇 403/521/429。
- **已合入的代码修复**（待发布到线上后重跑回归验证）：
  1. [normalizer.ts](../apps/server/src/core/normalizer.ts)：默认 `snippet` 上限 `1,200` 字符词边界截断；`www.` / 非根末尾 `/` / GitHub raw URL 规范化去重；无损元数据合并。
  2. [ranking.ts](../apps/server/src/core/ranking.ts)：支持 `weight` 加权 RRF、保留合并后的 `publishedAt`/`content`、增加 `freshness` 时效后置校准及 `maxPerDomain=2` 多样性控制。
  3. [router.ts](../apps/server/src/router/router.ts)：`autoSoftTimeoutMs` 调整为 `1,400 ms` 并记录被 abort 的 attempt；`language`/`region` 转为软性偏好过滤；`intent=news` 允许具备 `freshness` 的 `web_search` 渠道协同；缓存键剥离 `maxResults` 支持子集切片复用。
  4. [tavily.ts](../apps/server/src/providers/adapters/tavily.ts)、[exa.ts](../apps/server/src/providers/adapters/exa.ts)、[duckduckgo.ts](../apps/server/src/providers/adapters/duckduckgo.ts)、[parallel.ts](../apps/server/src/providers/adapters/parallel.ts)：修复 `include_raw_content`、收紧 Exa highlights、修复 DDG `(site:a OR site:b)`、限制 Parallel excerpt 长度。
  5. [ssrf.ts](../apps/server/src/security/ssrf.ts)：支持 `gzip`/`deflate`/`br` 解压、浏览器头、GitHub `/blob/` 直取 raw Markdown、`h1`/`og:title` 标题兜底、VitePress 零宽锚点清理与 MkDocs 代码块语言保留。
  6. [mcp/server.ts](../apps/server/src/mcp/server.ts)：MCP `search_web`/`search_many` 默认返回 `5` 条且默认精简 `attempts`/`normalizedUrl`（可通过 `verbose: true` 恢复），并为 `search_many` 补全全部过滤参数。
- **下次回归目标**（上线新版后用 `eval-mcp.ts` & `eval-mcp-rounds2-5.ts` 复测并更新上表）：
  - 默认 `search_web` Token `<= 2,500 tok`；`auto` P95 `<= 1,500 ms`；`freshness` 过期页 Top-3 泄漏率为 `0%`；`language + freshness` 成功率 `100%`。

### 2026-12-12 · 并发、缓存和批量预算

- 离线边界样例为 5 组 × 20 条长中文摘要。原 8,000 字符预算可产生 12,300 字符，新分配按组共享上限并计入省略号。字符数不等于模型 Token 数。
- 缓存命中保留来源和部分成功状态，本次 attempts 为空。计算上游调用和延迟时应分开统计冷、热缓存。主动取消不作为上游失败。
- 额度窗口跨重启恢复，凭据按 UTC 自然日和月计数。单进程部署，多个实例不能共享内存中的并发与额度决策。
- 本轮为离线回归，未重新测量线上延迟、官方命中、Issue 定位、中文质量、日期准确率、过滤合规和渠道稳定性，不据此改变渠道权重。

### 2026-12-12 · 选择性读取

- 离线样例中，定位两次出现的 A.B 并限制每次只返回一处，首轮可只返回 3 个正文字符，按原始偏移 12 继续，不会匹配 axb。返回体仍包含元数据。
- 搜索快照保存当时已有的正文，默认摘要搜索缺少正文时按需抓取。缓存合并仅适用于同一页面，不能把合并请求算成独立上游访问。其余线上质量维度沿用上轮基线。

### 2026-12-12 · PDF 和 HTML 提取

- 本地生成的文本 PDF 覆盖页码选择、20 页上限、500,000 字符上限、取消和错误处理。一次串行测试 6 项通过，整组用时 2.33 秒，数据仅代表本机测试耗时。
- 文档页主区域保留更多代码块或表格时优先采用该区域。薄页面可选外部提取或浏览器渲染。仅测试模拟返回，不推断真实站点可用率、延迟和 Token 变化。检索渠道质量维度和权重未变。

### 2026-12-12 · 真实语料基线与渠道对比

以 `93d8afd` 为基线，在独立数据库副本上禁用搜索缓存，执行 `scripts/test-search-real.ts --cases docs/benchmark-cases.json`。每种策略各跑 9 个查询，限制 5 条结果，不含正文。脚本中的 `parallel(all)` 实际仅请求 Tavily 和 Exa。

| 策略              | 平均 ms | P95 ms | 平均结果数 | 平均独立域名数 | 估算 Token | 请求失败 |
| ----------------- | ------: | -----: | ---------: | -------------: | ---------: | -------: |
| Tavily            |    1129 |   1588 |          5 |              3 |       1623 |      0/9 |
| Exa               |    1533 |   3356 |          5 |              3 |       1792 |      0/9 |
| Tavily + Exa 并行 |    1381 |   3264 |          5 |              3 |       1880 |      0/9 |
| 自动              |     355 |    543 |          5 |              3 |       1856 |      0/9 |

P95 在 9 条样本下等于最大值。Token 按结果 JSON 字符数除以 3.5 估算。成功包含部分成功，不能推断每个上游都成功。语料包含中文、GitHub 和官网检索，脚本没有标注答案，无法据此判断官方命中、Issue 召回、中文相关性、日期和过滤合规。未调整供应商权重。工作台的对比会实际消耗上游额度，比较耗时时需检查缓存标识。

### 2026-12-12 · GitHub 专用读取

- 仓库元数据与 README、目录、Release 和 Commit 使用公开 API。预览限制 8,000 字符，单次 API 响应上限 1 MiB。限流需遵循重试提示，普通 API 失败可回到原 HTML。
- 离线测试检查结构、截断和失败分类。该变更不改变 Issue/PR 专用路径，不外推线上延迟、召回、中文、日期或稳定性指标。

### 2026-12-12 · 开发者相关性排序与自动路由对照

**结论**：保持 `qualityRouting` 默认关闭。实际查询的目标域名前三命中数没有提高，等待更多证据增加了延迟。渠道优先级与权重保持不变。

- 离线：`pnpm exec tsx scripts/evaluate-relevance.ts`，12 个合成标注用例按序号轮换输入顺序，包含中文、报错、文档、版本和 Issue。输入顺序与重排后 Hit@1 为 0.333 → 1.000，Hit@3 为 0.833 → 1.000，MRR 为 0.593 → 1.000，nDCG@5 为 0.629 → 0.945，Official@3 为 0.583 → 1.000，重复率为 0.017 → 0。样例与规则一同设计，基线是固定输入顺序，不能代表线上 RRF 或真实召回。
- 线上：`pnpm exec tsx scripts/compare-routing.ts --live`，在隔离数据库副本上关闭搜索缓存，交替开关实验模式。排除将整个 github.com 当作目标域名的用例，余下 7 条各执行两次，取 5 条摘要。每组 7 次全部成功，均值每次 2 条尝试记录。关闭时平均 1,311 ms、P95 1,402 ms、约 1,807 Token。开启时平均 1,874 ms、P95 3,385 ms、约 1,704 Token。两组目标域名 Hit@3 均为 4/7。开启时 React 用例从未命中变为命中，SQLite 排错用例相反。中文网关比较和 Node.js 排错两组均命中目标域名。
- 域名命中只是来源信号，不保证答案准确。样本量小，P95 等于最大值。Token 按结果 JSON 字符数估算，尝试记录包含被取消的请求。本轮未覆盖线上 Issue 精确定位、时效及严格过滤，不能据此推断这些维度的变化。

### 2026-12-12 · 合并结果与定向阅读

- 批量检索按各查询名次轮流选取，合并同一 URL 的来源后截取数量，再分配摘要预算。按合并后顺序生成快照。小预算应同时检查查询覆盖与摘要字符总数。
- 章节和表格、代码块、链接的筛选发生在本地，找不到时返回空正文与提示，避免无关内容占据上下文。UTF-16 偏移以筛选后的文本为准。
- 本次为离线回归。未重新测量线上延迟、Token、官方命中、报错定位、中文、时效、过滤合规与稳定性，沿用上轮基线。
- 搜索和读取分别排队，相同的在途搜索共用上游请求。文档发现依次检查两个有大小限制的索引，最多返回 40 个同站链接。离线用例检查了版本优先、Markdown 链接和索引缺失。

### 2026-12-12 · 开发者查询排序回归

开启质量排序后，单独的错误码、带引号的错误原文、明确的 Issue 编号与版本号参与相关性判断。同标题的不同文档路径、语言与版本予以保留。官方域名不能独立证明目标版本匹配。

运行 `scripts/evaluate-relevance.ts`，12 个固定离线样例中，输入顺序与重排后的 Hit@1 分别为 0.333 和 1.000，MRR 为 0.593 和 1.000，nDCG@5 为 0.629 和 0.934，official@3 为 0.583 和 1.000，dup@5 为 0.017 和 0.000。对照组是原始输入顺序，数据不能说明相对上一版本的线上提升。本次未调整 Provider 权重。

### 2026-12-13 · 本地基线与网页质量诊断

- 只读分析 226 条历史请求，成功 209、部分成功 17，P50 980 ms、P95 1815 ms，缓存命中 1。按同一令牌五分钟窗口统计，完全重复 5 次、相邻查询词集 Jaccard 相似度至少 0.33 的改写 4 次。测试流量和匿名共用身份会影响结果。会话提取只在本机临时汇总，未上传历史原文。
- 用公开的 Node.js 24 DNS 和 Vue 3.5 中文侦听器问题逐次探测。AnySearch 返回 5/5 条，750/726 ms，结果 JSON 约 842/801 Token，前五条均未命中对应官方域名。DuckDuckGo 首次限流后停止。当前环境中 Tavily、Exa 凭据未通过本地解密验证，未产生有效上游样本。不可据此调整权重或推断长期稳定性。错误定位、时效和严格过滤未在线重测。
- 增加验证码、登录墙、付费墙、脚本空壳与模板正文识别。仅在已配置处理器时尝试恢复可读正文，不对访问限制页发起替代提取。此项采用离线 HTML 样例验证。

### 2026-12-13 · 定向阅读与补搜

- 默认开启 Auto 补搜。只在缺少开发者查询证据时尝试，最多两次，和旧的布尔放宽逻辑共用 1.8 秒预算。无可用渠道、全失败、限流或普通查询不应反复发送。用管理端质量诊断观察补搜率、尾延迟及重复查询变化。
- 文档来源标记只作为辅助判断。初版来源加权使 12 个离线样例 nDCG@5 从 0.934 降到 0.933，因此减小其影响，保留版本和原文证据的优先级。最终 Hit@1、MRR、official@3 均为 1.000，nDCG@5 为 0.934，dup@5 为 0。使用同一小样本调试，不能据此推断线上收益。
- 本地按问题提取中英文段落。用例覆盖标题、相邻代码、字符预算及缺失提示。未新增上游模型调用。线上时延、Token、官方文档、Issue、中文、时效、过滤与稳定性仍需更多真实请求验证。

### 2026-12-13 · 文档版本、GitHub 和缓存

- 文档索引区分 v3.1 与 v3.10，按解码路径和语言辅助排序。GitHub 对比、PR 文件及维护者回复使用有上限的公开视图。维护者优先只针对已取得的评论样本。
- 短期新闻、普通查询和不同文档采用独立有效期。条件请求只对同 URL 的直接读取启用。瞬时失败可返回标记的旧副本，显式刷新不降级。验证码等无效页面不复用。
- 验证采用本地模拟的版本、GitHub、304、重定向、过期和失败样例。未重新测量线上延迟、Token、官方文档与 Issue 命中、中文、时效、过滤或可用率。未修改渠道权重。

### 2026-12-13 · 提交前复验

- 修正质量路由与补搜分别计数的问题。首轮达到结果目标后，额外证据请求合计最多 2 次，共用 1800 ms。模拟上游忽略取消时，超时后仍保留首轮结果并丢弃迟到的结果。
- 长段落按命中位置返回原文摘录。相同开头、不同结论的段落分开保留。显式刷新收到 401、403、404、410 或 451 后删除旧正文。
- Chromium 实测工作台按默认字符数读取 example.com，得到一段匹配。短时模拟负载为 100 轮，每轮 48 次调用、24 个不同输入。上游调用 2400 次，峰值并发 3，峰值排队 21，每轮完成后均为零。测试限制缓存为 100 条，进程结束前 RSS 约 172 MiB。该结果不覆盖长期运行。
- 本轮不消耗 Provider Key。沿用上次线上延迟、Token、官方命中、错误定位、中文、时效、过滤和稳定性基线，未调整渠道权重。

### 2026-12-19 · 渠道历史统计和匿名代理

- 只读汇总本地 SQLite 最近 7 天保留的查询日志，按渠道尝试统计。表中均为引入代理池之前的样本，无法从日志区分每次调用的实际出口。跳过、缓存命中、排队过期、配置错误与不支持的过滤条件不参与计算。空结果计入可用率，有结果率只计归一化和过滤后仍有结果的尝试。

| 渠道      | 尝试数 | 有结果 | 空结果 | 失败 / 超时 | 平均耗时 |     P95 |
| --------- | -----: | -----: | -----: | ----------: | -------: | ------: |
| Keenable  |     89 |     89 |      0 |       0 / 0 |   703 ms | 1390 ms |
| Parallel  |     67 |     67 |      0 |       0 / 0 |   910 ms | 1350 ms |
| Exa       |      9 |      9 |      0 |       0 / 0 |   885 ms | 1550 ms |
| Tavily    |      4 |      4 |      0 |       0 / 0 |  1027 ms | 1547 ms |
| AnySearch |      2 |      2 |      0 |       0 / 0 |  1508 ms | 2120 ms |

- 样本存在路由选择偏差，未完成的对冲请求也不会进入分母。其余渠道没有可用样本。现有数据不足以外推长期稳定性，不能据此上调权重。未重新测量 Token、官方文档命中、错误与 Issue 定位、中文质量、时效性或过滤合规性。
- 在本地 HTTPS 服务和 CONNECT 代理上验证了 6 个匿名渠道的传输路径，涵盖 Keenable、AnySearch、SearXNG 的 JSON，DuckDuckGo 的 HTML，以及 Parallel 和 Exa 的远程 MCP 流式响应。连接后应显式设置正确的 HTTPS Host，并用原域名校验证书。模拟的 429 携带 120 秒 Retry-After，渠道进入整体冷却。未使用外部代理或消耗线上 Key，尚无实际代理网络的延迟和成功率对照。
- 节点评分按匿名适配器返回结果、延迟、并发和失败动态调整。空结果弱于非空结果，取消对冲不扣分。测活会影响节点评分，独立测活不写入历史搜索统计。该评分独立于渠道优先级和 RRF 权重。

### 2026-12-19 · 公开代理入池检测和保留策略

- 北京时间 22:36 在本机采集 [monosans](https://github.com/monosans/proxy-list) 和 [IPLocate](https://github.com/iplocate/free-proxy-list) 的公开 HTTP 列表。按公网 IPv4、常见代理端口和源内去重过滤后分别有 844 和 590 个候选。两源交替取样，跨源去重后本批检测 100 个，4 路并发，整批耗时 63.7 秒。
- 18 个节点经 CONNECT 隧道访问 [Mozilla 连通性检测页](https://detectportal.firefox.com/success.txt)，通过证书、HTTP 200 和固定正文校验。该批通过率为 18%，通过节点的检测耗时为 505–3476 ms，均值 2023 ms，中位数 2020.5 ms。仅通过的节点写入本地 SQLite，重载后恢复 18 个。该样本受出口网络、检测目标和单次采集时间影响，不能推断各搜索渠道的可用率。
- 公开节点每 12 小时复检。预留最多 30 个位置给有真实非空结果、评分至少 70 且近期仍有表现的旧节点，缺席列表最长保留 36 小时。失败复检会剔除旧节点。模拟测试覆盖来源中断、并发更新、通道隔离、跨重启保留、重定向、伪造正文和超时。
- 本轮未通过公开代理发送实际搜索查询，未使用 Provider Key。连通检测不写搜索日志、不增加有结果次数。搜索耗时、Token 成本、官方文档命中、错误和 Issue 定位、中文质量、时效、过滤合规性及长期稳定性沿用原有基线，渠道优先级与 RRF 权重保持不变。

### 2026-12-19 · 公开代理来源扩展与可调采集间隔

在本机使用项目的 HTTPS 下载、地址过滤、常用端口限制和 CONNECT 检测流程。每个新增来源顺序抽取前 12 个合规候选，本批共检测 48 个不同地址。下表的候选数已经过源内去重，未扣除跨源重复。检测仅访问固定的 Mozilla 连通性页面。

| 公开来源                                                | 候选数 | 检测通过 | 本次处理           |
| ------------------------------------------------------- | -----: | -------: | ------------------ |
| [Proxifly](https://github.com/proxifly/free-proxy-list) |   2604 |   3 / 12 | 接入 HTTP 文本列表 |
| [TheSpeedX](https://github.com/TheSpeedX/PROXY-List)    |   1010 |   1 / 12 | 接入 HTTP 文本列表 |
| [vakhov](https://github.com/vakhov/fresh-proxy-list)    |    497 |   0 / 12 | 暂不接入           |
| [Zaeem20](https://github.com/Zaeem20/FREE_PROXIES_LIST) |     39 |   0 / 12 | 暂不接入           |

- 原有 monosans 和 IPLocate 的同轮列表分别有 930、590 个候选。四个已接入来源合并去重后有 3649 个候选。新来源首次下载分别耗时 83 ms 和 57 ms。单次顺序小样本受列表排序和本地网络影响，无法推断长期可用率。
- 四源交替取样，整批上限仍为 100 个，重复地址仅检测一次。控制台按首次提供该节点的来源统计检测通过数。旧批次不追溯生成来源成绩。公开采集默认 12 小时，检测有效期跟随采集间隔，节点离开列表后的最长保留时间仍为 36 小时。
- 未向代理发送实际搜索查询，未使用 Provider Key。未重测搜索耗时、Token 成本、官方文档命中率、错误与 Issue 定位、中文质量、时效、过滤合规性或长期稳定性。路由权重保持不变。

### 2026-12-26 · 提前补位与渠道调用计量

- 本地留存的 63 次请求中有 58 次 Auto。三次约 10.5 秒的部分成功都包含一次约 10 秒超时和一次 450–564 ms 的成功。旧日志没有开始偏移，无法仅据此还原并发时序。样本可能包含测试流量。
- 离线回放使用虚拟时钟、两个首批并发位、155 ms 空结果、10 秒超时以及 500 ms 备用成功。默认策略在 10.5 秒返回，提前补位在 1.9 秒返回，两组各调用 3 次。若第二个首批渠道在 1.5 秒成功，两组均在 1.5 秒返回，补位组调用次数由 2 增至 3。保留默认关闭，权重与缓存 TTL 不变。
- 新日志将渠道尝试与适配器调用分开。密钥失败后匿名重试可算两次调用，排队取消为零次。已启动后取消的调用计入用量，取消不作为渠道故障。HTTP 重试和计费规则仍需核对供应商记录。
- 扩展对照集覆盖版本、错误码、中文、时效、域名过滤各 10 题。命令 `pnpm exec tsx scripts/compare-routing.ts --feature=autoRefine --extended` 只预览计划。前三条中同一结果的域名和标记匹配仅作初筛，缺少日期单列。上线前需人工核对页面证据和具体 Issue，并在相同渠道配置下比较 P95、调用数、空结果和退化用例。
- 本轮仅验证离线调度、计数和评分逻辑。没有实测线上延迟、Token 成本、官方文档准确率、报错与 Issue 定位、中文相关性、时效、过滤合规或长期稳定性。

### 2026-12-30 公开 X 帖子及配图读取

同一公开帖子，样本量 1。原站直读一次返回 HTTP 200，HTML 标题为 X，未发现正文配图地址。改用本地 MCP 客户端冷缓存调用一次 `fetch_url`，开启 `includeImages`，耗时约 2.60 秒。此次调用访问 FxTwitter 一次、图片 CDN 两次，未调用搜索渠道。取得正文 2,155 字符及 JPEG、PNG 原图各一张，含链接共 2,297 字符。单独探测两个镜像均返回两张图的地址，缺少 User-Agent 时 FxTwitter 返回 401。

仅验证内容和图片传输。未测模型 Token 成本、图片理解、官方文档准确性、错误与 Issue 定位、中文质量、时效性、过滤遵从度和长期稳定性。若原站可稳定提供完整正文和配图，应重新评估镜像依赖。
