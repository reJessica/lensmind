"""Read neutral and manually demonstrated camera directions on a calibrated SO-101."""

import argparse
import hashlib
import json
from pathlib import Path
from statistics import median
from time import sleep

from lerobot.robots.so_follower import SO101Follower, SO101FollowerConfig


YAW = "shoulder_pan"
PITCH = "wrist_flex"
AXIS_ISOLATION_TICKS = 12
MAX_YAW_SAMPLE_TICKS = 171
COMBINED_PITCH_TOLERANCE = 3


def read_pose(arm):
    reads = []
    for _ in range(3):
        readings = arm.bus.sync_read("Present_Position", normalize=False)
        if readings.keys() != arm.calibration.keys():
            raise RuntimeError("未读到完整六轴位置")
        reads.append(readings)
        sleep(0.1)
    pose = {}
    for joint, limits in arm.calibration.items():
        values = [sample[joint] for sample in reads]
        if max(values) - min(values) > 5:
            raise ValueError("机械臂还在移动，请托稳后再记录")
        position = int(median(values))
        if not limits.range_min <= position <= limits.range_max:
            raise ValueError(f"{joint} 超出校准范围")
        pose[joint] = position
    return pose


def collect(arm, prompt, validate=None):
    while True:
        input(prompt)
        try:
            pose = read_pose(arm)
            if validate:
                validate(pose)
            return pose
        except ValueError as error:
            print(f"{error}。请调整姿态后重试。")


def check_yaw(neutral, pose):
    if any(abs(value - neutral[joint]) > 12 for joint, value in pose.items() if joint != YAW):
        raise ValueError("请保持肩部俯仰、肘部、腕部和夹爪姿态，只轻微转动底座")
    delta = pose[YAW] - neutral[YAW]
    if not 8 <= abs(delta) <= MAX_YAW_SAMPLE_TICKS:
        raise ValueError("请相对中立位手动转动约 1 至 15 度")
    return delta


def check_axis(neutral, pose, axis):
    if any(abs(value - neutral[joint]) > AXIS_ISOLATION_TICKS for joint, value in pose.items() if joint != axis):
        label = "底座" if axis == YAW else "腕部俯仰"
        raise ValueError(f"请回到中立位，保持其他关节不动，只调整{label}")
    delta = pose[axis] - neutral[axis]
    if abs(delta) < 8:
        raise ValueError("移动太小，请在已校准的安全范围内稍微多摆一点")
    return delta


def collect_axis(neutral, arm, axis, first, second, step):
    def read_limit(label, number, opposite=None):
        def validate(pose):
            delta = check_axis(neutral, pose, axis)
            if opposite is not None and delta * opposite >= 0:
                raise ValueError("请摆到中立位的另一侧")
        return collect(arm, f"{number}. 回到中立位，只调{first[1]}让镜头{label}到安全边界，按 Enter：", validate)

    first_pose = read_limit(first[0], step)
    second_pose = read_limit(second, step + 1, check_axis(neutral, first_pose, axis))
    return first_pose, second_pose


def check_combined_center(profile, pose, pitch_direction):
    neutral = profile["neutral"]
    pitch = pose[PITCH]
    if (pitch - neutral[PITCH]) * (profile[pitch_direction][PITCH] - neutral[PITCH]) <= 0:
        raise ValueError("请在指定的抬头或低头一侧采样")
    if abs(pitch - neutral[PITCH]) <= AXIS_ISOLATION_TICKS + COMBINED_PITCH_TOLERANCE:
        raise ValueError("腕部太靠近中立位，请略微增加俯仰角")
    low, high = sorted((profile["up"][PITCH], profile["down"][PITCH]))
    if not low + COMBINED_PITCH_TOLERANCE <= pitch <= high - COMBINED_PITCH_TOLERANCE:
        raise ValueError("腕部须处于原俯仰采样范围内，并与边界留出余量")
    if any(abs(value - neutral[joint]) > COMBINED_PITCH_TOLERANCE for joint, value in pose.items() if joint != PITCH):
        raise ValueError("请把底座及其余关节保持在中立位")


def check_combined_endpoint(profile, center, pose, yaw_direction):
    neutral = profile["neutral"]
    taught = profile[yaw_direction][YAW]
    offset = pose[YAW] - neutral[YAW]
    if offset * (taught - neutral[YAW]) <= 0 or not 18 <= abs(offset) <= abs(taught - neutral[YAW]):
        raise ValueError("请转到指定一侧，至少留出一个微调步长，并且不要越过原左右采样边界")
    if any(abs(value - center[joint]) > COMBINED_PITCH_TOLERANCE for joint, value in pose.items() if joint != YAW):
        raise ValueError("请保持刚才的俯仰和其他关节姿势，只转底座")


def supplement_combined(arm, profile):
    result = {}
    for key, label in (("up", "抬头"), ("down", "低头")):
        center = collect(arm, f"{label}采样：底座及其他关节恢复中立，腕部调到想保留的{label}角度，按 Enter：",
                         lambda pose: check_combined_center(profile, pose, key))
        left = collect(arm, f"保持{label}角度，只转底座，缓慢扫到安全左侧边界后按 Enter：",
                       lambda pose: check_combined_endpoint(profile, center, pose, "left"))
        right = collect(arm, f"保持{label}角度，底座经过中间缓慢扫到安全右侧边界后按 Enter：",
                        lambda pose: check_combined_endpoint(profile, center, pose, "right"))
        result[key] = {"center": center, "left": left, "right": right}
    return {**profile, "combined_yaw": result}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--four-way", action="store_true", help="Teach wider yaw and wrist pitch one axis at a time")
    parser.add_argument("--supplement", type=Path, help="Add yaw sweeps at two taught pitch angles to a four-way profile")
    parser.add_argument("--port", required=True)
    parser.add_argument("--calibration", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    calibration = args.calibration.resolve()
    output = args.output.resolve()
    if output == calibration or output.exists():
        parser.error("请为采样记录指定尚不存在的文件，保留已有数据")

    digest = hashlib.sha256(calibration.read_bytes()).hexdigest()
    existing = None
    if args.supplement:
        if args.four_way or output == args.supplement.resolve():
            parser.error("补采应使用独立的输出文件")
        existing = json.loads(args.supplement.read_text(encoding="utf-8"))
        if existing.get("profile_version") != 2 or existing.get("calibration_sha256") != digest:
            parser.error("四向采样与当前校准文件不匹配")
    arm = SO101Follower(SO101FollowerConfig(port=args.port, id=calibration.stem,
        calibration_dir=calibration.parent, disable_torque_on_disconnect=False))
    if existing is not None:
        print("组合补采只读取位置。请托稳，并在同一俯仰角下缓慢扫过左右路径，遇到障碍或拉线前留出余量。")
    elif args.four_way:
        print("四向采样：全程托稳。每次从中立位开始，只手动调整提示的关节。")
        print("边界由你现场确认。仅在校准范围内缓慢摆位，在障碍、硬限位和线缆拉紧前留出余量。")
    else:
        print("全程扶稳机械臂，根据网页腕部预览判断镜头朝向。左右各自接近 15 度即可，遇到障碍就提前停。")
    print("采样只读舵机。按 Ctrl+C 可退出。")
    try:
        arm.bus.connect()
        if not arm.calibration or arm.bus.read_calibration() != arm.calibration:
            raise RuntimeError("舵机校准与文件不一致")
        if any(arm.bus.sync_read("Torque_Enable", normalize=False).values()):
            raise RuntimeError("舵机有保持力，不能进行手动摆位采样")
        if existing is not None:
            poses = supplement_combined(arm, existing)
        else:
            neutral = collect(arm, "1. 扶稳机械臂摆到中立位，按 Enter：")
            poses = {"calibration_sha256": digest, "neutral": neutral}
            if args.four_way:
                left, right = collect_axis(neutral, arm, YAW, ("向左转", "底座"), "向右转", 2)
                up, down = collect_axis(neutral, arm, PITCH, ("抬头", "腕部俯仰"), "低头", 4)
                poses.update(profile_version=2, left=left, right=right, up=up, down=down)
            else:
                left = collect(arm, "2. 保持其余关节，手动让镜头从中立位向左转至示范边界，按 Enter：",
                    lambda pose: check_yaw(neutral, pose))
                left_delta = check_yaw(neutral, left)

                def check_right(pose):
                    if check_yaw(neutral, pose) * left_delta >= 0:
                        raise ValueError("右转姿势需要在中立位的另一侧")

                right = collect(arm, "3. 经过中立位，让镜头向右转至示范边界，按 Enter：", check_right)
                poses.update(left=left, right=right)
    finally:
        if arm.bus.is_connected:
            arm.bus.disconnect(disable_torque=False)

    if hashlib.sha256(calibration.read_bytes()).hexdigest() != digest:
        raise RuntimeError("采样期间校准文件发生变化，请重新采样")
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("x", encoding="utf-8") as file:
        json.dump(poses, file, indent=2)
    label = "组合补采" if existing is not None else ("四向采样" if args.four_way else "左右采样")
    print(f"{label}完成。请手动回到中立位并继续托稳机械臂。")


if __name__ == "__main__":
    main()
