package com.example.lensmind.control;

import java.util.List;

/** C 成员接入真实设备时实现此接口。坐标按未镜像预览，步长单位由适配器定义。 */
public interface DeviceGateway {
    DeviceStatus status();
    DeviceStatus move(String direction, int step);
    DeviceStatus home();
    DeviceStatus stop();

    record DeviceStatus(String mode, boolean connected, String state, int x, int y, String message,
                        DeviceFrame frame, So101View so101, Boolean torqueHeld, List<String> directions, String motionRevision, Boolean torqueOwned) {
        public DeviceStatus(String mode, boolean connected, String state, int x, int y, String message,
                            DeviceFrame frame, So101View so101) {
            this(mode, connected, state, x, y, message, frame, so101, null, null, null, null);
        }
        public DeviceStatus(String mode, boolean connected, String state, int x, int y, String message,
                            DeviceFrame frame) {
            this(mode, connected, state, x, y, message, frame, null);
        }
    }

    record DeviceFrame(String id, String timestamp, int width, int height, String src) {}

    record So101View(double shoulderPanDegrees, double cameraYawDegrees, int cameraTravelMillimeters,
                     int cameraElevationMillimeters, double cameraPitchDegrees,
                     double[] cameraPositionMeters, String armView) {}
}
