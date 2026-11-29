package com.example.lensmind.ai;

import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;

/** Writes proposals only. No device gateway or actuator is called here. */
@Component
class MotionPlanStore {
    record Plan(String schemaVersion, String planId, String createdAt, String expiresAt, String status,
                boolean executed, String sceneSha256, Long frameId, Long frameCapturedAt, List<AiModelClient.MotionAction> actions) {}
    record Document(String fileName, String downloadUrl, Plan plan) {}
    private record Stored(String owner, Document document, byte[] bytes, String revision, boolean claimed) {}
    private final Path directory;
    private final Map<String, Stored> entries = new LinkedHashMap<>();
    private final JsonMapper mapper = JsonMapper.builder().build();

    MotionPlanStore(@Value("${lensmind.ai.control-plan-dir:data/control-plans}") String directory) {
        this.directory = Path.of(directory).toAbsolutePath().normalize();
    }

    private static final Pattern CAMERA = Pattern.compile("相机|镜头|机位|机械臂");
    private static final Pattern BLOCKED = Pattern.compile(
            "不要|不用|不必|请勿|别|不许|禁止|停止|停下|急停|怎么|如何|为什么|能不能|是否|可以吗|会不会|[?？]|放大|缩小|数字裁剪|或者|还是|假如|如果|假设");
    private static final Pattern MOVEMENT = Pattern.compile("向|往|朝|转|移|调|抬头|低头|靠近|远离|升高|降低|前进|后退|用(?:相机|镜头|机位|机械臂)");
    private static final Pattern PERSON_FRAMING = Pattern.compile(
            "(?:人物|被摄者|我).{0,16}(?:居中|中间|中央|三分|左侧|右侧)");
    private static final Pattern EXPLICIT_YAW = Pattern.compile(
            "^(?:请你|请|帮我)?(?:把|让|将)?(?:相机|镜头|机位|机械臂)(?:向|往|朝)?"
            + "(左|右)(?:转|微转|转动|微调|调整|移|移动|(?=一点|一下|一小步))(?:一点|一下|一小步)?"
            + "(?:(?:来|以|并)?(?:让|把|将)(?:我|人物[0-9一二三四五六七八九]*号?|被摄者)"
            + "(?:在画面[里中]?)?(?:(?:放|移|调)(?:到|至)(?:画面)?(?:的)?(?:居中|中间|中央)|居中)"
            + "|来?拍(?:摄)?我居中的画面)?$");

    private static String motionText(String prompt) {
        return CommandPolicy.normalize(prompt).replace("機械臂", "机械臂")
                .replace("請", "请").replace("幫", "帮").replace("讓", "让").replace("將", "将")
                .replace("轉", "转").replace("動", "动").replace("調", "调").replace("點", "点")
                .replace("畫", "画").replace("間", "间").replace("縮", "缩").replace("別", "别");
    }

    static boolean motionRequested(String prompt) {
        String text = motionText(prompt);
        return CAMERA.matcher(text).find() && MOVEMENT.matcher(text).find() && !BLOCKED.matcher(text).find();
    }

    static boolean needsSceneForMotion(String prompt) {
        return explicitYaw(prompt) == null && PERSON_FRAMING.matcher(motionText(prompt)).find();
    }

    private static String explicitYaw(String prompt) {
        var match = EXPLICIT_YAW.matcher(motionText(prompt).replaceAll("[\\s，,。！!]", ""));
        if (!match.matches()) return null;
        return "左".equals(match.group(1)) ? "LEFT" : "RIGHT";
    }

    synchronized Document save(String owner, String prompt, String scene, List<AiModelClient.MotionAction> proposed) {
        List<AiModelClient.MotionAction> actions = List.of();
        if (motionRequested(prompt)) {
            String direction = explicitYaw(prompt);
            if (direction != null) {
                actions = List.of(new AiModelClient.MotionAction("MOVE", direction, 1));
            } else if (scene != null || !needsSceneForMotion(prompt)) {
                actions = List.copyOf(proposed);
            }
        }
        return persist(owner, scene, null, null, actions, null);
    }

    synchronized Document saveVisual(String owner, String scene, long frameId, long frameCapturedAt, String direction, String revision) {
        List<AiModelClient.MotionAction> actions = direction == null ? List.of()
                : List.of(new AiModelClient.MotionAction("MOVE", direction, 1));
        return persist(owner, scene, frameId, frameCapturedAt, actions, revision);
    }

    private Document persist(String owner, String scene, Long frameId, Long frameCapturedAt,
                             List<AiModelClient.MotionAction> actions, String revision) {
        if (actions.size() > 1) throw AiException.badOutput();
        for (var action : actions) {
            if (!"MOVE".equals(action.type()) || action.step() != 1
                    || !Set.of("LEFT", "RIGHT", "UP", "DOWN", "FORWARD", "BACKWARD", "PITCH_UP", "PITCH_DOWN").contains(action.direction()))
                throw AiException.badOutput();
        }
        String id = UUID.randomUUID().toString();
        Instant now = Instant.now();
        try {
            String hash = scene == null ? null : HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(scene.getBytes(StandardCharsets.UTF_8)));
            Plan plan = new Plan("lensmind.motion.v1", id, now.toString(), now.plusSeconds(60).toString(), actions.isEmpty() ? "NO_ACTION" : "PROPOSED", false, hash, frameId, frameCapturedAt, actions);
            String file = "lensmind-plan-" + id + ".json";
            Document document = new Document(file, "/api/ai/control-plans/" + id, plan);
            byte[] bytes = mapper.writerWithDefaultPrettyPrinter().writeValueAsBytes(plan);
            Files.createDirectories(directory);
            Path temporary = Files.createTempFile(directory, ".lensmind-plan-", ".tmp");
            try {
                Files.write(temporary, bytes);
                try { Files.move(temporary, directory.resolve(file), StandardCopyOption.ATOMIC_MOVE); }
                catch (AtomicMoveNotSupportedException e) { Files.move(temporary, directory.resolve(file)); }
            } finally { Files.deleteIfExists(temporary); }
            entries.put(id, new Stored(owner, document, bytes, revision, false));
            while (entries.size() > 128) {
                String oldest = entries.keySet().iterator().next();
                Files.deleteIfExists(directory.resolve(entries.remove(oldest).document.fileName));
            }
            return document;
        } catch (Exception e) { throw new AiException(500, "无法保存机械臂计划文件，请检查计划目录写入权限。"); }
    }

    record Execution(Plan plan, String revision) {}

    synchronized Execution claim(String owner, String id) {
        Stored entry = entries.get(id);
        if (entry == null || !entry.owner.equals(owner)) throw new AiException(404, "未找到本次会话的机械臂计划。");
        Plan plan = entry.document.plan();
        if (entry.claimed || entry.revision == null || plan.actions().size() != 1
                || plan.frameCapturedAt() == null || System.currentTimeMillis() - plan.frameCapturedAt() > 1500) {
            throw new AiException(409, "计划已使用、已过期或生成时实机未接管。");
        }
        entries.put(id, new Stored(owner, entry.document, entry.bytes, entry.revision, true));
        return new Execution(plan, entry.revision);
    }

    synchronized Document markExecuted(String id, Execution execution) {
        var plan = execution.plan();
        var completed = new Plan(plan.schemaVersion(), id, plan.createdAt(), plan.expiresAt(), "EXECUTED",
                true, plan.sceneSha256(), plan.frameId(), plan.frameCapturedAt(), plan.actions());
        String file = "lensmind-plan-" + id + ".json";
        var document = new Document(file, "/api/ai/control-plans/" + id, completed);
        Stored entry = entries.get(id);
        if (entry != null) {
            try {
                byte[] bytes = mapper.writerWithDefaultPrettyPrinter().writeValueAsBytes(completed);
                Path temporary = Files.createTempFile(directory, ".lensmind-plan-", ".tmp");
                try {
                    Files.write(temporary, bytes);
                    try { Files.move(temporary, directory.resolve(file), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING); }
                    catch (AtomicMoveNotSupportedException e) { Files.move(temporary, directory.resolve(file), StandardCopyOption.REPLACE_EXISTING); }
                } finally { Files.deleteIfExists(temporary); }
                entries.put(id, new Stored(entry.owner, document, bytes, entry.revision, true));
            } catch (Exception e) {
                throw new AiException(500, "实机已完成动作，但未能保存执行结果。已停止继续规划。");
            }
        }
        return document;
    }

    synchronized byte[] read(String owner, String id) {
        Stored entry = entries.get(id);
        if (entry == null || !entry.owner.equals(owner)) throw new AiException(404, "未找到本次会话的机械臂计划。");
        return entry.bytes.clone();
    }
}
