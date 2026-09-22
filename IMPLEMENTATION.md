# 当前维护检查点：2026-09-07

R11 本地维护已部署六个后端文件。用户明确确认工具关闭且没有自动图片、手动图片或听译在途任务；实际OFF、文字active/pending均0、图片running为0和相关工作进程退出后，用原Node正常重启服务一次，健康与状态读回通过。token、用户模型设置、身份、队列及文字缓存记录逐文件保持。

Bridge 98项、漫画适配15项、设置表单4项、typecheck和Chromium隔离构建已通过；本次部署未重跑这些未变的检查、未调用产品模型。漫画staged与原加载目录全部45文件SHA-256相同，不需替换或Chrome重载。详细证据见 Study-Pro-Bridge/reports/implementation/20260907-R11/translator-result.md 与 translator-deployment.json。

以下为此前实施历史，不代替本轮证据。

---

# Codex 原位翻译：实施记录

## 已批准的目标

- 本地 Chrome 网页原位置仅显示中文，保留恢复原文能力。
- 漫画检测文字、局部清字修复、原位置嵌入中文，再替换页面图片；覆盖英、日、韩，支持条漫切片。
- 视频已有字幕原位置中文显示；没有字幕的视频使用本地语音识别后交给同一翻译连接程序。
- 当前默认：GPT-5.6-Luna / low / Fast，使用本机已登录的 ChatGPT Pro 订阅，禁止 API Key 计费或自动回退。Spark 已按用户要求排除；下面时间线中的 Spark 设置仅代表历史状态。
- 浏览器扩展与 Codex CLI 解耦，通过本地适配程序处理版本差异；不能把 CLI 精确版本写死为运行条件。
- 本轮已获得实现、构建、本地安装与必要验证授权；不发布远端仓库或公共服务。

## 实施顺序与验收

1. 核实当前官方协议；实现订阅身份检查、模型和速度能力检查、翻译队列、取消与缓存。用一个真实翻译请求验证。
2. 基于 KISS 增加独占 Codex 提供器，默认仅译文，接入统一设置；验证网页替换、恢复与字幕。
3. 基于 Shinobu 接入同一翻译程序，补韩文 OCR 和阅读方向，验证清字嵌字与长图处理。
4. 接入本地语音识别与视频音频捕获；提供可用安装包、启动/停止和使用说明。
5. 验证全部订阅限制、构建产物与用户 Chrome 安装。明确记录实测与未验证边界。

## 当前检查点

2026-09-03 新增全队列清空：已上线“停止并清空全部队列”按钮与POST /v1/image-jobs/clear-queue，复用原子删除+tombstone机制，范围queued/running/failed（含首次任务），completed/T9保留。旧租约heartbeat/complete/fail均拒绝，同图自动扫描/重启不复活；新图片按总开关继续登记。定向34队列测试+4UI测试通过，覆盖保存失败、过滤、OFF/T9、未保存表单与迟到回包。空闲窗口已重启本机服务到PID482，更新前后1071完成/5失败保留；生产API仅调用不存在测试ID，cleared=0，未替用户清空实际队列。服务已提供按钮HTML/handler，刷新设置页即可，本次不改扩展。证据proofs/clear-queue-deployment.json和clear-queue-live.json。此前0.11.1安装后31张WS实测仍等待用户确认版本，不因本次按钮上线而视为已验收。

2026-09-03 00:14 交接检查点：清理按钮已安装上线，Chrome显示可用且4个设置下拉框保持；只用不存在的全0测试ID调用clear-retries，cleared=0，原878完成/31失败保留。后端WS+清理API已在空闲时重启到PID95318，当前保留Luna/low/Fast（部署前已是此设置，并非本任务强制改模型）。真实WS订阅canary 4.693s、ID/数字正确。Node86项全过、清理UI3项全过；Host22、后台50、WS/客户端OCR限流及内容清理同步测试均通过。最终0.11.1构建成功，background-chromium.js引用chunks/bridge.js且含WS endpoint，proofs/websocket-build.json。已通过异步消息请用户再重载0.11.1，尚未收到确认；不要声称已做0.11.1安装后31张实测。

下一步唯一外部依赖：用户确认0.11.1。收到后重启QA server（node work/four-optimizations-server.mjs，43191），用 /concurrency?grid=1&offset=31&run=concurrency-<timestamp> 31张新中性图，watch-concurrency-live.mjs <run> start 31；确认30running+1queued后关测试页，watch ... finish 31，检查attempts全部1、recovery无timeout、T9 PNG有效/本页票号与原中文保存。脚本第4参数为offset，旧run与旧0..30图不能误用（已缓存）。记录云端是当时实际模型，不能强改用户设置；如仍有异常，保留实时error/stage证据再修，不能靠重试掩盖。仍禁止处理之前涉及疑似未成年性化内容的漫画，全部用中性图。

2026-09-03 00:xx 最新续办：用户已确认漫画0.11.0。安装版31张中性图（run concurrency-1788364101848）关闭源页后全部完成/T9保存，但前25张各超时重试一次；总59.520秒，不得写成零重试稳定通过。另7张源中文编号被Spark漏掉，是译文质量问题；外文区域票号均对应本页，不能把24/31全区域票号检查写成31/31。current runtime settings已变Spark/low/default，用户未答是否主动切换；本任务保留该设置。受控Host压力30 active/1取消、精确TextTranslator输入到changed merged outputs检查通过，证据concurrency-host-stress-verified.json；raw内两次harness旧断言错误保留，不能误用needs-review截图作最终成功。

已复现Chrome本地HTTP连接瓶颈：30个独立3秒请求使后续control等14.962秒、peak6连接（proofs/chrome-http-pool.json），而Worker队列通信10秒超时。正在将漫画翻译统一切到一个WS多路复用通道。fast_inpaint新增bridge/translation-socket.mjs与6类真实WS测试，已交接；manga_auto已完成codex/translationSocket.ts + bridge.ts并12项测试，正在补HTTP OCR发起前最大3请求限流，以免OCR同样堵控制请求。父任务已把server翻译核心提取executeTranslation共用于HTTP/WS，并接Origin+Host校验/首帧token鉴权；vendor/ws为既有8.21.0含MIT许可，未外部安装模型或切API。父任务修改server，其他代理勿改。目标最终漫画版本0.11.1，尚未构建/用户重载；0.11.0仍在使用旧HTTP传输。

用户新增“停止并清除重试任务”按钮：Node POST /v1/image-jobs/clear-retries {} 或{ids}，返回cleared/pending/running/failed/snapshot；只清failed和有重试证据的queued/running，保留首次任务和completed/T9。持久cleared最小descriptor tombstones阻止普通enqueue/recover/restart/bulk retry复活，含已知CDN别名；明确按ID手动retry才恢复。Node与tests已完成（subscription_bridge_review交接），snapshot/enqueue新增仅请求范围的clearedImageUrls。web_auto已完成bridge/ui按钮与3项测试，正在接durableImageJobs.ts清旧页面状态/防重复登记。没有实际清除用户任务，部署后只调用不存在测试ID作无害API验证；按钮由用户自行决定点击。根测试日志work/final-node-tests.log会话31181运行中。还需安装新后端（空闲重启）、构建0.11.1、用户再重载、真实31张新中性图（offset31，files31..61）测试WS后零控制超时、T9及缓存恢复、按钮浏览器展示验证。

QA server当前work/four-optimizations-server.mjs端口43191，最近exec会话44084，改了offset31路由但需重启才能服务最新页。fixtures31..61已生成，不覆盖0..30；watch-concurrency-live.mjs支持第4参数offset。旧run值在functions store installedConcurrencyRun，后续新WSrun要新key，别覆盖旧证据。Browser persistent chrome已连接，旧测试tabs都关，socketPoolTab2已关；不要重新选browser或读全doc，禁止chrome://extensions绕过（只能用户重载）。部署工具work/deploy-retry-at-idle.mjs可传proof路径，检测cloud active/pending及image running均0后重启；正常设置/缓存全部保留。当前installed后端还是HTTP版（PID90333，云30/图30/OCR3），新增WS和清理按钮尚未安装。

2026-09-02 23:25 新任务：用户明确要求云端和漫画都提高到30并发，先测稳定性再部署；另修复本地设置页控件被刷新/翻译移走。云端独立Pro/Luna low Fast测试2/8/20/30各两波，共120请求，30档60/60成功，峰值30活动turn、CLI峰值约219MiB；30档批量吞吐114.2四段页/min，p50 6.663s/p95 21.708s。仅中性文字，不能当作30张完整漫画结果。证据subscription-concurrency.json。

已选架构：Node图片租约与云请求上限30；30单页Worker共享一个Native keepalive；broker最多30 active且多任务时禁止取消一页硬关闭整个host；offscreen每job独立ImagePipeline，共用ModelRuntime，GPU现有推理队列保留，最多30 resident并按48字节/像素、3GiB估算预算准入，大图降低实际并发，host全部空闲后才dispose共享模型。Node Vision OCR子进程单独限3，图片预览Base64回放全局64MiB（按UTF16估算），优先保当前订阅页，驱逐后仍保留序号防旧帧。父任务已完成OCR与预览预算测试；Node全套69通过。仍待background/offscreen并发实现与定向测试、构建、用户重载和中性Chrome实测。不得把仅云并发当作漫画30已验收，不处理之前不安全漫画内容。

当前分工：manga_auto负责Worker pool/native引用计数/background index及broker；fast_inpaint负责offscreen host/index与内存准入；subscription_bridge_review已完成Node30；web_auto负责bridge/ui和web自身设置页免翻译。父任务负责OCR、preview budget、集成/测试/部署/文档。设置页根因已确认：网页扩展翻译表单父节点时跳过input/select并将控件移走，状态更新引发重扫；还要保护初始化晚回包不覆盖dirty选择。UI修复可单独复制安装，无须重启Node。

当前进行：用户已授权把 SPEED_OPTIONS.md 的四项全部落地。分工为共享原图获取与后台预览生命周期、流水线识字/检测重叠与累计预览帧、前台 Port 主动通知和预览替换、Pro 增量 JSON 译文；父任务负责 NDJSON HTTP、扩展流传输、后台事件订阅、跨层集成、构建和 Chrome 验收。仍为 Luna / low / Fast、Pro 订阅、T9 最终持久缓存；不部署本地文字翻译模型。关键门禁：关闭/切页不取消后台、消费者取消隔离、完整保存后才 completed、partial 失败须撤回、旧帧不得覆盖最终图、首段与整图分别计时。四项完成前不把本轮标为完成。

四项代码已集成：共享原图空闲缓存 32MiB/30秒、按源页/RefererPolicy隔离与消费者独立取消；codex-image-updates Port主动完成/预览；识别并行；同一次Pro调用的严格增量JSON解析，经translate-stream NDJSON和codex-text-stream Port到累计PNG预览。预览200ms合并更新，单PNG上限8MiB，过大只交付最终图；成功完成时先封住旧帧但保持屏幕预览直到final读完，失败/OFF撤回。另修复partial不能补齐坏final，以及text cache在persist失败时原子回滚/并发提交不丢写入。Node49项、扩展相关77项、前端29项、pipeline25项检查通过（统计包含各自范围，不把重跑次数累加）。

真实WebGPU同图暖机A/B通过：几何文字完全一致，S/P/P/S各两次，中位0.892s→0.785s。Vision在测量轮已命中其本地识别缓存，结果仅描述该暖机样本；GPU检测/气泡/Paddle实际推理均为webgpu，未运行翻译或清字。证据four-optimizations-recognition-ab.json。0.9.1受控UI基线首次整图显示10.395s，服务器记录浏览器自身1次取图+扩展2次取图；有Cache-Control:no-store。新Pro NDJSON实际首条6.711s、完整8.532s，10条ID正确；这只是文字流，不是页面绘制时间。

0.10.0首轮Chrome实测失败，随后用户报告 /g/426044/2/ 同样翻译阶段失败。定位为PipelineHostBroker.register监听全部runtime.onConnect，handlePort会断开不认识的Port，从而误关闭新增text-stream和image-updates通道。已改为注册入口只路由自己的host/client两种Port，保留其内部协议拒绝；新增所有监听器共存的集成回归通过，并让PipelineStageError保留经过脱敏、1000字符上限的原因。0.10.1已构建并由用户确认重载；中性测试图逐段显示、最终完成及T9存储通过。用户所报页面只检查任务元数据，不重新处理该内容；后续验收统一使用中性测试图。不得把0.10.0失败截图当首帧通过；初始失败证据另存four-optimizations-initial-port-failure*。

0.10.2已由用户确认重载。状态提示只汇总当前可见/近视野图片，历史失败显示上次处理时间，不再让旧页错误覆盖当前成功页。中性Chrome实测首次部分中文显示6.727秒、最终图8.676秒；源图由浏览器自身获取1次、扩展获取1次。此新图与旧基线文字并非完全相同，不将两轮差值当通用提速比例。证据four-optimizations-after.json。页面关闭后持续处理的本轮补充测试仍待完成：close-1788359977094登记后已关页，但当前后台大队列中尚未开始，不能标为通过。

用户追加要求失败自动恢复。已增加已知网络/超时/临时繁忙/限流的持久退避恢复；认证、无效输入及明确拒绝停止，未知旧PIPELINE_STAGE_FAILED不推断为临时故障。仅在中性合成任务中验证，不调用真实旧失败页重试。Node全套60/60通过，其中图片队列/重试策略20项；已复制安装并在active=0、pending=0、running=0时重启，PID66239→73563，后台继续处理。510条已完成记录及23条旧失败的状态/次数保留，两个安装模块与源代码哈希一致。证据automatic-retry-deployment.json；无需重载0.10.2扩展。

2026-09-02 最新追加要求：漫画页面只负责发现图片并登记后台任务。快速翻页、隐藏或关闭原标签页不再取消已登记的任务；后台完成识别、翻译、清字和嵌字，确认完整译图存入 T9 后才标记完成。回看同图直接读取 T9。总开关关闭时暂停并保留队列，重新开启续跑；完全退出 Chrome 或拔出 T9 后等待相应环境恢复。源语言自动识别并统一输出简体中文，默认 Luna / low / Fast，仍只走 Pro 订阅。

漫画 0.9.0 已由用户确认重载，真实 Chrome 后台链路已通过：三页每页停留约 0.2 秒，原图故意延迟 2 秒加载，三张 URL 均登记；关闭测试标签页后全部完成，T9 的 PNG 与元数据存在，回看第一页立即原位显示中文，执行次数保持 1。证据为 proofs/background-sweep-live.json、background-sweep-cache-revisit.png、background-sweep-revisit-dom.json。

用户随后报告旧 T9 译图回看仍排队。具体 /g/677589/4/ 已核对：已有缓存 ad43f13c…，最终引用同一 key，元数据时间早于新任务，没有重写旧结果；0.9.0 把旧缓存查找放在重图队列中，导致不必要等待。0.9.1 已实现独立两路轻量下载/哈希查缓存、持久地址关联及已知全尺寸 CDN 节点别名复用；不调用 OCR、清字或模型。Node 队列及缓存 12 项、探测及后台 worker 22 项回归与两套类型检查通过，最终构建完成；本机服务已更新并重启，原任务保留。用户已确认加载 0.9.1，真实 Chrome 验收通过。

0.9.1 实测证据：一张新的中性测试图处于“正在翻译并清字”时，另一个此前未登记的新地址通过原图内容哈希命中已有 T9 译图，状态直接 completed、cacheHit=true、attempts=0。缓存测试服务器故意延迟 2 秒提供原图，本次首次关联约 2.03 秒（不是普遍耗时承诺），当时重图仍在 running。随后刷新该缓存页面，DOM 中仍为原位 blob 译图，cacheKey 相同、attempts 继续为 0；该测试页 warn/error 日志为空。证据为 proofs/legacy-cache-concurrent-live.json、legacy-cache-reload-dom.json、legacy-cache-reload-verified.png。此前 legacy-cache-bypass-live.json 中新图已先完成，不能用那轮作为并发证明；并发结论仅使用 concurrent-live 中的同一时刻状态。

后台错误正文已补充中文阶段和错误码，存在 cause 时保留最深层原因（包括模型拒绝），不再直接输出 pipeline.failure.stage。上游序列化已丢弃原因的旧记录无法追溯原文，明确显示“未返回具体原因”；未改重试判定，也没有通过隐藏真实失败来消除错误。真实用户队列有其他失败记录，不能把三张中性测试图通过写成所有站点/所有图片没有错误。

用户已反馈在 Chrome 语言设置关闭“使用 Google 翻译”。工具实际拒绝 chrome://settings/languages，未换工具或改浏览器配置绕过；此开关由用户本人完成。没有证据将内置翻译认定为之前图片队列等待的原因。

最新提速要求：用户明确排除本地翻译模型部署，继续优化 Pro 云端和本地程序开销。已读取最新 50 张非测试 WebGPU 记录，翻译阶段中位约 7.168 秒、本地翻译前处理约 1.209 秒、清字约 0.411 秒且已并行。T9 三种大小各 5 次重复测量，写入中位 1.52–2.91 毫秒、含本机 HTTP 的读取中位 8.18–15.36 毫秒；保留缓存。

已上线短编号传输：本地保留原 UUID，模型只接收/回写本批次短编号，返回后严格校验并恢复原编号。固定 10 段文本、Luna low Fast、每种格式 3 次轮换，原 UUID 中位 11.581 秒，短编号中位 6.835 秒，耗时减少约 41%。字符串数组仅作实验，不用于生产。编号恢复/异常输出/批次隔离、订阅与鉴权、既有并发/取消共 10 项测试通过；本机服务已同步并在无在途任务时重启，182 完成/5 旧失败记录保持。安装后 HTTP 真请求 6.801 秒，10 条原 ID、中文、数字、标签和实际 Luna/low/priority/ChatGPT 身份均通过。Chrome 扩展继续 0.9.1，本轮无需重载。整图耗时不能用文字调用耗时替代，也不能把 41% 当所有页面保证；详情见 SPEED_OPTIONS.md。


2026-09-02 16:00：本地连接程序已实现并运行（工具会话 34878，127.0.0.1:43187）；真实订阅 canary 通过，登录类型 chatgpt / pro，模型 gpt-5.6-sol，low，运行时接受 priority/Fast。证据在 work/research/subscription-canary.json，约 4.8 秒返回两段中文。

KISS 已完成专属本地提供器和仅译文默认，首次 Chrome 构建成功；源代码和成品在 extensions/web。Shinobu 正在完成韩文 OCR、阅读顺序、条漫检测切片和局部去字。原有 API/Gemini 发送入口已拒绝；弹窗换成订阅控制界面。

已安装 Native Messaging host（仅允许本工具两个固定扩展 ID）；尚未把扩展加载进 Chrome。Chrome 控制工具明确以 URL 安全策略拒绝访问 chrome://extensions/，不得通过其他 UI、CDP、命令或配置文件绕过。已告知用户，最后需要用户手动加载两个构建目录；在此之前继续完成可执行的实现、构建与独立验证。

待完成：漫画模型资源下载及类型/实际流水线验证；无字幕本地语音识别；网页渲染与取消/鉴权测试；统一设置页面 QA；安装/启动文档及包；邀请用户手动加载扩展后验证真实网页。

## 上游来源

- https://github.com/fishjar/kiss-translator
- https://github.com/DonutShinobu/ShinobuTranslator
- https://github.com/GENEXIS-AI/chromex （连接实现参考）
- https://github.com/ggml-org/whisper.cpp （本地语音识别）

上游许可证及模型资源说明随代码保留；实现中以当前源码和运行结果为准。

2026-09-02 16:25：用户要求如 Spark 能翻译则改为默认。运行时确认 Spark 仅支持 text、可用 low、没有额外 Fast 档；四项真实翻译约 4.4 秒通过。正在更新默认设置。网页原位替换回归 6 项通过；三语漫画首轮原位嵌字均完成，但韩文短句过小正在通过同气泡合并修复。漫画原位译图运行记录改为保存最终译文。无字幕音频转写加 Sol 翻译已通过，真实测试约 14.5 秒。

2026-09-02：用户最新指定 Spark 默认强度为极高，对应当前模型目录支持的 xhigh。同步修改持久设置和启动默认值；Sol 的手动选项保持可用。

最新检查点：网页构建完成，6 项原位替换/恢复测试通过；本地桥 4 项鉴权/环境/Native Messaging/HTTP 限制测试通过。英、日、韩三语完整样图在 CPU 路径完成并产出原位译图；英文与韩文采用独立 Paddle OCR 字典，韩文同气泡短句合并已通过视觉检查。语音转写加订阅翻译验证通过。当前默认 Spark / xhigh / 原生速度，实际调用已确认。汇总在 proofs/verification-summary.json。

本地服务当前会话 51914，127.0.0.1:43187。Chrome 中控制窗口已保留，目录复制按钮可用。用户已打开开发者模式，但没有看到另一个控制窗口；已直接提供两个完整构建路径。仍须等用户完成加载，再测试真正的网页原位替换、漫画及标签页音频采集。不得绕过 chrome://extensions/ 的工具安全拦截。

2026-09-02 17:05：用户已手动加载两套扩展。Chrome 实测发现原生连接从源码 Documents 路径启动时退出；已将连接程序安装到 ~/Library/Application Support/CodexInlineTranslator 并更新 Native Messaging 注册，Chrome 已能自行启动连接程序并完成网页原位翻译。恢复原文及保留 href 已验证；修正了模型保留链接内部英文的问题。当前继续漫画浏览器实测，已请求用户在本地测试页右键“翻译图片”。测试页 http://127.0.0.1:43189/article.html，测试服务器会话 80214；安装目录服务会话 89831。

2026-09-02 17:43 V2 检查点：共享开关、自动源语言、原位漫画 adapter 已实现；网页动态/恢复等 138 项定向测试通过，漫画 25 项现有 + 3 项新增安全测试通过。桥鉴权 4 项通过。Apple Vision 无需手选语言，混合中英日韩样图完整流水线 5.028 秒，英/日/韩分别 6.285/4.918/5.748 秒。纯色气泡快速去字用原始行框采样，完整 refined mask 内填色且其他像素保持；复杂底纹仍走 AOT。证据 proofs/manga-auto-verification.json、automatic-performance.json、automatic-off-gate.json。

两套扩展已重新构建，连接程序已同步安装并重启。当前安装服务会话 26319，端口 43187。测试页新增 http://127.0.0.1:43189/auto.html，带动态段落/新增图片按钮。共享开关暂时 OFF 等待浏览器验收。已请求用户在 chrome://extensions/ 手动点两个卡片的重载，不要求重新选目录。不得绕过 Chrome 控制工具对扩展管理页的明确拒绝。仍待用户完成重载后的浏览器自动翻译/新内容/关闭/原位图片实测。

最终复核发现网页上游按段落主语言为中文时会跳过整段，可能漏掉中文段落中夹杂的英文日文。正在关闭 Codex 路径的单一语言过滤，统一交给 Spark 判断每个片段，并补回弹窗中先前已有的“本地听译”入口；此补丁完成后网页还需最终重建。

V2 最终构建就绪：网页 Codex 路径已取消段落/标题/悬停的单一语言跳过逻辑，中文为主夹外文的回归通过；Translator 107/107、听译开关 2/2 通过，网页成品已重建。听译入口恢复，主开关关闭会终止采集。漫画成品已含状态条、失败开关重试和原始行框快速去字修复。2600px 中英日韩长图本地 OCR 分段测试通过（上下各四行均正确，约520ms），识别程序已同步到安装目录。当前剩余项只有用户重载两个扩展后，Chrome 内自动开关、新段落/新图片、原位替换与恢复的实测；本轮未把该项标成通过。

2026-09-02 18:xx 最新用户指令与修复：默认已改 GPT-5.6-Luna / low / Standard，已通过本机订阅实际翻译十个对白（约11.95秒，实际接受模型/强度/ChatGPT身份有 proofs/vertical-luna-translations.json）。用户指出 https://nhentai.net/g/677589/4/ 没翻译，实图截图确认为竖排日文；原 Vision 流程漏掉绝大部分对白，已自动补充 detector 确认竖列的 PaddleOCR，抑制无检测依据的 Vision 误识别。实际截图21列/10对白识别到排序约2.47秒，横排混合语言回归通过。原图清字有61.55%的遮罩仍会进入模型修复，不能沿用横排样图5秒结论。

用户先担心RAM后明确授权T9缓存。已增加只在 T9-Data 数据卷读写的完整译图缓存，目录 /Volumes/T9-Data/CodexInlineTranslator/image-cache，2GB磁盘上限，LRU淘汰，无全库图片RAM预载。实际T9文件写入、新实例读取、字节一致验证通过（约38ms，测试项已删除）；缺盘不落内部盘回归通过。扩展缓存命中跳过流水线，内容哈希key不含模型，同URL内容变化会失效；14项缓存/执行测试通过。页面非显示译图限额200→8。

浏览器状态：本轮真实漫画 URL 的 DOM/CDP/截图工具均超时，但同一 Chrome 的本地设置页正常可读；没有证据把工具超时归因于插件主线程死循环。设置页实际核对Luna low，开关当时OFF。已移除漫画启动对document.hasFocus的依赖（可见页面无需额外点击），仍按可见性和主开关处理。新增仅留本地的轻量阶段诊断接口，以便实际页面错误能定位。漫画新构建完成；还需用户重载漫画扩展，之后继续真实页自动执行、清字、换图、关闭与缓存再次命中的浏览器实测。不要声称真实页面已通过。

最新服务会话73517。T9缓存、阶段诊断和Luna默认已同步安装；漫画最终构建完成。已异步请求用户仅重载“漫画”扩展并刷新原漫画页，再继续真实换图和缓存命中验证。当前主开关OFF。

最新变更：用户取消T9译图缓存2GB软件上限。默认maxBytes=null，不再按容量自动淘汰，保留到用户主动清理；RAM按需读取和页面8个非显示译图限额维持。清理入口为任一扩展→模型与翻译设置→运行状态→清空T9译图缓存；用户也可直接要求Codex清空该工具缓存。用户本轮是在询问清理方式，未要求现在删除，没有清理真实缓存。

性能测试最新：已排除Spark，六个可用候选各3次。五个支持Fast的全部low+Fast并验证effective=priority；Mini当前目录最低low且无Fast，单列Standard。完整返回中位数：5.5 6.64s（1次漏sign in）；Sol6.91s；Terra7.17s；Luna7.50s；5.4 7.72s；MiniStandard7.37s且3次混合语言漏译。所有原始时间/输出在 proofs/model-speed-benchmark.json，解释在 MODEL_SPEED_RESULTS.md。不得称Luna/Terra未测，也不得把MiniStandard和Fast结果当成同档对比。保留用户Luna lowFast默认。

本地优化正在合入：manga_auto已完成500ms协作取消宽限后真正关闭并重建Chromeoffscreen、保留新页队列；非关键日志改异步，避免日志回复卡住准备/收尾；各准备/读取缓存/宿主启动加有界等待及明确阶段，49项执行测试+14项缓存通过。fast_inpaint将快填覆盖真实图从38.45%升至82.49%，其余8个小裁块打包为1个512输入，原固定网格同残余10次；取消信号已传入runInpaint第6参数。根任务正在 scripts/verify-real-page-render.ts 真实AOT质量检查（工具会话45448），复用上轮真实Luna译文，不把该本地耗时说成含云端的总耗时。

最终本地质量检查完成：scripts/verify-real-page-render.ts 在 Node CPU 路径完成真实AOT并生成 proofs/real-page-local-after.png；10个主要对白已清字并原位嵌入中文，父任务视觉检查通过。此单次本地CPU质量试验共283.98秒，其中去字280.90秒，复用既有Luna译文且不含云端；绝不能把它和Chrome WebGPU原记录约2秒去字混为一谈。拟声词等非主要对白及少量OCR字误仍有边界。所有本地优化已通过Chrome构建，等待重载后的浏览器整体延迟验证。模型18次比较已完成，保留Luna lowFast默认，未擅自改选Sol。

用户提供扩展错误截图后的修复：网页 No tab with id 源于MV3 action.setIcon使用旧polyfill未消费callback lastError；onMessage undefined涉及重载后runtime失效时清理监听器。web_auto已改为捕获监听对象、可靠的原生callback、有限识别已消失标签页和受控失效处理，并明确ISOLATED注入；40项定向测试通过，网页已重建。漫画常规未匹配气泡改为info诊断（仍按文本框处理），ORT全局/会话日志设error以保留真实失败、消除CPU vendor/算子分配常规警告，读像素画布首次创建即willReadFrequently；Chrome扩展加入COOP/COEP隔离，支持时最多4个WASM线程，9项manifest/worker测试通过。实际新浏览器隔离状态仍须重载后确认。

用户进一步明确要求并发。根任务将本地桥串行队列改成最多2个并发文字请求，单独请求取消互不影响，排队请求取消立即退出；3项并发/取消回归通过。fast_inpaint正在实现同一图的云端翻译和本地去字并行，最终按实际变化区域遮罩合成以保护原本无需改动的文字；保留单个重图计算宿主以控制内存。当前尚未将并发桥重启应用，等全部改动与验证后一起部署。

19:01 完成点：网页错误修复最终构建18:52:57，漫画错误/同图并行/COOP-COEP最终构建19:00:33。40项网页场景测试、21项漫画/worker/manifest/并行测试和10项本地桥测试通过。后台2并发已部署并用两个真实Luna lowFast请求确认同时active=2，分别4.342s/5.046s、总5.131s（短句请求，不能称漫画整页5秒）；证据 proofs/parallel-live-verification.json。同图并行按最终变化遮罩合成以保留原中文/透明像素，任一分支失败/取消会取消并收尾另一分支。新版Chrome扩展仍须用户重载两套并刷新已有页面，实际多线程数和错误是否复发尚未实测，不可把历史Error按钮仍红判成新版本失败或当作完全通过。汇总 proofs/error-and-parallel-fix-verification.json。

最新Chrome实测（用户已报告重载后）：在Chrome新建 http://127.0.0.1:43189/auto.html，网页英/日/韩及中文夹外文自动替换成功；点击添加段落后新内容自动变成中文；点击添加漫画后第二张图片自动处理，两张图片在原IMG节点中变为blob并保留data-mt-original-src。该测试页 dev.logs warn/error 为0，已保存 proofs/reloaded-browser-verification.json、reloaded-browser-verified.png、reloaded-dynamic-browser-verified.png。此前具体漫画URL /g/677589/4/ 当前不在已打开标签页中，未声称所有真实站点通过。

用户提出改用Computer Use进入chrome://extensions/。因为之前浏览器工具已明确拒绝该页面，不得换工具绕过同一访问限制；已说明限制来自工具URL策略。没有调用ComputerUse去读或操作受限管理页，也未删除扩展、清除Chrome错误历史或T9缓存。当前红色错误按钮是否还在新增，需要用户清旧记录后在故障网页重现并提供第一条新报错；基础新页面自动翻译功能已有实际通过证据，不再仅凭构建或单元测试判断。

用户新要求后台预处理整部漫画，已替换此前“页面离开就取消”的自动模式。Node image-jobs.json 持久化小型任务描述，Chrome后台通过独立Port与Native keep-alive持有执行；页面只登记URL、轮询并显示已保存译图。无须等待img.complete，document_end + pagehide同步登记。总开关OFF暂停并保留队列，ON恢复；源页关闭不取消，T9不可用等待，Chrome完整退出后保留队列重开续跑。HTTP接口 image-jobs/enqueue/status/claim/heartbeat/complete/fail/retry，60秒租约恢复，complete必须核对T9文件存在。后台重试次数有界；总览与失败重试在设置页及漫画Popup。版本将升至漫画0.9.0，以便确认新旧构建。Node6项状态机回归、后台约89项定向回归和17项内容页安全测试已通过，最终构建/真实快速翻页关闭页测试待做。
