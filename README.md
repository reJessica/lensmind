# 灵眸 LensMind

多模态交互智能摄影系统，面向室内人像拍摄。系统把实时视觉、本地语音识别、大模型摄影建议、语音播报与设备控制整合到同一个 Web 工作台，支持取景、构图指导、拍摄、裁剪和下载。

前端使用原生 HTML、CSS 和 JavaScript，由 Spring Boot 提供页面和接口。视觉与 ASR 在本机运行；LLM 和默认 TTS 通过后端调用 API。

## 界面预览

首页提供拍摄入口，以及拍摄、选片、设置导航。

![灵眸 LensMind 首页](docs/images/home.jpg)

| 模型连接 | 本地语音识别 |
| --- | --- |
| ![模型连接设置](docs/images/model-settings.jpg) | ![本地 ASR 设置](docs/images/local-asr.jpg) |

## 功能与使用流程

1. **开始取景**：首页点击「开始拍摄」，允许摄像头访问。拍摄页显示实时画面、人物检测、构图目标和设备状态。
2. **配置模型与语音**：进入「设置」，连接摄影模型、保存 TTS 配置并检查本地 ASR。返回拍摄页后，点击麦克风开启收听。
3. **提出拍摄要求**：通过文字或语音设置画幅、景别和人物位置，例如「人物在右下四格的半身照」。普通摄影咨询由 LLM 回答，开启朗读后交给 TTS 播放。
4. **调整与拍摄**：在画面中拖动、缩放裁剪框，或使用机位微调。说「拍摄」或按快门，按 0、3、5 秒设置拍照。
5. **选片与导出**：点击「完成拍摄」进入选片页，查看原片、修改裁剪，分别下载原片和成片。

| 功能 | 最终版本实现 |
| --- | --- |
| 实时取景与视觉 | 摄像头预览；SSD MobileNet 人物检测、YuNet 头部定位、MediaPipe Pose 姿态关键点；人物编号与独立九宫格目标 |
| 构图与裁剪 | 居中、左右三分和任意九宫格组合；半身、全身参考；原比例、1:1、4:3、3:4、16:9、9:16；拖框、缩放、预览与撤销 |
| 语音交互 | 本地流式中文 ASR，中间文字实时回显，最终句触发指令；支持拍摄、停止、清空和人物动作确认 |
| 摄影助手 | 文字与当前画面分析、摄影建议、单条动作指导；回答可由 TTS 朗读 |
| 参考图指导 | 选择图片生成拍摄方案，一键应用画幅、景别和构图；显示人物站位框，对齐后提示参考姿势 |
| 设备接入 | 二维模拟、SO-101 MuJoCo 三维仿真；SO-101 实机校准、采样范围内的左右/俯仰微调及视觉引导自动构图 |
| 照片管理 | 最多保留本次 12 张照片，查看原片与成片、再次裁剪并分别下载 JPEG |

数字裁剪只改变保留的画面范围。「放大一点」默认数字裁剪；「相机靠近一点」属于机位调整。普通快门不以人物占比、景别或站稳判断作为门槛，仍检查相机、设备停稳及停止状态。参考图指导有独立的站位与动作确认流程，点击「结束指导」可返回普通拍摄。

照片保存在当前标签页内存中，刷新或关闭页面会清空，请及时下载。停止按钮和 `Esc` 会取消倒计时、收听与播报，并优先向控制端发送停止请求。

## 安装与启动

### 环境

| 组件 | 要求 |
| --- | --- |
| Java | JDK 17 或以上；Maven Wrapper 已包含在仓库中 |
| Python | 3.12，用于本地 ASR；固定依赖见 [asr/requirements.txt](asr/requirements.txt) |
| Git LFS | 用于获取本地 Zipformer 权重 |
| 浏览器 | 推荐 Chrome 或 Edge，通过 localhost 或 HTTPS 使用摄像头和麦克风 |
| 可选开发工具 | Node.js 20+，仅用于前端测试；应用无需前端构建或数据库 |

克隆项目并下载必要模型权重：

```bash
git clone https://github.com/reJessica/lensmind.git
cd lensmind
git lfs install
git lfs pull
```

macOS / Linux：

```bash
./mvnw spring-boot:run
```

Windows PowerShell：

```powershell
.\mvnw.cmd spring-boot:run
```

打开 <http://localhost:8080>。首次启动需要联网下载 Maven 依赖。本地 ASR 随 Spring Boot 自动准备 `.venv-asr`、安装固定 Python 依赖并加载模型；首次准备最多等待约 3 分钟，之后复用环境。模型权重需提前通过 Git LFS 获取。

设置页「语音与播报 → 麦克风与识别」可查看 ASR 状态。找不到 Python 时，把 `LENSMIND_ASR_PYTHON` 设为解释器完整路径。故障处理和手动启动见 [本地 ASR 说明](docs/LOCAL_ASR.md)。

| 服务 | 默认地址或端口 |
| --- | --- |
| Web 与后端 API | `127.0.0.1:8080` |
| 本地 ASR | `127.0.0.1:9001` |
| SO-101 MuJoCo 仿真 | `127.0.0.1:8765` |
| SO-101 实机控制桥 | `127.0.0.1:8767` |

8080 已有本项目服务时直接访问。需要换 Web 端口，可在 macOS / Linux 使用 `PORT=8081 ./mvnw spring-boot:run`；PowerShell 先设置 `$env:PORT = '8081'` 再启动。

打包与运行：

```bash
./mvnw package
java -jar target/lensmind-0.0.1-SNAPSHOT.jar
```

使用 JAR 时仍从项目根目录启动，以便读取 `models/`、`asr/` 和 `scripts/`；也可用 `LENSMIND_ASR_PROJECT_DIR` 指定仓库路径。Windows 使用 `mvnw.cmd` 运行对应 Maven 命令。

## 模型与设置

| 模块 | 默认模型与部署 |
| --- | --- |
| LLM / 视觉分析 | 汇云 `qwen3.5-27b`，基础地址 `https://zgc.apihy.com/v1` |
| ASR | 本地 `sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30`，CPU 推理、16 kHz 单声道 |
| TTS | UniAPI `gemini-3.8-flash-lite-tts`，音色 `Kore` |

ASR 固定本地，不提供云端或浏览器切换。TTS 默认保持 Gemini；设置页保留备用模型及手选播报方式，失败不自动切换。

设置页按「取景与拍摄」「模型连接」「语音与播报」「SO-101 机械臂」「服务状态」五类组织；语音设置再分播报体验、麦克风与识别、播报服务。

- **模型连接**：选择默认汇云方案，填写对应 API Key，点击「测试并连接」。`/v1/models` 是模型列表地址，调用基础地址填写 `/v1`。连接测试会发送测试图片并计入调用次数。其他预设包括百炼、致远一号及自定义 OpenAI 兼容接口。
- **播报服务**：选择 UniAPI 和默认 Gemini TTS，填写 UniAPI Key，点击「保存语音配置」；无需百炼账号或 Workspace ID。若已在本机配置 `lensmind.uniapi-key`，此处可留空。保存不调用模型，点击「试听播报」才生成音频。
- **播报体验**：开启「朗读回答与指导」，设置音量和语速。助手回答无需开启麦克风也可朗读；播放时暂停识别，结束后恢复。
- **取景与拍摄**：设置九宫格、裁剪框显示和倒计时。普通偏好自动保存在当前浏览器。

本机配置示例为 [config/ai-local.example.properties](config/ai-local.example.properties)。需要本机 TTS Key 时复制为 `config/ai-local.properties` 并填写，该文件已被 Git 忽略；保留已有配置，不要覆盖。页面提交后密钥输入框清空，凭据由后端会话临时保管 30 分钟；密钥不写入浏览器持久存储。

模型连接后的文字和语音转写由后端发送给所选 LLM；分析当前画面发送裁剪快照，生成参考图方案发送所选参考图。麦克风音频留在本地 ASR，云端 TTS 接收待朗读文本。云端调用共享每进程默认 50 次尝试、并发 2，无自动重试；LLM 与 TTS 分别计次，本地 ASR 不占次数。通过 `LENSMIND_MAX_LIVE_CALLS` 调整后需重启后端，费用以服务商账单为准。

工作台使用设置页激活的摄影与语音会话；旧版 `/api/ai/command`、`/api/ai/vision`、`/api/ai/asr`、`/api/ai/tts` 保留兼容，默认 `MOCK`。旧模式不改变工作台主动启用的云端会话。接口、固定预设与排错见 [API 文档](docs/API.md)、[模型接入](docs/MODEL_HANDOFF.md)、[模型预设](docs/MODEL_PRESETS.md)。

## 参考图与机械臂计划

在摄影助手中展开「画面分析与参考图」，选择 JPG、PNG 或 WebP，点击「生成拍摄方案」，再「应用方案并开始指导」。页面应用推荐画幅、景别和目标区域，在取景中显示人物站位虚线框。开启朗读后根据本地视觉结果提示站位，对齐后给出一条姿势建议；完成动作确认后拍摄。

LLM 普通分析采用双输出：`feedback` 用于页面反馈和 TTS；`controlPlan` 保存为独立 JSON。页面提供计划预览和下载，文件位于 `data/control-plans/lensmind-plan-<计划ID>.json`。

```json
{ "type": "MOVE", "direction": "LEFT", "step": 1 }
```

普通 LLM 计划一次最多一个微调动作，有效期 60 秒；`step: 1` 表示设备接口的一次微调，实际单位由适配器决定。计划可预览和下载，目录中的 JSON 不会自动重放。

实机已接管且腕部取景、校准和设备状态就绪时，明确的人物构图请求可自动执行视觉计划。LLM 识别目标人物和居中、左三分、右三分等要求，本地检测根据新取景计算每一步方向；每步停稳后再读取新画面。视觉计划绑定当前会话、画面和动作版本，每个计划仅执行一次。每轮最多 240 步或 5 分钟，其中左右微调最多 30 步；含俯仰连续 4 步无改善时结束，停止、目标丢失、画幅变化、越界或超时也会结束本轮。其他设备模式只生成计划，手动控制和停止继续独立可用。协议字段与执行校验见 [机械臂 JSON 对接](docs/MOTION_PLAN_HANDOFF.md)。

## 摄像头与设备

默认 `LENSMIND_DEVICE_BACKEND=mock` 使用二维模拟设备，页面主取景来自电脑摄像头。浏览器按提示授权；配置了腕部摄像头名称后使用指定设备。

### SO-101 MuJoCo 三维仿真

需要 Python 3.12、MuJoCo 4.0.0、NumPy、Pillow、可用 OpenGL，以及课程提供的完整 `SO101` 模型目录（`scene.xml`、机械臂 XML 和网格资源）。先在课程 `lerobot` 环境启动：

```bash
python simulation/so101_server.py --scene '/你的课程目录/SO101/scene.xml'
```

另一个终端启动 Web 服务。macOS / Linux：

```bash
LENSMIND_DEVICE_BACKEND=mujoco ./mvnw spring-boot:run
```

Windows PowerShell：

```powershell
$env:LENSMIND_DEVICE_BACKEND = 'mujoco'
.\mvnw.cmd spring-boot:run
```

页面「SO-101 仿真视角」显示腕部相机和机械臂外部视角，主取景与照片仍来自电脑摄像头。仿真支持左右转向、前后平移、升降和俯仰；一次分别为 1°、5 mm、5 mm、1°，控制端校验可达性与范围。默认端口 8765，可同时修改服务的 `--port` 和 `LENSMIND_MUJOCO_PORT`。

### SO-101 实机接口

实机使用 USB 串口连接从臂，USB 腕部摄像头负责取景，Python 控制桥连接网页后端。接口支持校准、中立位确认与接管、采样范围内的左右和俯仰微调、停止及卸力。四向控制使用现场采样边界，前后与升降平移仍属于仿真能力。

1. 在连接机械臂的电脑上安装课程 LeRobot 环境，用 `python scripts/calibrate_so101.py --list-ports` 确认串口。
2. 复制 [实机配置模板](config/so101.env.example) 为项目根目录的 `.env.so101.local`，填写串口、校准文件、Python、腕部摄像头名称及本机生成的控制 Token。控制桥与网页使用相同的 `LENSMIND_SO101_TOKEN`。
3. 通过 TRAE「LensMind SO-101 实机」启动网页。在「设置 → SO-101 机械臂」开始校准，复制页面命令到另一个终端执行，托稳机械臂并按提示手动摆位；回网页核验结果。校准时释放被控制桥占用的串口。
4. 舵机卸力时运行 `python scripts/sample_so101_yaw.py --four-way --port <串口> --calibration <校准文件> --output <采样文件>`，依次示范中立位、底座左右和腕部俯仰。每次从中立位开始，在校准范围内采样。旧左右采样仍兼容；重新校准后重新采样。
5. 启动 `python scripts/so101_voice_control.py --port <串口> --calibration <校准文件> --poses <采样文件> --listen 8767 --start-stopped`。开启指定腕部摄像头，托稳机械臂至采样中立位，在设置页点击「确认中立位并启用语音控制（舵机上扭矩）」。确认保持稳定后再撤去支撑；若姿态持续偏离，托稳、停止并卸力后重新选择紧凑姿态采样。拍摄页可说「相机向左转一点」「镜头向上」或「停止」。

明确的左右或俯仰口令会优先执行一次微调，即使摄影模型已连接。四向采样的底座单步为 18 个编码器刻度、腕部为 6 个刻度；旧左右采样的底座单步为 6 个刻度。更换轴前按采样要求回到中立附近；要保留俯仰再左右转，可在卸力后用采样脚本 `--supplement <原四向采样文件>` 补采抬头、低头姿态下的左右范围，使用独立输出文件。控制端按共用边界校验，组合口令先完成俯仰并停稳，再转底座。

停止会锁定后续移动，舵机仍保持姿态；卸力前用稳固支撑物托住机械臂，在设置页选择「结束操控并卸力」。重新接管需再次确认中立位。校准、采样、Token 和本机连接配置不提交仓库。自定义控制桥端口时，同时修改 `--listen` 和 `LENSMIND_SO101_BRIDGE_PORT`。

## 项目结构

```text
src/main/java/com/example/lensmind/
  ai/          摄影会话、模型调用、本地 ASR、TTS 与控制计划
  api/         设备、校准和兼容模型接口
  control/     二维模拟、MuJoCo 和 SO-101 设备适配
  vision/      人物、人脸与姿态检测
src/main/resources/static/
  index.html   首页、拍摄、选片与设置
  js/          页面、视觉、语音、参考图与裁剪逻辑
  css/         页面主题和响应式样式
models/        固定视觉模型与 Git LFS 管理的 ASR 权重
asr/           本地流式 ASR 服务与固定依赖
simulation/    SO-101 MuJoCo 服务
scripts/       模型准备、验证、实机校准与控制工具
config/        本机配置示例
docs/          接口、安装、设备与模型接入文档
```

## 测试与复现

```bash
./mvnw verify
node --test tests/frontend.test.mjs tests/assistant-voice.test.mjs
.venv-asr/bin/python -m unittest discover -s asr -p 'test_*.py'
```

Windows 的 ASR 测试解释器为 `.\.venv-asr\Scripts\python.exe`。CI 使用 Java 17、Node.js 22、Python 3.12，执行 Java 打包测试、前端测试和 ASR 假模型协议测试；不下载 ASR 权重或调用付费模型。

预训练模型来源、版本和许可见 [视觉模型清单](models/README.md) 及 [ASR 权重来源](models/sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30/SOURCE.md)。测试人像来源见 [图片署名](docs/samples/ATTRIBUTION.md)。首页人物图来自 TOONHUB，字体许可随 `static/assets/` 保留。

## 团队协作

组长个人开发分支为 `ya.liu`，组员使用各自已有分支，`main` 用于整合。修改前阅读 [AGENT.md](AGENT.md) 和 [协作说明](docs/CONTRIBUTING.md)，AI 自动发现入口为 [AGENTS.md](AGENTS.md)。功能、配置或启动方式变化时同步 README 正文；作者、修改内容和验证情况记录在 Git 提交或 PR 中。提交、推送和合并按当前任务授权执行。

历史在 2026 年 11 月 30 日清理后，已有克隆请先将未提交修改备份到仓库外，再重新克隆并切换到各自同名分支。不要合并或推送旧分支历史，以免恢复已经移除的材料。
