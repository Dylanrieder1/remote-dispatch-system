#!/usr/bin/env python3
"""
Optional headless CPU AI worker for 24/7 cloud supervision (runs even when no browser is open).
Designed for low-spec VPS (2 vCPU / 4 GiB): samples frames via ffmpeg at low FPS and runs
lightweight YOLO ONNX models (YOLOv8n / YOLO11n / YOLOv5n) from shared /data/models.
"""
import base64
import io
import os
import subprocess
import time
from typing import Any

import numpy as np
import onnxruntime as ort
import requests
from PIL import Image, ImageDraw

BACKEND_BASE = os.getenv("BACKEND_BASE", "http://backend:3001").rstrip("/")
HOOK_SECRET = os.getenv("SRS_HOOK_SECRET", "")
MODELS_DIR = os.getenv("MODELS_DIR", "/data/models")
POLL_INTERVAL = max(2.0, float(os.getenv("POLL_INTERVAL_SEC", "4")))
DEFAULT_SAMPLE_MS = max(800, int(os.getenv("DEFAULT_SAMPLE_MS", "2000")))

SESSION_CACHE: dict[str, tuple[str, ort.InferenceSession, str, str]] = {}
LAST_RUN: dict[str, float] = {}
LAST_ALERT: dict[str, float] = {}


def headers() -> dict[str, str]:
    return {"x-srs-hook-secret": HOOK_SECRET} if HOOK_SECRET else {}


def point_in_poly(px: float, py: float, poly: list[dict[str, float]]) -> bool:
    if len(poly) < 3:
        return False
    inside = False
    j = len(poly) - 1
    for i in range(len(poly)):
        xi, yi = poly[i]["x"], poly[i]["y"]
        xj, yj = poly[j]["x"], poly[j]["y"]
        if (yi > py) != (yj > py) and px < (xj - xi) * (py - yi) / (yj - yi + 1e-12) + xi:
            inside = not inside
        j = i
    return inside


def box_hits_polygons(box: dict[str, Any], polygons: list[list[dict[str, float]]]) -> bool:
    if not polygons:
        return True
    cx = (box["x1"] + box["x2"]) / 2.0
    cy = (box["y1"] + box["y2"]) / 2.0
    foot_y = box["y2"]
    return any(point_in_poly(cx, foot_y, p) or point_in_poly(cx, cy, p) for p in polygons)


def iou(a: dict[str, Any], b: dict[str, Any]) -> float:
    x1, y1 = max(a["x1"], b["x1"]), max(a["y1"], b["y1"])
    x2, y2 = min(a["x2"], b["x2"]), min(a["y2"], b["y2"])
    inter = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    aa = max(0.0, a["x2"] - a["x1"]) * max(0.0, a["y2"] - a["y1"])
    ab = max(0.0, b["x2"] - b["x1"]) * max(0.0, b["y2"] - b["y1"])
    return inter / (aa + ab - inter + 1e-6)


def nms(boxes: list[dict[str, Any]], iou_thresh: float, max_det: int = 20) -> list[dict[str, Any]]:
    boxes.sort(key=lambda x: x["confidence"], reverse=True)
    kept: list[dict[str, Any]] = []
    for cand in boxes:
        if any(p["classId"] == cand["classId"] and iou(p, cand) > iou_thresh for p in kept):
            continue
        kept.append(cand)
        if len(kept) >= max_det:
            break
    return kept


def get_session(model: dict[str, Any]) -> tuple[ort.InferenceSession, str, str] | None:
    key = f"{model['id']}:{model.get('sizeBytes', 0)}:{model.get('updatedAt', 0)}"
    cached = SESSION_CACHE.get(model["id"])
    if cached and cached[0] == key:
        return cached[1], cached[2], cached[3]
    fpath = os.path.join(MODELS_DIR, os.path.basename(model.get("fileName", "")))
    if not os.path.isfile(fpath):
        return None
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    opts.inter_op_num_threads = 1
    sess = ort.InferenceSession(fpath, sess_options=opts, providers=["CPUExecutionProvider"])
    in_name = sess.get_inputs()[0].name
    out_name = sess.get_outputs()[0].name
    SESSION_CACHE[model["id"]] = (key, sess, in_name, out_name)
    return sess, in_name, out_name


def grab_frame_jpeg(rtmp_url: str) -> Image.Image | None:
    cmd = [
        "ffmpeg", "-loglevel", "error", "-y",
        "-rtmp_live", "live", "-i", rtmp_url,
        "-frames:v", "1", "-q:v", "4",
        "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
    ]
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8)
        if proc.returncode != 0 or not proc.stdout:
            return None
        return Image.open(io.BytesIO(proc.stdout)).convert("RGB")
    except Exception:
        return None


def infer(img: Image.Image, model: dict[str, Any], rule: dict[str, Any]) -> list[dict[str, Any]]:
    loaded = get_session(model)
    if not loaded:
        return []
    sess, in_name, out_name = loaded
    size = int(model.get("inputSize", 640))
    sw, sh = img.size
    scale = min(size / sw, size / sh)
    dw, dh = int(round(sw * scale)), int(round(sh * scale))
    px, py = (size - dw) // 2, (size - dh) // 2
    canvas = Image.new("RGB", (size, size), (114, 114, 114))
    canvas.paste(img.resize((dw, dh), Image.BILINEAR), (px, py))
    arr = (np.asarray(canvas, dtype=np.float32) / 255.0).transpose(2, 0, 1)[None, ...]

    out = sess.run([out_name], {in_name: arr})[0]
    if out.ndim != 3:
        return []
    labels: list[str] = model.get("labels", [])
    allow = {c.lower() for c in rule.get("targetClasses", [])} if rule.get("targetClasses") else None
    conf_t = float(rule.get("confThreshold", 0.35))
    iou_t = float(rule.get("iouThreshold", 0.45))

    d1, d2 = out.shape[1], out.shape[2]
    is_v8 = model.get("modelType") in ("yolov8", "yolov11") or (d1 < d2 and d1 >= 5)
    boxes: list[dict[str, Any]] = []

    if is_v8:
        preds = out[0].T  # [N, 4+C]
        scores = preds[:, 4:]
        cls_ids = np.argmax(scores, axis=1)
        confs = scores[np.arange(scores.shape[0]), cls_ids]
        mask = confs >= conf_t
        for row, cid, cf in zip(preds[mask], cls_ids[mask], confs[mask]):
            label = labels[int(cid)] if int(cid) < len(labels) else f"cls_{int(cid)}"
            if allow and label.lower() not in allow:
                continue
            cx, cy, w, h = row[0], row[1], row[2], row[3]
            boxes.append({
                "x1": float(np.clip((cx - w / 2 - px) / scale / sw, 0, 1)),
                "y1": float(np.clip((cy - h / 2 - py) / scale / sh, 0, 1)),
                "x2": float(np.clip((cx + w / 2 - px) / scale / sw, 0, 1)),
                "y2": float(np.clip((cy + h / 2 - py) / scale / sh, 0, 1)),
                "label": label,
                "classId": int(cid),
                "confidence": float(cf),
            })
    else:
        preds = out[0]  # [N, 5+C]
        for row in preds:
            obj = float(row[4])
            if obj < conf_t:
                continue
            cls_scores = row[5:]
            cid = int(np.argmax(cls_scores))
            cf = obj * float(cls_scores[cid])
            if cf < conf_t:
                continue
            label = labels[cid] if cid < len(labels) else f"cls_{cid}"
            if allow and label.lower() not in allow:
                continue
            cx, cy, w, h = row[0], row[1], row[2], row[3]
            boxes.append({
                "x1": float(np.clip((cx - w / 2 - px) / scale / sw, 0, 1)),
                "y1": float(np.clip((cy - h / 2 - py) / scale / sh, 0, 1)),
                "x2": float(np.clip((cx + w / 2 - px) / scale / sw, 0, 1)),
                "y2": float(np.clip((cy + h / 2 - py) / scale / sh, 0, 1)),
                "label": label,
                "classId": cid,
                "confidence": cf,
            })

    return nms(boxes, iou_t)


def encode_snapshot(img: Image.Image, box: dict[str, Any], polygons: list[list[dict[str, float]]]) -> str:
    snap = img.copy()
    snap.thumbnail((960, 720))
    w, h = snap.size
    draw = ImageDraw.Draw(snap)
    for poly in polygons:
        if len(poly) >= 3:
            pts = [(p["x"] * w, p["y"] * h) for p in poly]
            draw.polygon(pts, outline="#fbbf24")
    draw.rectangle([box["x1"] * w, box["y1"] * h, box["x2"] * w, box["y2"] * h], outline="#ef4444", width=3)
    buf = io.BytesIO()
    snap.save(buf, format="JPEG", quality=80)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def main() -> None:
    print(f"[ai-worker] started, polling {BACKEND_BASE}/api/internal/ai/runtime-config", flush=True)
    while True:
        try:
            resp = requests.get(f"{BACKEND_BASE}/api/internal/ai/runtime-config", headers=headers(), timeout=5)
            if resp.ok:
                data = resp.json()
                models_by_id = {m["id"]: m for m in data.get("models", [])}
                rules = data.get("rules", [])
                live_streams = data.get("liveStreams", [])
                now = time.time()

                for st in live_streams:
                    sk = st["streamKey"]
                    sid = st["sessionId"]
                    applicable = [
                        r for r in rules
                        if (not r.get("sessionId") or r["sessionId"] == sid)
                        and (not r.get("streamKey") or r["streamKey"] == sk)
                        and r.get("modelId") in models_by_id
                    ]
                    if not applicable:
                        continue
                    min_interval = min(max(DEFAULT_SAMPLE_MS, int(r.get("sampleIntervalMs", DEFAULT_SAMPLE_MS))) for r in applicable) / 1000.0
                    if now - LAST_RUN.get(sk, 0) < min_interval:
                        continue
                    LAST_RUN[sk] = now

                    img = grab_frame_jpeg(st["rtmpUrl"])
                    if img is None:
                        continue

                    for r in applicable:
                        mdl = models_by_id[r["modelId"]]
                        dets = infer(img, mdl, r)
                        polys = r.get("roiPolygons", [])
                        hit = next((d for d in dets if box_hits_polygons(d, polys)), None)
                        if not hit:
                            continue
                        ck = f"{r['id']}:{sk}:{hit['label']}"
                        if now - LAST_ALERT.get(ck, 0) < int(r.get("cooldownSec", 15)):
                            continue
                        LAST_ALERT[ck] = now
                        requests.post(
                            f"{BACKEND_BASE}/api/internal/ai/alerts",
                            headers=headers(),
                            json={
                                "sessionId": sid,
                                "streamKey": sk,
                                "ruleId": r["id"],
                                "ruleName": r["name"],
                                "modelId": mdl["id"],
                                "modelName": mdl["name"],
                                "label": hit["label"],
                                "confidence": hit["confidence"],
                                "box": hit,
                                "snapshotDataUrl": encode_snapshot(img, hit, polys),
                            },
                            timeout=10,
                        )
        except Exception as exc:
            print(f"[ai-worker] warn: {exc}", flush=True)
        time.sleep(POLL_INTERVAL)


if __name__ == "__main__":
    main()
