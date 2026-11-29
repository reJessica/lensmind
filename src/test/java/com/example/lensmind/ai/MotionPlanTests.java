package com.example.lensmind.ai;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpSession;
import tools.jackson.databind.ObjectMapper;
import java.nio.file.*;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class MotionPlanTests {
    private final ObjectMapper json = new ObjectMapper();
    private final AiModelClient.MotionAction left = new AiModelClient.MotionAction("MOVE", "LEFT", 1);

    @Test void bothAssistantAndVisionUseTheDualOutputContract() {
        var client = new AiModelClient(json, "api.openai.com") {
            @Override String complete(Connection connection, String system, String prompt, String scene, String reference, int tokens) {
                assertTrue(system.contains("feedback")); assertTrue(system.contains("actions"));
                assertTrue(system.contains("step 固定为1"));
                return "{\"feedback\":\"建议已生成。\",\"actions\":[]}";
            }
        };
        var connection = client.connection("https://api.openai.com/v1", "test", "fake-key");
        assertEquals("建议已生成。", client.assist(connection, "看看画面", null, null).feedback());
        assertTrue(client.analyze(connection, "分析画面", null, null).actions().isEmpty());
    }

    @Test void feedbackAndActionsAreSeparateAndOldResponsesRemainCompatible() {
        var client = new AiModelClient(json, "api.openai.com");
        var reply = client.guidance("""
                {"feedback":"已生成向左调整计划。","actions":[{"type":"MOVE","direction":"LEFT","step":1}]}
                """);
        assertEquals("已生成向左调整计划。", reply.feedback());
        assertEquals(List.of(left), reply.actions());
        var old = client.guidance("{\"summary\":\"请看镜头。\"}");
        assertEquals("请看镜头。", old.feedback()); assertTrue(old.actions().isEmpty());
    }

    @Test void rejectsJointAnglesCodeBadDirectionsAndLargeOrMultipleSteps() {
        var client = new AiModelClient(json, "api.openai.com");
        for (String actions : List.of("{}", "[{\"type\":\"RUN_CODE\",\"direction\":\"LEFT\",\"step\":1}]",
                "[{\"type\":\"MOVE\",\"direction\":\"JOINT_1\",\"step\":1}]",
                "[{\"type\":\"MOVE\",\"direction\":\"LEFT\",\"step\":2}]",
                "[{\"type\":\"MOVE\",\"direction\":\"LEFT\",\"step\":1.0}]", "[{},{}]")) {
            assertThrows(AiException.class, () -> client.guidance("{\"feedback\":\"调整建议\",\"actions\":" + actions + "}"));
        }
    }

    @Test void persistedJsonIsIndependentOfSpeechAndHasExpiryAndProvenance(@TempDir Path root) throws Exception {
        var store = new MotionPlanStore(root.toString());
        var document = store.save("owner", "相机向左一点", "image-data", List.of(left));
        var plan = json.readTree(store.read("owner", document.plan().planId()));
        assertEquals("lensmind.motion.v1", plan.path("schemaVersion").asString());
        assertEquals("PROPOSED", plan.path("status").asString());
        assertFalse(plan.path("executed").asBoolean());
        assertTrue(plan.path("createdAt").isTextual());
        assertEquals(60, java.time.Duration.between(java.time.Instant.parse(plan.path("createdAt").asString()),
                java.time.Instant.parse(plan.path("expiresAt").asString())).toSeconds());
        assertEquals(64, plan.path("sceneSha256").asString().length());
        assertEquals("LEFT", plan.path("actions").path(0).path("direction").asString());
        assertArrayEquals(store.read("owner", document.plan().planId()), Files.readAllBytes(root.resolve(document.fileName())));
        assertFalse(plan.has("feedback")); assertFalse(plan.has("apiKey")); assertFalse(plan.toString().contains("image-data"));
        assertEquals(404, assertThrows(AiException.class, () -> store.read("other", document.plan().planId())).status().value());
    }

    @Test void cropQuestionsAndHumanGuidanceNeverProduceMotionEvenIfModelRequestsIt(@TempDir Path root) {
        var store = new MotionPlanStore(root.toString());
        for (String text : List.of("人物靠左一点", "放大一点", "相机不要移动", "相机向左可以吗？", "怎么调整镜头", "抬起你的右手")) {
            var document = store.save("owner", text, null, List.of(left));
            assertEquals("NO_ACTION", document.plan().status()); assertTrue(document.plan().actions().isEmpty());
        }
    }

    @Test void explicitYawStillProducesAPlanWhenTheModelOmitsActions(@TempDir Path root) {
        var store = new MotionPlanStore(root.toString());
        var plan = store.save("owner", "镜头向左微调，以将人物2移至中间", "fresh-frame", List.of()).plan();
        assertEquals("PROPOSED", plan.status());
        assertEquals(List.of(left), plan.actions());
        assertFalse(plan.executed());
        assertNotNull(plan.sceneSha256());
        var right = store.save("owner", "請把鏡頭向右轉一點", null, List.of(left)).plan();
        assertEquals("RIGHT", right.actions().get(0).direction());
    }

    @Test void cameraFramingNeedsAFrameAndSubjectOnlyRequestsDoNotMove(@TempDir Path root) {
        var store = new MotionPlanStore(root.toString());
        assertEquals("NO_ACTION", store.save("owner", "移动相机让人物2居中", null, List.of(left)).plan().status());
        assertEquals(List.of(left), store.save("owner", "移动相机让人物2居中", "fresh-frame", List.of(left)).plan().actions());
        assertEquals("NO_ACTION", store.save("owner", "把人物2放到中间", "fresh-frame", List.of(left)).plan().status());
    }

    @Test void wristCameraUsesItsMeasuredHorizontalDirection(@TempDir Path root) {
        var controller = new AiController(mock(AiModelClient.class), json, new MotionPlanStore(root.toString()));
        org.springframework.test.util.ReflectionTestUtils.setField(controller, "deviceBackend", "so101");
        for (var bearing : Map.of(.22, "RIGHT", .78, "LEFT").entrySet()) {
            var frame = Map.<String, Object>of("frameId", 12, "frameCapturedAt", System.currentTimeMillis(),
                    "scene", "data:image/jpeg;base64,/9gA/9k=", "x", bearing.getKey(), "y", .5);
            var reply = (Map<?, ?>) controller.centerPlan(request(frame)).getBody();
            var plan = ((MotionPlanStore.Document) reply.get("controlPlan")).plan();
            assertEquals(bearing.getValue(), plan.actions().get(0).direction());
        }
    }

    @Test void currentFrameDeterminesDirectionAndStaleFrameIsRejected(@TempDir Path root) {
        var controller = new AiController(mock(AiModelClient.class), json, new MotionPlanStore(root.toString()));
        var frame = Map.<String, Object>of("frameId", 12, "frameCapturedAt", System.currentTimeMillis(),
                "scene", "data:image/jpeg;base64,/9gA/9k=", "x", .22, "y", .5);
        var reply = (Map<?, ?>) controller.centerPlan(request(frame)).getBody();
        var plan = ((MotionPlanStore.Document) reply.get("controlPlan")).plan();
        assertEquals(List.of(left), plan.actions());
        assertEquals(12L, plan.frameId());
        assertFalse(plan.executed());
        var stale = new HashMap<>(frame);
        stale.put("frameCapturedAt", System.currentTimeMillis() - 2000);
        assertEquals(409, assertThrows(AiException.class, () -> controller.centerPlan(request(stale))).status().value());

        org.springframework.test.util.ReflectionTestUtils.setField(controller, "deviceBackend", "mujoco");
        var high = new HashMap<>(frame);
        high.put("frameCapturedAt", System.currentTimeMillis());
        high.put("x", .50);
        high.put("y", .12);
        var pitch = (Map<?, ?>) controller.centerPlan(request(high)).getBody();
        assertEquals("PITCH_UP", ((MotionPlanStore.Document) pitch.get("controlPlan")).plan().actions().get(0).direction());
        high.put("frameCapturedAt", System.currentTimeMillis());
        high.put("y", .50);
        var centered = (Map<?, ?>) controller.centerPlan(request(high)).getBody();
        assertEquals("NO_ACTION", ((MotionPlanStore.Document) centered.get("controlPlan")).plan().status());
    }

    @Test void executesFreshVisualPlanOnceAndUpdatesSavedReceipt(@TempDir Path root) throws Exception {
        var store = new MotionPlanStore(root.toString());
        var controller = new AiController(mock(AiModelClient.class), json, store);
        var device = mock(com.example.lensmind.api.DeviceController.class);
        var status = new com.example.lensmind.control.DeviceGateway.DeviceStatus(
                "SO101", true, "IDLE", 0, 0, "", null, null, true, List.of("LEFT"), "next", true);
        org.springframework.test.util.ReflectionTestUtils.setField(controller, "deviceController", device);
        var session = new MockHttpSession();
        var request = request(Map.of());
        request.setSession(session);
        long captured = System.currentTimeMillis();
        var document = store.saveVisual(session.getId(), "scene", 10, captured, "LEFT", "first");
        String id = document.plan().planId();
        when(device.executeVisualStep("LEFT", 1, "first", captured)).thenReturn(status);
        controller.executeCenterPlan(id, request);
        assertTrue(json.readTree(Files.readAllBytes(root.resolve(document.fileName()))).path("executed").asBoolean());
        assertEquals(409, assertThrows(AiException.class, () -> controller.executeCenterPlan(id, request)).status().value());
        verify(device, times(1)).executeVisualStep("LEFT", 1, "first", captured);
        var noMotion = store.saveVisual(session.getId(), "scene", 10, captured, "LEFT", null);
        assertEquals(409, assertThrows(AiException.class, () -> controller.executeCenterPlan(noMotion.plan().planId(), request)).status().value());
    }

    @Test void modelRecognizesNaturalFramingAndRejectsAnUnknownTrack() {
        var answer = new java.util.concurrent.atomic.AtomicReference<>("{\"intent\":{\"personId\":2,\"composition\":\"center\"}}");
        var client = new AiModelClient(json, "api.openai.com") {
            @Override String complete(Connection connection, String system, String prompt, String scene, String reference, int tokens) {
                assertTrue(system.contains("否定"));
                assertTrue(prompt.contains("把人物二放在中央怎么拍"));
                assertTrue(prompt.contains("\"id\":2"));
                assertEquals("camera-frame", scene);
                return answer.get();
            }
        };
        var connection = client.connection("https://api.openai.com/v1", "test", "fake-key");
        var visible = List.of(new AiModelClient.VisiblePerson(2, .65, .25, .15, .5));
        assertEquals(new AiModelClient.FramingIntent(2, "center"),
                client.framingIntent(connection, "把人物二放在中央怎么拍", "camera-frame", visible));
        answer.set("{\"intent\":{\"personId\":5,\"composition\":\"center\"}}");
        assertNull(client.framingIntent(connection, "把人物二放在中央怎么拍", "camera-frame", visible));
        answer.set("{\"intent\":{\"personId\":2,\"composition\":\"LEFT_MOTOR\"}}");
        assertNull(client.framingIntent(connection, "把人物二放在中央怎么拍", "camera-frame", visible));
    }

    private MockHttpServletRequest request(Map<String, Object> input) {
        var request = new MockHttpServletRequest();
        request.setServerName("localhost"); request.setRemoteAddr("127.0.0.1");
        request.setContentType("application/json"); request.setContent(json.writeValueAsBytes(input));
        return request;
    }

    @Test void controllerReturnsSpeechAndDownloadableFileWithoutCallingDevice(@TempDir Path root) {
        var client = mock(AiModelClient.class);
        var model = new AiModelClient.Connection(java.net.URI.create("https://api.openai.com/v1/chat/completions"), "test", "fake-key");
        when(client.connection(anyString(), anyString(), anyString())).thenReturn(model);
        when(client.assist(eq(model), eq("相机向左一点"), isNull(), isNull())).thenReturn(
                new AiModelClient.Guidance("左移意图", List.of(), List.of(), List.of(), null, "调整计划已生成。", List.of(left)));
        var controller = new AiController(client, json, new MotionPlanStore(root.toString()));
        var open = request(Map.of("baseUrl", "https://api.openai.com/v1", "model", "test", "apiKey", "fake-key"));
        var connected = (Map<?, ?>) controller.connect(open).getBody();
        var input = request(Map.of("connectionId", connected.get("id"), "prompt", "相机向左一点", "mode", "assistant"));
        input.setSession((MockHttpSession) open.getSession());
        var body = (Map<?, ?>) controller.analyze(input).getBody();
        assertEquals("已生成一步机位调整计划，尚未执行。", body.get("feedback"));
        var file = (MotionPlanStore.Document) body.get("controlPlan");
        var download = controller.downloadPlan(file.plan().planId(), input);
        assertTrue(download.getHeaders().getFirst("Content-Disposition").contains(".json"));
        assertEquals("LEFT", json.readTree(download.getBody()).path("actions").path(0).path("direction").asString());
        assertEquals(404, assertThrows(AiException.class, () -> controller.downloadPlan(file.plan().planId(), request(Map.of()))).status().value());
    }
}
