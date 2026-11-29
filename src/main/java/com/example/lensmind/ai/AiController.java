package com.example.lensmind.ai;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpSession;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.net.InetAddress;
import java.net.URI;
import java.time.Instant;
import java.util.Base64;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

@RestController("photographyAiController")
@RequestMapping(value = "/api/ai", produces = MediaType.APPLICATION_JSON_VALUE)
class AiController {
    private static final int MAX_IMAGE_LENGTH = 1_200_000;
    private static final String SESSION_ATTRIBUTE = AiController.class.getName() + ".connection";
    private static final Set<String> LOCAL_HOSTS = Set.of("127.0.0.1", "localhost", "::1", "[::1]");
    private final AiModelClient client;
    private final ObjectMapper mapper;
    private final MotionPlanStore plans;
    private static final long MAX_PLAN_FRAME_AGE_MS = 1500;
    private static final double CENTER_TOLERANCE = 0.06;
    @Value("${lensmind.device.backend:mock}")
    private String deviceBackend = "mock";
    @Autowired(required = false)
    private com.example.lensmind.control.DeviceGateway deviceGateway;
    @Autowired(required = false)
    private com.example.lensmind.api.DeviceController deviceController;

    private record Connected(String id, AiModelClient.Connection model) {}

    AiController(AiModelClient client, ObjectMapper mapper) {
        this(client, mapper, null);
    }

    @Autowired
    AiController(AiModelClient client, ObjectMapper mapper, MotionPlanStore plans) {
        this.client = client; this.mapper = mapper; this.plans = plans;
    }

    @GetMapping("/session")
    ResponseEntity<?> status(HttpServletRequest request) {
        requireLocal(request);
        return success(describe(connected(request)));
    }

    @PostMapping("/session")
    ResponseEntity<?> connect(HttpServletRequest request) {
        requireLocal(request);
        JsonNode details = body(request, 12_000);
        var model = client.connection(field(details, "baseUrl"), field(details, "model"), field(details, "apiKey"));
        HttpSession session = request.getSession();
        session.setMaxInactiveInterval(30 * 60);
        client.check(model);
        var connection = new Connected(UUID.randomUUID().toString(), model);
        try {
            synchronized (session) {
                session.setAttribute(SESSION_ATTRIBUTE, connection);
            }
        } catch (IllegalStateException e) {
            throw new AiException(409, "连接测试期间会话已关闭，请重新连接。");
        }
        return success(describe(connection));
    }

    @DeleteMapping("/session")
    ResponseEntity<?> disconnect(HttpServletRequest request) {
        requireLocal(request);
        HttpSession session = request.getSession(false);
        if (session != null) session.removeAttribute(SESSION_ATTRIBUTE);
        return success(describe(null));
    }

    @PostMapping("/analyze")
    ResponseEntity<?> analyze(HttpServletRequest request) {
        requireLocal(request);
        Connected connection = connected(request);
        if (connection == null) throw new AiException(409, "尚未连接模型或连接已过期，请重新连接。");
        JsonNode input = body(request, MAX_IMAGE_LENGTH * 2 + 10_000);
        if (!connection.id().equals(field(input, "connectionId"))) {
            throw new AiException(409, "接收图片的模型连接已变更，请确认后再试。");
        }
        String prompt = field(input, "prompt").strip();
        if (prompt.length() > 500) throw new AiException(400, "拍摄要求最多 500 字。");
        if ("reference-plan".equals(field(input, "mode"))) {
            if (input.path("reference").isMissingNode()) throw new AiException(400, "请先选择参考图。");
            String reference = validateImage(field(input, "reference"));
            if (connected(request) != connection) throw new AiException(409, "模型连接已过期或变更，请确认后再试。");
            var plan = client.planReference(connection.model(), prompt, reference);
            if (connected(request) != connection) throw new AiException(409, "模型会话已变化，丢弃本次结果。");
            return success(Map.of("referencePlan", plan));
        }
        boolean assistant = "assistant".equals(field(input, "mode"));
        if (assistant && prompt.isBlank()) throw new AiException(400, "请填写要交给摄影助手的问题。");
        String scene = assistant && input.path("scene").isMissingNode() ? null : validateImage(field(input, "scene"));
        String reference = input.path("reference").isMissingNode() ? null : validateImage(field(input, "reference"));
        if (scene == null && reference != null) throw new AiException(400, "对照参考图需要当前取景。");
        if (connected(request) != connection) throw new AiException(409, "模型连接已过期或变更，请确认后再试。");
        var result = assistant ? client.assist(connection.model(), prompt, scene, reference)
                : client.analyze(connection.model(), prompt, scene, reference);
        if (connected(request) != connection) throw new AiException(409, "模型会话已变化，丢弃本次结果。");
        if (plans == null) return success(result);
        var document = plans.save(request.getSession().getId(), prompt, scene, result.actions());
        var reply = new java.util.LinkedHashMap<String, Object>();
        String feedback = result.feedback();
        if (!document.plan().actions().isEmpty()) {
            feedback = "已生成一步机位调整计划，尚未执行。";
        } else if (MotionPlanStore.motionRequested(prompt)) {
            feedback = scene == null && MotionPlanStore.needsSceneForMotion(prompt)
                    ? "未生成机械臂动作。请等腕部取景就绪，再要求相机调整人物位置。"
                    : "未生成机械臂动作。要按画面调整，请说明想拍谁、希望人物在画面哪里。";
        } else if (!result.actions().isEmpty() || feedback.contains("等待控制端")
                || feedback.matches("(?s).*已生成.{0,30}(?:计划|动作).*")) {
            feedback = "未生成机械臂动作。要按画面调整，请说明想拍谁、希望人物在画面哪里。";
        }
        reply.put("summary", result.summary()); reply.put("feedback", feedback);
        reply.put("observations", result.observations()); reply.put("targets", result.targets());
        reply.put("steps", result.steps()); reply.put("settings", result.settings());
        reply.put("controlPlan", document);
        return success(reply);
    }

    @PostMapping("/framing-intent")
    ResponseEntity<?> resolveFraming(HttpServletRequest request) {
        requireLocal(request);
        Connected connection = connected(request);
        if (connection == null) throw new AiException(409, "尚未连接摄影模型，请到设置重新连接。");
        JsonNode input = body(request, MAX_IMAGE_LENGTH + 10_000);
        if (!connection.id().equals(field(input, "connectionId"))) throw new AiException(409, "摄影模型连接已变更。");
        String prompt = field(input, "prompt").strip();
        if (prompt.isBlank() || prompt.length() > 500) throw new AiException(400, "请提供 500 字以内的构图需求。");
        if (CommandPolicy.normalize(prompt).matches("(?s).*(停止|停下|急停|不要|不用|不必|不许|别动|如果|假设|假如).*")) return success(Map.of("resolved", false));
        String scene = validateImage(field(input, "scene"));
        var items = input.path("people");
        if (!items.isArray() || items.size() < 1 || items.size() > 8) throw new AiException(400, "当前取景中没有可用的人物编号。");
        var people = new java.util.ArrayList<AiModelClient.VisiblePerson>();
        var ids = new java.util.HashSet<Integer>();
        for (var item : items) {
            var id = item.path("id");
            if (!id.isIntegralNumber() || !id.canConvertToInt() || id.asInt() < 1 || !ids.add(id.asInt())) {
                throw new AiException(400, "人物编号无效。");
            }
            double x = frameRatio(item.path("x"));
            double y = frameRatio(item.path("y"));
            double width = frameRatio(item.path("width"));
            double height = frameRatio(item.path("height"));
            if (width == 0 || height == 0 || x + width > 1.00001 || y + height > 1.00001) {
                throw new AiException(400, "人物框超出当前取景。");
            }
            people.add(new AiModelClient.VisiblePerson(id.asInt(), x, y, width, height));
        }
        var intent = client.framingIntent(connection.model(), prompt, scene, people);
        if (connected(request) != connection) throw new AiException(409, "模型会话已变化，丢弃本次构图结果。");
        if (intent == null) return success(Map.of("resolved", false));
        return success(Map.of("resolved", true, "personId", intent.personId(), "composition", intent.composition()));
    }

    private static double frameRatio(JsonNode value) {
        if (!value.isNumber() || !(value.asDouble() >= 0 && value.asDouble() <= 1)) {
            throw new AiException(400, "人物框坐标无效。");
        }
        return value.asDouble();
    }

    @PostMapping("/control-plans/center")
    ResponseEntity<?> centerPlan(HttpServletRequest request) {
        requireLocal(request);
        JsonNode input = body(request, MAX_IMAGE_LENGTH + 1024);
        String scene = validateImage(field(input, "scene"));
        var frameId = input.path("frameId");
        var timestamp = input.path("frameCapturedAt");
        var x = input.path("x");
        var y = input.path("y");
        if (!frameId.isIntegralNumber() || frameId.asLong() < 1 || !timestamp.isIntegralNumber()
                || !x.isNumber() || !y.isNumber()
                || !(x.asDouble() >= 0 && x.asDouble() <= 1 && y.asDouble() >= 0 && y.asDouble() <= 1)) {
            throw new AiException(400, "缺少有效的人物位置或取景帧信息。");
        }
        long now = System.currentTimeMillis();
        long captured = timestamp.asLong();
        if (captured < now - MAX_PLAN_FRAME_AGE_MS || captured > now) {
            throw new AiException(409, "取景已过期，请等人物检测更新后再试。");
        }
        String composition = field(input, "composition");
        double target = switch (composition) {
            case "", "center" -> .5;
            case "left" -> 1.0 / 3;
            case "right" -> 2.0 / 3;
            default -> throw new AiException(400, "不支持的构图位置。");
        };
        double horizontal = x.asDouble() - target;
        double vertical = y.asDouble() - 0.5;
        boolean needsHorizontal = Math.abs(horizontal) > CENTER_TOLERANCE;
        boolean needsVertical = Math.abs(vertical) > CENTER_TOLERANCE;
        boolean realCamera = "so101".equals(deviceBackend);
        boolean canPitch = "mujoco".equals(deviceBackend);
        String revision = null;
        if (realCamera && deviceGateway != null) {
            var device = deviceGateway.status();
            if (!device.connected()) throw new AiException(409, "实机状态异常，暂停生成机位计划。");
            if ("IDLE".equals(device.state()) && Boolean.TRUE.equals(device.torqueHeld())) revision = device.motionRevision();
            canPitch = device.directions() != null && device.directions().contains("PITCH_UP")
                    && device.directions().contains("PITCH_DOWN");
        }
        String direction = null;
        if (canPitch && needsVertical && (realCamera || Math.abs(vertical) > Math.abs(horizontal))) {
            direction = vertical < 0 ? "PITCH_UP" : "PITCH_DOWN";
        } else if (needsHorizontal) {
            // The mounted wrist camera shifts the image opposite to the simulator for a yaw command.
            boolean moveLeft = realCamera ? horizontal > 0 : horizontal < 0;
            direction = moveLeft ? "LEFT" : "RIGHT";
        }
        String feedback = direction != null ? "已按当前取景生成一步机位调整计划，尚未执行。"
                : needsVertical ? "人物已水平居中，当前设备暂未开放俯仰调整。"
                : "人物已到达所需构图位置，无需调整机位。";
        var plan = plans.saveVisual(request.getSession().getId(), scene, frameId.asLong(), captured, direction, revision);
        return success(Map.of("feedback", feedback, "summary", feedback, "steps", java.util.List.of(),
                "observations", java.util.List.of(), "targets", java.util.List.of(), "controlPlan", plan));
    }

    @PostMapping("/control-plans/{id}/execute")
    ResponseEntity<?> executeCenterPlan(@PathVariable String id, HttpServletRequest request) {
        requireLocal(request);
        if (plans == null || deviceController == null || request.getSession(false) == null
                || !id.matches("[a-f0-9-]{36}")) {
            throw new AiException(404, "未找到本次会话的机械臂计划。");
        }
        var execution = plans.claim(request.getSession(false).getId(), id);
        var action = execution.plan().actions().get(0);
        var device = deviceController.executeVisualStep(action.direction(), action.step(), execution.revision(),
                execution.plan().frameCapturedAt());
        if (!device.connected() || !"IDLE".equals(device.state()) || !Boolean.TRUE.equals(device.torqueHeld())) {
            throw new AiException(409, "未确认实机已完成微调，自动构图已中断。");
        }
        return success(Map.of("device", device, "controlPlan", plans.markExecuted(id, execution)));
    }

    @GetMapping("/control-plans/{id}") ResponseEntity<byte[]> downloadPlan(@PathVariable String id, HttpServletRequest request) {
        requireLocal(request);
        if (plans == null || request.getSession(false) == null || !id.matches("[a-f0-9-]{36}"))
            throw new AiException(404, "未找到本次会话的机械臂计划。");
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).contentType(MediaType.APPLICATION_JSON)
                .header("Content-Disposition", "attachment; filename=\"lensmind-plan-" + id + ".json\"")
                .body(plans.read(request.getSession().getId(), id));
    }

    @ExceptionHandler(AiException.class)
    ResponseEntity<?> handle(AiException exception) {
        return ResponseEntity.status(exception.status()).cacheControl(CacheControl.noStore()).body(Map.of("message", exception.getMessage()));
    }

    private ResponseEntity<?> success(Object result) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(result);
    }

    private Map<String, Object> describe(Connected connection) {
        if (connection == null) return Map.of("connected", false, "referencePlan", true);
        return Map.of("connected", true, "id", connection.id(), "model", connection.model().model,
                "host", connection.model().endpoint.getHost(), "expiresAt", connection.model().expiresAt,
                "referencePlan", true);
    }

    private Connected connected(HttpServletRequest request) {
        HttpSession session = request.getSession(false);
        if (session == null) return null;
        try {
            synchronized (session) {
                Connected connection = (Connected) session.getAttribute(SESSION_ATTRIBUTE);
                if (connection != null && !Instant.now().isBefore(connection.model().expiresAt)) {
                    session.removeAttribute(SESSION_ATTRIBUTE);
                    return null;
                }
                return connection;
            }
        } catch (IllegalStateException ignored) {
            return null;
        }
    }

    static void requireLocal(HttpServletRequest request) {
        String host = request.getServerName();
        String origin = request.getHeader("Origin");
        String fetchSite = request.getHeader("Sec-Fetch-Site");
        try {
            if (LOCAL_HOSTS.contains(host) && InetAddress.getByName(request.getRemoteAddr()).isLoopbackAddress()
                    && (fetchSite == null || "same-origin".equals(fetchSite) || "none".equals(fetchSite))
                    && (origin == null || sameOrigin(request, URI.create(origin)))) return;
        } catch (IOException | IllegalArgumentException ignored) {
            // 无法验证来源时拒绝请求。
        }
        throw new AiException(403, "模型接入仅限本机打开的灵眸工作台。");
    }

    private static boolean sameOrigin(HttpServletRequest request, URI origin) {
        int port = origin.getPort() == -1 ? ("https".equals(origin.getScheme()) ? 443 : 80) : origin.getPort();
        return request.getScheme().equals(origin.getScheme()) && request.getServerName().equals(origin.getHost())
                && request.getServerPort() == port && origin.getRawUserInfo() == null;
    }

    private JsonNode body(HttpServletRequest request, int limit) {
        try {
            String contentType = request.getContentType();
            if (contentType == null || !MediaType.APPLICATION_JSON.includes(MediaType.parseMediaType(contentType))) {
                throw new AiException(415, "请发送 JSON 请求。");
            }
            byte[] data = request.getInputStream().readNBytes(limit + 1);
            if (data.length > limit) throw new AiException(413, "图片或请求过大，请缩小后重试。");
            JsonNode result = mapper.readTree(data);
            if (result != null && result.isObject()) return result;
        } catch (IOException | IllegalArgumentException | tools.jackson.core.JacksonException ignored) {
            // 不回传解析错误中的原始内容。
        }
        throw new AiException(400, "模型请求格式无效。");
    }

    private String field(JsonNode input, String name) {
        JsonNode value = input.path(name);
        return value.isTextual() ? value.asText() : "";
    }

    private String validateImage(String input) {
        if (input.length() > MAX_IMAGE_LENGTH) throw new AiException(413, "图片过大，请缩小后重试。");
        if (input.startsWith(AiModelClient.JPEG)) {
            try {
                byte[] data = Base64.getDecoder().decode(input.substring(AiModelClient.JPEG.length()));
                if (data.length > 4 && data[0] == (byte) 0xff && data[1] == (byte) 0xd8
                        && data[data.length - 2] == (byte) 0xff && data[data.length - 1] == (byte) 0xd9) return input;
            } catch (IllegalArgumentException ignored) {
                // 图片编码格式无效。
            }
        }
        throw new AiException(400, "图片格式无效，请使用工作台重新生成取景或参考图。");
    }
}
