#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
发版产物同步到飞书应用云盘根
在 sync_release_to_feishu.py 的基础上, 上传到应用云盘根目录
"""
import os, sys

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(PROJECT_ROOT, "scripts"))
from sync_release_to_feishu import (
    get_token, list_children, get_or_create_folder,
    upload_file, delete_if_exists, list_children_all, DATA_FOLDER_NAME, RELEASE_FOLDER_NAME,
    QPS_INTERVAL, qps_gate, APP_VERSION, expected_feishu_names
)

# 注: APP_VERSION 由 sync_release_to_feishu 从项目根 version.json 动态读取(单一真源)。
# 勿再写死版本号。
ROOT = "CeT0fYNgalU4fQdW9etcJLJGn1b"


def sync_to_root(token, root_token, assets_dir):
    print(f"\n{'='*50}")
    print(f"  同步到 应用云盘根 ({root_token[:12]}...)")
    print(f"{'='*50}")
    app_folder = get_or_create_folder(token, root_token, DATA_FOLDER_NAME)
    rel_folder = get_or_create_folder(token, app_folder, RELEASE_FOLDER_NAME)
    ver_folder = get_or_create_folder(token, rel_folder, f"v{APP_VERSION}")
    print(f"  目标: {DATA_FOLDER_NAME}/{RELEASE_FOLDER_NAME}/v{APP_VERSION}/")

    files = sorted(f for f in os.listdir(assets_dir)
                   if os.path.isfile(os.path.join(assets_dir, f)) and not f.startswith("."))

    results = []
    for name in files:
        path = os.path.join(assets_dir, name)
        deleted = delete_if_exists(token, ver_folder, name)
        d = upload_file(token, ver_folder, path)
        results.append((name, os.path.getsize(path), d.get("file_token", "")))
        if d.get("_split_parts"):
            print(f"  [OK] {name} 超 20MB, 已拆为 {len(d['_split_parts'])} 卷 + `{d['_split_note']}`")
        else:
            print(f"  [OK] {'覆盖' if deleted else '新增'} {name} ({os.path.getsize(path):,} B)")

    # 终验: 既要"都在", 也要"都只有一份"
    # V10.27.7: 旧版只看"名字能查到" —— list_children 用 name 做键, 同名副本被吞成一条,
    # 所以 v10.27.2 那对四副本、v10.27.1/v10.27.5 的重复 IPA 一直显示"完成 ✔"。
    # V10.34.2: >20MB 产物云端是分卷形态, 逐个分卷+合并说明校验。
    groups = list_children_all(token, ver_folder)
    ok = True
    for name, _, _ in results:
        expect = expected_feishu_names(os.path.join(assets_dir, name))
        parts_ok = True
        for en in expect:
            got = [f for f in groups.get(en, []) if f.get("type") == "file"]
            if not got:
                parts_ok = False
                ok = False
                print(f"    ✗ {en} 缺失!")
            elif len(got) > 1:
                # 并发窗口里别人又传了一份 —— 当作失败, 让 workflow 红灯/下轮自我修复
                parts_ok = False
                ok = False
                print(f"    ✗ {en} 有 {len(got)} 份副本(应唯一)")
        if parts_ok:
            if len(expect) == 1:
                print(f"    ✓ {name}")
            else:
                print(f"    ✓ {name} (拆卷 {len(expect) - 1} 份 + 合并说明)")
    extra = [n for n, fs in groups.items()
             if len([f for f in fs if f.get("type") == "file"]) > 1]
    if extra:
        ok = False
        print(f"  [副本] 目录里仍有重名文件: {', '.join(sorted(set(extra)))}")
    print(f"  {'完成 ✔' if ok else '存在问题 ✗'} 共 {len(results)} 个产物")
    return ok


def main():
    assets_dir = os.path.join(PROJECT_ROOT, "release")
    if not os.path.isdir(assets_dir):
        print(f"[错误] 产物目录不存在: {assets_dir}")
        sys.exit(1)

    APP_ID = os.environ.get("FEISHU_APP_ID", "")
    APP_SECRET = os.environ.get("FEISHU_APP_SECRET", "")
    if not APP_ID or not APP_SECRET:
        # 从APK注入块读取
        for cand in [
            "/data/user/work/apk_extract/assets/www/demo.html",
        ]:
            if os.path.exists(cand):
                with open(cand, "r", encoding="utf-8") as f:
                    html = f.read()
                import re
                m = re.search(r"window\.__BUILD_SECRETS__\s*=\s*\{([\s\S]*?)\};", html)
                if m:
                    block = m.group(1)
                    APP_ID = (re.search(r"appId:\s*'([^']+)'", block) or [None, ""])[1]
                    APP_SECRET = (re.search(r"appSecret:\s*'([^']+)'", block) or [None, ""])[1]
                break

    if not APP_ID or not APP_SECRET:
        print("[错误] 缺少飞书凭据,请设置 FEISHU_APP_ID / FEISHU_APP_SECRET")
        sys.exit(1)

    os.environ["FEISHU_APP_ID"] = APP_ID
    os.environ["FEISHU_APP_SECRET"] = APP_SECRET

    token = get_token()
    print(f"飞书认证成功 · 版本 v{APP_VERSION}")
    print(f"产物目录: {assets_dir}")

    ok = sync_to_root(token, ROOT, assets_dir)

    print(f"\n{'='*50}")
    print(f"  同步{'完成 ✅' if ok else '存在缺失 ⚠️'}")
    print(f"{'='*50}")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()