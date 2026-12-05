#!/usr/bin/env python3
"""把本地视频补传到腾讯云 COS 的 media-library/baseline/ 前缀（目标仓库适配版）。

目标仓库不保存视频二进制（视频走 GitHub Release + COS 双写），因此源目录必须显式指定。

凭据优先级同 cos_upload_photos.py：
  1) 环境变量 COS_SECRET_ID / COS_SECRET_KEY / COS_SESSION_TOKEN
  2) JSON 文件 COS_CREDENTIALS_FILE，默认 ~/.tcg/cos-credentials.json

安全约定：
  - 默认演练：只打印 PLAN，不联网、不需要 COS SDK；加 --apply 才真正上传。
  - 已存在且 Content-Length + ETag(MD5) 一致的对象跳过。
  - 不压缩、不转码；只上传指定目录下的视频文件。
  - 不打印任何密钥。

用法：
  python scripts/cos_upload_videos.py --src D:\\tcg-videos --limit 3
  python scripts/cos_upload_videos.py --src D:\\tcg-videos --apply
"""
import argparse
import hashlib
import json
import mimetypes
import os
import sys
from pathlib import Path

BUCKET = "tcg-poweroff-guide-1539213542"
REGION = "ap-shanghai"
PREFIX = "media-library/baseline"
VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".webm"}
CONTENT_TYPES = {
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".m4v": "video/x-m4v",
    ".webm": "video/webm",
}


def load_credentials():
    sid = os.environ.get("COS_SECRET_ID")
    skey = os.environ.get("COS_SECRET_KEY")
    token = os.environ.get("COS_SESSION_TOKEN", "")
    if sid and skey:
        return sid, skey, token

    path = Path(
        os.environ.get("COS_CREDENTIALS_FILE")
        or Path.home() / ".tcg" / "cos-credentials.json"
    )
    if not path.is_file():
        sys.exit(
            "未找到 COS 凭据。请设置 COS_SECRET_ID/COS_SECRET_KEY，"
            f"或写入 {path}（JSON: secret_id/secret_key/token）"
        )
    data = json.loads(path.read_text(encoding="utf-8"))
    sid = data.get("secret_id") or data.get("SecretId")
    skey = data.get("secret_key") or data.get("SecretKey")
    token = data.get("token") or data.get("Token") or ""
    if not sid or not skey:
        sys.exit(f"凭据文件 {path} 缺少 secret_id / secret_key")
    return sid, skey, token


def md5_of(path, chunk=1 << 20):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(chunk), b""):
            h.update(block)
    return h.hexdigest()


def iter_videos(src):
    for path in sorted(src.rglob("*")):
        if not path.is_file():
            continue
        if any(part.startswith(".") for part in path.relative_to(src).parts):
            continue
        if path.suffix.lower() in VIDEO_EXTS:
            yield path


def main():
    parser = argparse.ArgumentParser(description="补传视频到 COS（默认演练）")
    parser.add_argument("--src", required=True, help="本地视频目录（必填）")
    parser.add_argument("--prefix", default=PREFIX, help="COS 键前缀")
    parser.add_argument("--bucket", default=BUCKET, help="COS 桶名")
    parser.add_argument("--region", default=REGION, help="COS 地域")
    parser.add_argument("--limit", type=int, default=0, help="只处理前 N 个文件（0=全部）")
    parser.add_argument("--flat", action="store_true", help="只取顶层文件，不递归子目录")
    parser.add_argument("--apply", action="store_true", help="真正上传；不加只演练")
    args = parser.parse_args()

    src = Path(args.src).resolve()
    if not src.is_dir():
        sys.exit(f"找不到源目录：{src}")

    files = list(iter_videos(src)) if not args.flat else [
        p for p in sorted(src.iterdir())
        if p.is_file() and p.suffix.lower() in VIDEO_EXTS and not p.name.startswith(".")
    ]
    if args.limit > 0:
        files = files[: args.limit]
    if not files:
        sys.exit(f"目录里没有可上传视频：{src}")

    prefix = args.prefix.strip("/")

    if not args.apply:
        for path in files:
            rel = path.name if args.flat else path.relative_to(src).as_posix()
            key = f"{prefix}/{rel}"
            print(f"PLAN  {key}  {path.stat().st_size}")
        print(f"DRY-RUN 共 {len(files)} 个文件；确认后加 --apply 真正上传")
        return 0

    try:
        from qcloud_cos import CosConfig, CosS3Client
    except ImportError:
        sys.exit(
            "缺少 cos-python-sdk-v5，请先运行："
            "python3 -m pip install --user cos-python-sdk-v5"
        )

    sid, skey, token = load_credentials()
    config = CosConfig(
        Region=args.region,
        SecretId=sid,
        SecretKey=skey,
        Token=token,
        Scheme="https",
    )
    client = CosS3Client(config)

    uploaded = skipped = failed = 0
    for path in files:
        rel = path.name if args.flat else path.relative_to(src).as_posix()
        key = f"{prefix}/{rel}"
        size = path.stat().st_size
        local_md5 = md5_of(path)
        try:
            head = client.head_object(Bucket=args.bucket, Key=key)
            remote_size = int(head.get("Content-Length", -1))
            remote_etag = (head.get("ETag") or "").strip('"')
            if remote_size == size and remote_etag == local_md5:
                print(f"SKIP  {key}  {size}")
                skipped += 1
                continue
        except Exception:
            pass

        content_type = CONTENT_TYPES.get(path.suffix.lower())
        if not content_type:
            content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        try:
            with open(path, "rb") as fh:
                client.put_object(
                    Bucket=args.bucket,
                    Body=fh,
                    Key=key,
                    ContentType=content_type,
                )
            print(f"UP    {key}  {size}")
            uploaded += 1
        except Exception as exc:
            print(f"FAIL  {key}  {size}  {type(exc).__name__}: {exc}")
            failed += 1

    print(
        f"DONE uploaded={uploaded} skipped={skipped} failed={failed} total={len(files)}"
    )
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
