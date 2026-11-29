"""Local, operator-enabled SO-101 yaw control for LensMind."""

import argparse
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from threading import Lock
from time import monotonic, sleep, time
from uuid import uuid4

from lerobot.robots.so_follower import SO101Follower, SO101FollowerConfig
from sample_so101_yaw import (AXIS_ISOLATION_TICKS, PITCH, YAW,
                              check_axis, check_combined_center, check_combined_endpoint, check_yaw, read_pose)

MOTION_AXES = {"LEFT": YAW, "RIGHT": YAW, "PITCH_UP": PITCH, "PITCH_DOWN": PITCH}


class Rejected(ValueError):
    pass


class YawControl:
    STEP = 6
    FOUR_WAY_YAW_STEP = 18
    VELOCITY = 35
    ACCELERATION = 5
    TOLERANCE = 3
    YAW_STALL_TOLERANCE = 8
    YAW_PARTIAL_MIN_PROGRESS = 10
    YAW_STILL_READS = 3
    MOVE_TIMEOUT = 20.0
    NEUTRAL_POSTURE_TOLERANCE = 24
    NEUTRAL_YAW_TOLERANCE = 12
    POSTURE_LABELS = {
        "shoulder_lift": "肩部俯仰", "elbow_flex": "肘部", "wrist_flex": "腕部俯仰",
        "wrist_roll": "腕部旋转", "gripper": "夹爪",
    }

    def __init__(self, arm, poses):
        self.arm = arm
        self.bus = arm.bus
        self.neutral = poses["neutral"]
        self.four_way = poses.get("profile_version") == 2
        samples = {"LEFT": poses["left"], "RIGHT": poses["right"]}
        if self.four_way:
            samples.update(PITCH_UP=poses["up"], PITCH_DOWN=poses["down"])
        for pose in (self.neutral, *samples.values()):
            if pose.keys() != arm.calibration.keys() or any(
                type(value) is not int or not arm.calibration[joint].range_min <= value <= arm.calibration[joint].range_max
                for joint, value in pose.items()
            ):
                raise ValueError("采样数据不在六轴校准范围内")
        self.directions = {
            direction: check_axis(self.neutral, pose, MOTION_AXES[direction]) if self.four_way
            else check_yaw(self.neutral, pose) for direction, pose in samples.items()
        }
        pairs = {YAW: ("LEFT", "RIGHT")}
        if self.four_way:
            pairs[PITCH] = ("PITCH_UP", "PITCH_DOWN")
        self.limits = {}
        for axis, (first, second) in pairs.items():
            if self.directions[first] * self.directions[second] >= 0:
                raise ValueError("同一关节的两个示范必须在中立位两侧")
            self.limits[axis] = sorted((samples[first][axis], samples[second][axis]))
        shared_rows = {}
        combined = poses.get("combined_yaw")
        if combined is not None:
            if not self.four_way or not isinstance(combined, dict) or set(combined) != {"up", "down"}:
                raise ValueError("组合补采必须包含抬头和低头两组完整记录")
            for key, row in combined.items():
                if not isinstance(row, dict) or set(row) != {"center", "left", "right"}:
                    raise ValueError("组合补采缺少中间或左右边界")
                for pose in row.values():
                    if any(type(value) is not int for value in pose.values()):
                        raise ValueError("组合采样必须使用编码器整数刻度")
                    self.check_calibrated_pose(pose)
                check_combined_center(poses, row["center"], key)
                check_combined_endpoint(poses, row["center"], row["left"], "left")
                check_combined_endpoint(poses, row["center"], row["right"], "right")
                low, high = sorted((row["left"][YAW], row["right"][YAW]))
                shared_rows[row["center"][PITCH]] = (low, high)
        self.shared_yaw = None
        self.shared_pitch = None
        if shared_rows:
            low = max(self.limits[YAW][0], *(boundary[0] for boundary in shared_rows.values()))
            high = min(self.limits[YAW][1], *(boundary[1] for boundary in shared_rows.values()))
            if not low < self.neutral[YAW] < high:
                raise ValueError("组合补采的共用左右范围未覆盖底座中立位")
            self.shared_yaw = (low, high)
            self.shared_pitch = (min(shared_rows), max(shared_rows))
        self.lock = Lock()
        self.state = "UNARMED"
        self.motion_revision = uuid4().hex
        self.holding = False
        self.restored_hold = False
        self.fault_reason = ""
        self.individual_feedback = set()

    def status(self):
        return {"mode": "SO101", "connected": self.state != "FAULT", "state": self.state,
                "torqueHeld": self.holding if self.state != "FAULT" else None,
                "torqueOwned": self.holding and not self.restored_hold if self.state != "FAULT" else None,
                "directions": list(self.directions),
                "motionRevision": self.motion_revision,
                "x": 0, "y": 0, "message": {"UNARMED": "等待启用实机语音控制", "IDLE": "机械臂已停稳",
                    "MOVING": "机械臂正在微调", "STOPPED": "已停止，语音移动已锁定",
                    "FAULT": self.fault_reason or "实机状态异常，请现场确认"}.get(self.state, "")}

    def live_status(self):
        with self.lock:
            if self.state == "IDLE":
                try:
                    self.check_workspace(self.read_feedback("Present_Position"))
                    if any(self.read_feedback("Moving").values()):
                        return {**self.status(), "state": "MOVING", "message": "机械臂尚未停稳"}
                    if not all(self.read_feedback("Torque_Enable").values()):
                        raise Rejected("至少一轴舵机失去保持力")
                except Exception as error:
                    self.record_fault(error)
            if self.state in ("STOPPED", "UNARMED"):
                return self.stopped_status()
            return self.status()

    def stopped_status(self):
        status = self.status()
        try:
            torque = self.read_each("Torque_Enable")
        except Exception as error:
            print(f"保持力读取失败：{error}", flush=True)
            return {**status, "torqueHeld": None, "torqueOwned": None, "message": "已锁定，暂未读到六轴保持力"}
        held = any(torque.values())
        owned = held and all(torque.values()) and self.holding and not self.restored_hold
        if not all(torque.values()):
            self.holding = False
        if held and not owned:
            return {**status, "torqueHeld": True, "torqueOwned": False,
                    "message": "已锁定，部分或全部舵机仍有保持力，请托稳后确认卸力"}
        return {**status, "torqueHeld": held, "torqueOwned": owned}

    def yaw_diagnostics(self):
        with self.lock:
            if self.state != "STOPPED":
                raise Rejected("只在停止锁定时读取底座诊断信息")
            registers = {
                "goalPosition": "Goal_Position",
                "presentPosition": "Present_Position",
                "cwDeadZone": "CW_Dead_Zone",
                "ccwDeadZone": "CCW_Dead_Zone",
            }
            return {key: self.bus.read(register, YAW, normalize=False, num_retry=2)
                    for key, register in registers.items()}

    def record_fault(self, error):
        self.fault_reason = str(error)
        self.state = "FAULT"
        print(f"实机故障：{error}", flush=True)

    def check_calibrated_pose(self, pose):
        if pose.keys() != self.arm.calibration.keys() or any(
            not self.arm.calibration[joint].range_min <= value <= self.arm.calibration[joint].range_max
            for joint, value in pose.items()
        ):
            raise Rejected("机械臂超出舵机校准范围或未读到六轴位置")

    def check_workspace(self, pose):
        self.check_calibrated_pose(pose)
        for axis, (low, high) in self.limits.items():
            if not low <= pose[axis] <= high:
                label = "底座转向" if axis == YAW else "腕部俯仰"
                raise Rejected(f"{label}已超出本次采样范围")
        if self.four_way and all(abs(pose[joint] - self.neutral[joint]) > AXIS_ISOLATION_TICKS for joint in (YAW, PITCH)):
            yaw = pose[YAW]
            pitch = pose[PITCH]
            supported = (self.shared_pitch is not None and self.shared_yaw is not None
                         and self.shared_pitch[0] <= pitch <= self.shared_pitch[1]
                         and self.shared_yaw[0] <= yaw <= self.shared_yaw[1])
            if not supported:
                raise Rejected("当前俯仰角或左右位置超出组合补采范围，请先把底座调回中立位附近")
        difference, joint = max((abs(pose[joint] - self.neutral[joint]), joint)
                                for joint in self.POSTURE_LABELS if joint not in self.limits)
        if difference > self.NEUTRAL_POSTURE_TOLERANCE:
            raise Rejected(
                f"{self.POSTURE_LABELS[joint]}偏离中立位 {difference} 刻度"
                f"（允许 {self.NEUTRAL_POSTURE_TOLERANCE} 刻度），请托稳后调整该关节"
            )

    def arm_at_neutral(self):
        with self.lock:
            if self.state not in ("UNARMED", "STOPPED"):
                raise Rejected("实机已接管或已锁定")
            if self.restored_hold:
                raise Rejected("当前为重连后保留的保持状态，请先托稳并卸力再重新启用")
            try:
                return self.resume_at_rest()
            except ValueError as error:
                raise Rejected(str(error)) from error

    def check_neutral_yaw(self, pose):
        offset = pose[YAW] - self.neutral[YAW]
        if abs(offset) > self.NEUTRAL_YAW_TOLERANCE:
            correction = "右" if offset * self.directions["LEFT"] > 0 else "左"
            degrees = abs(offset) * 360 / 4096
            raise Rejected(f"底座朝向偏离中立位，请托稳后手动向{correction}微转约 {degrees:.1f}°")

    def check_takeover_neutral(self, pose):
        self.check_neutral_yaw(pose)
        if not self.four_way:
            return
        offset = pose[PITCH] - self.neutral[PITCH]
        if abs(offset) > AXIS_ISOLATION_TICKS:
            correction = "低头" if offset * self.directions["PITCH_UP"] > 0 else "抬头"
            degrees = abs(offset) * 360 / 4096
            raise Rejected(f"腕部俯仰偏离中立位，请托稳后只调腕部，让镜头{correction}约 {degrees:.1f}°，再确认中立位")

    def resume_at_rest(self):
        pose = read_pose(self.arm)
        self.check_calibrated_pose(pose)
        if not self.holding:
            self.check_takeover_neutral(pose)
        self.check_workspace(pose)
        torque = self.read_each("Torque_Enable")
        if self.holding:
            goals = self.read_feedback("Goal_Position")
            if not all(torque.values()) or any(self.read_feedback("Moving").values()) or any(
                abs(pose[joint] - goals[joint]) > self.TOLERANCE for joint in pose
            ):
                raise Rejected("机械臂未确认保持当前位置，语音移动仍锁定")
            self.state = "IDLE"
            return self.status()
        if any(torque.values()):
            raise Rejected("仍检测到舵机有保持力。请托稳机械臂，取消操控后确认卸力")
        if any(self.read_feedback("Operating_Mode").values()):
            raise Rejected("舵机未处于位置模式，请核对校准")
        self.configure_motion()
        fresh_pose = read_pose(self.arm)
        self.check_workspace(fresh_pose)
        self.check_takeover_neutral(fresh_pose)
        if any(abs(value - pose[joint]) > 2 for joint, value in fresh_pose.items()):
            raise Rejected("姿态已变化，请托稳后重试")
        if any(self.read_each("Torque_Enable").values()):
            raise Rejected("舵机保持力已变化，接管仍锁定")
        try:
            # On some firmware a goal write can itself engage holding force.
            self.bus.sync_write("Goal_Position", fresh_pose, normalize=False)
            if self.read_each("Goal_Position") != fresh_pose:
                raise RuntimeError("位置目标读回不匹配")
            if any(abs(value - fresh_pose[joint]) > 2 for joint, value in read_pose(self.arm).items()):
                raise RuntimeError("写入位置目标后姿态发生变化")
            released = [joint for joint, value in self.read_each("Torque_Enable").items() if not value]
            if released:
                self.bus.enable_torque(released)
            if not all(self.read_each("Torque_Enable").values()):
                raise RuntimeError("舵机未全部确认接管")
        except Exception as error:
            self.record_fault(error)
            raise
        self.holding = True
        self.state = "STOPPED"
        try:
            held_pose = read_pose(self.arm)
            self.check_workspace(held_pose)
            self.check_takeover_neutral(held_pose)
            if any(self.read_feedback("Moving").values()):
                raise Rejected("舵机接管后尚未停稳")
            if not all(self.read_each("Torque_Enable").values()):
                raise RuntimeError("接管后无法确认六轴舵机保持")
        except ValueError as error:
            self.restored_hold = True
            raise Rejected(f"接管后姿态未通过核验：{error}。请继续托稳，停稳后确认卸力。") from error
        except Exception as error:
            self.record_fault(error)
            raise
        self.state = "IDLE"
        return self.status()

    def read_each(self, register):
        return {joint: self.bus.read(register, joint, normalize=False, num_retry=2) for joint in self.neutral}

    def read_feedback(self, register):
        if register not in self.individual_feedback:
            try:
                values = self.bus.sync_read(register, normalize=False, num_retry=1)
                if values.keys() == self.neutral.keys():
                    return values
            except ConnectionError:
                pass
        try:
            values = self.read_each(register)
        except (ConnectionError, RuntimeError) as error:
            raise RuntimeError(f"{register} 读回失败：{error}") from error
        if register not in self.individual_feedback:
            self.individual_feedback.add(register)
            print(f"{register} 批量反馈不可用，本次连接改为逐轴读取。", flush=True)
        return values

    def configure_motion(self):
        try:
            for register, value in (("Goal_Velocity", self.VELOCITY), ("Acceleration", self.ACCELERATION)):
                expected = dict.fromkeys(self.neutral, value)
                self.bus.sync_write(register, expected, normalize=False)
                if self.read_each(register) != expected:
                    raise Rejected(f"{register} 读回值不一致，接管仍锁定")
                print(f"接管参数已核验：{register}={value}（六轴写入并逐轴读回）", flush=True)
        except (ConnectionError, RuntimeError) as error:
            print(f"接管参数读回失败：{error}", flush=True)
            raise Rejected("速度或加速度设置未读回，机械臂仍锁定") from error

    def stop(self):
        with self.lock:
            self.motion_revision = uuid4().hex
            if self.state == "STOPPED":
                return self.stopped_status()
            self.state = "STOPPING"
            if self.holding:
                present = self.read_feedback("Present_Position")
                try:
                    self.check_calibrated_pose(present)
                except Rejected as error:
                    raise RuntimeError("当前位置无法安全用作停止目标，请现场确认机械臂") from error
                self.bus.sync_write("Goal_Position", present, normalize=False)
                if self.read_feedback("Goal_Position") != present:
                    raise RuntimeError("停止目标读回失败")
                deadline = monotonic() + 0.8
                while any(self.read_feedback("Moving").values()):
                    if monotonic() >= deadline:
                        raise RuntimeError("舵机未确认停稳")
                    sleep(0.04)
            elif any(self.read_feedback("Moving").values()):
                raise RuntimeError("未确认舵机停稳，请现场托稳并检查保持力")
            self.state = "STOPPED"
            return self.stopped_status()

    def release_torque(self, supported):
        with self.lock:
            if supported is not True:
                raise Rejected("请先确认你已托稳机械臂")
            if self.state != "STOPPED":
                raise Rejected("先停止操控，等控制端确认停稳后再卸力")
            if any(self.read_feedback("Moving").values()):
                raise Rejected("机械臂尚未停稳，不能卸力")
            torque = self.read_each("Torque_Enable")
            self.holding = False
            if any(torque.values()):
                self.bus.sync_write("Torque_Enable", dict.fromkeys(torque, 0), normalize=False)
                if any(self.read_each("Torque_Enable").values()):
                    raise RuntimeError("未确认六轴全部卸力，请继续托稳机械臂")
            self.restored_hold = False
            return self.status()

    def move(self, direction, step, revision=None, captured=None):
        with self.lock:
            if direction not in self.directions or type(step) is not int or step != 1:
                raise Rejected("只能发出本次采样已验证方向的一次微调")
            if self.state != "IDLE":
                raise Rejected("实机未就绪或正在执行动作")
            pose = self.read_feedback("Present_Position")
            self.check_workspace(pose)
            if not all(self.read_feedback("Torque_Enable").values()):
                raise RuntimeError("舵机未保持当前姿态")
            axis = MOTION_AXES[direction]
            if axis == PITCH and self.shared_yaw is not None and abs(pose[YAW] - self.neutral[YAW]) > AXIS_ISOLATION_TICKS:
                raise Rejected("请先把底座转回中立位附近，再调整腕部俯仰")
            sign = 1 if self.directions[direction] > 0 else -1
            four_way_yaw = self.four_way and axis == YAW
            ticks = self.FOUR_WAY_YAW_STEP if four_way_yaw else self.STEP
            start = pose[axis]
            target = start + sign * ticks
            if four_way_yaw:
                pitch = pose[PITCH]
                yaw_limits = self.limits[YAW]
                if (abs(pitch - self.neutral[PITCH]) > AXIS_ISOLATION_TICKS
                        and self.shared_pitch is not None
                        and self.shared_pitch[0] <= pitch <= self.shared_pitch[1]):
                    yaw_limits = self.shared_yaw
                target = max(yaw_limits[0], min(target, yaw_limits[1]))
                if sign * (target - start) <= 0:
                    raise Rejected("已到本次姿势的底座转向边界")
            self.check_workspace({**pose, axis: target})
            if revision is not None or captured is not None:
                now = int(time() * 1000)
                if revision != self.motion_revision or type(captured) is not int or not 0 <= now - captured <= 1500:
                    raise Rejected("取景计划已过期或控制状态已变化，请重新下达指令")
            self.motion_revision = uuid4().hex
            self.bus.write("Goal_Position", axis, target, normalize=False)
            self.state = "MOVING"
            goal_readback = self.bus.read("Goal_Position", axis, normalize=False, num_retry=2)
            print(f"微调目标读回：方向={direction} 关节={axis} 请求={target} 实际目标={goal_readback}", flush=True)
            if goal_readback != target:
                raise Rejected(f"舵机目标写入未确认：请求 {target}，读回 {goal_readback}")
        deadline = monotonic() + self.MOVE_TIMEOUT
        pose = None
        moving = {}
        still_reads = 0
        previous_position = None
        while monotonic() < deadline:
            sleep(0.05)
            with self.lock:
                if self.state != "MOVING":
                    raise Rejected("本次微调已停止")
                pose = self.read_feedback("Present_Position")
                moving = self.read_feedback("Moving")
                self.check_workspace(pose)
                position = pose[axis]
                remaining = abs(position - target)
                stopped = not any(moving.values())
                progress = sign * (position - start)
                progressed = not four_way_yaw or progress > 0
                remaining_forward = sign * (target - position)
                if (stopped and four_way_yaw and progress >= self.YAW_PARTIAL_MIN_PROGRESS
                        and self.TOLERANCE < remaining_forward <= self.YAW_STALL_TOLERANCE):
                    still_reads = still_reads + 1 if position == previous_position else 1
                else:
                    still_reads = 0
                previous_position = position
                if stopped and progressed and (remaining <= self.TOLERANCE or still_reads >= self.YAW_STILL_READS):
                    self.state = "IDLE"
                    return self.status()
        position = pose[axis] if pose is not None else None
        active_axes = [joint for joint, is_moving in moving.items() if is_moving]
        print(f"微调超时：方向={direction} 关节={axis} 目标={target} 实测={position} 运动中={active_axes}", flush=True)
        self.stop()
        if position is None:
            detail = "未收到位置反馈"
        elif four_way_yaw and sign * (position - start) <= 0:
            detail = f"底座未朝目标移动，距目标仍差 {abs(position - target)} 刻度"
        elif abs(position - target) > self.TOLERANCE:
            detail = f"距目标仍差 {abs(position - target)} 刻度"
        else:
            detail = "位置已接近目标，但控制板未报告停稳"
        raise Rejected(f"微调超时：{detail}，已停止并锁定")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", required=True)
    parser.add_argument("--calibration", required=True, type=Path)
    parser.add_argument("--poses", required=True, type=Path)
    service_mode = parser.add_mutually_exclusive_group(required=True)
    service_mode.add_argument("--listen", type=int)
    service_mode.add_argument("--probe-only", action="store_true")
    parser.add_argument("--start-stopped", action="store_true")
    parser.add_argument("--resume-stopped-hold", action="store_true",
        help="Read-only handoff of a stopped, torque-held arm from the previous local bridge")
    args = parser.parse_args()
    if args.resume_stopped_hold and (not args.start_stopped or args.probe_only):
        parser.error("--resume-stopped-hold requires --listen and --start-stopped")
    token = "" if args.probe_only else os.environ["LENSMIND_SO101_TOKEN"]
    calibration = args.calibration.resolve()
    poses = json.loads(args.poses.read_text(encoding="utf-8"))
    if hashlib.sha256(calibration.read_bytes()).hexdigest() != poses.get("calibration_sha256"):
        raise ValueError("左右示范关联的校准文件已变化")
    arm = SO101Follower(SO101FollowerConfig(port=args.port, id=calibration.stem,
        calibration_dir=calibration.parent, disable_torque_on_disconnect=False))
    control = YawControl(arm, poses)
    if args.start_stopped:
        control.state = "STOPPED"

    class Handler(BaseHTTPRequestHandler):
        def respond(self, code, body):
            data = json.dumps(body, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def dispatch(self, post=False):
            if not hmac.compare_digest(self.headers.get("X-LensMind-Token", ""), token):
                return self.respond(403, {"message": "控制服务认证失败"})
            if not post and self.path == "/status":
                return self.respond(200, control.live_status())
            if not post and self.path == "/diagnostics/yaw":
                try:
                    return self.respond(200, control.yaw_diagnostics())
                except Rejected as error:
                    return self.respond(409, {"message": str(error)})
                except Exception as error:
                    print(f"底座只读诊断失败：{error}", flush=True)
                    return self.respond(503, {"message": "未能读取底座诊断寄存器"})
            if not post or self.path not in ("/arm", "/move", "/stop", "/release"):
                return self.respond(404, {"message": "未知控制操作"})
            try:
                if self.path in ("/move", "/release"):
                    size = int(self.headers.get("Content-Length", "0"))
                    if not 0 < size <= 512:
                        raise Rejected("移动请求格式无效")
                    body = json.loads(self.rfile.read(size))
                    if not isinstance(body, dict):
                        raise Rejected("移动请求格式无效")
                    result = (control.release_torque(body.get("supported")) if self.path == "/release"
                        else control.move(body.get("direction"), body.get("step"), body.get("revision"), body.get("frameCapturedAt")))
                else:
                    result = (control.arm_at_neutral if self.path == "/arm" else control.stop)()
            except Rejected as error:
                if control.state == "MOVING":
                    try:
                        control.stop()
                    except Exception as stop_error:
                        control.record_fault(stop_error)
                return self.respond(409, {"message": str(error)})
            except Exception as error:
                try:
                    if control.holding and self.path != "/release":
                        control.stop()
                except Exception:
                    pass
                control.record_fault(error)
                return self.respond(503, {"message": "实机状态异常，请现场确认机械臂已停止"})
            return self.respond(200, result)

        def do_GET(self):
            self.dispatch()

        def do_POST(self):
            self.connection.settimeout(1)
            self.dispatch(post=True)

    try:
        arm.bus.connect()
        if arm.bus.read_calibration() != arm.calibration:
            raise RuntimeError("舵机校准值与文件不一致")
        if any(control.read_each("Operating_Mode").values()):
            raise RuntimeError("舵机需要处于位置模式")
        torque = control.read_each("Torque_Enable")
        for register in ("Goal_Velocity", "Acceleration"):
            control.read_each(register)
        position = control.read_feedback("Present_Position")
        moving = control.read_feedback("Moving")
        if any(torque.values()):
            if not args.resume_stopped_hold or not all(torque.values()) or any(moving.values()):
                raise RuntimeError("无法确认舵机已卸力或处于完整的静止保持状态")
            control.check_calibrated_pose(position)
            control.holding = True
            control.restored_hold = True
        if args.probe_only:
            print("只读检查通过：六轴位置、运动状态、速度、加速度和卸力状态均可读。", flush=True)
            return
        with ThreadingHTTPServer(("127.0.0.1", args.listen), Handler) as server:
            print("SO-101 已连接，等待操作员确认接管。", flush=True)
            server.serve_forever()
    finally:
        if arm.bus.is_connected:
            try:
                if control.holding:
                    control.stop()
            finally:
                arm.bus.disconnect(disable_torque=False)


if __name__ == "__main__":
    main()
