#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
V10.31.1 项目文档同步到飞书云空间

【用途】
  需求第 8 条"改动要同步 GitHub 和飞书"——代码侧走 push main，文档侧走本脚本：
    把当前版本的发布说明与 CHANGELOG 上传到 APP数据备份/项目文档/v{版本}/
  与 sync_release_to_feishu.py(产物) 互补，不碰 apk/ipa 目录。

【用法】
    export FEISHU_APP_ID=cli_xxx
    export FEISHU_APP_SECRET=xxx
    python scripts/sync_docs_to_feishu.py            # 默认上传 RELEASE_V<ver>.md + CHANGELOG.md
    python scripts/sync_docs_to_feishu.py a.md b.md  # 指定文件

【复用】
  token 获取 / 目录列举 / 同名覆盖 / 上传(≤16MB upload_all, >16MB 分片) 全部复用
  sync_release_to_feishu.py, 保持 QPS 门控与幂等语义一致。
"""
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import sync_release_to_feishu as R  # noqa: E402

DOC_FOLDER_NAME = "项目文档"


def main():
    ver = R.APP_VERSION
    root = R.PROJECT_ROOT

    if len(sys.argv) > 1:
        paths = [p if os.path.isabs(p) else os.path.join(root, p) for p in sys.argv[1:]]
    else:
        paths = [os.path.join(root, "docs", f"RELEASE_V{ver}.md"),
                 os.path.join(root, "CHANGELOG.md")]

    missing = [p for p in paths if not os.path.isfile(p)]
    if missing:
        for p in missing:
            print(f"[错误] 文件不存在: {p}")
        sys.exit(1)

    print(f"[{time.strftime('%H:%M:%S')}] 项目文档同步 v{ver}")
    for p in paths:
        print(f"  - {os.path.basename(p)} ({os.path.getsize(p):,} B)")

    token = R.get_token()
    app_folder = R.get_or_create_folder(token, R.FOLDER_TOKEN, R.DATA_FOLDER_NAME)
    doc_folder = R.get_or_create_folder(token, app_folder, DOC_FOLDER_NAME)
    ver_folder = R.get_or_create_folder(token, doc_folder, f"v{ver}")
    print(f"  目标: {R.DATA_FOLDER_NAME}/{DOC_FOLDER_NAME}/v{ver} (folder={ver_folder[:12]}...)")

    results = []
    for p in paths:
        name = os.path.basename(p)
        deleted = R.delete_if_exists(token, ver_folder, name)
        d = R.upload_file(token, ver_folder, p)
        results.append((name, os.path.getsize(p)))
        print(f"  [OK] {'覆盖' if deleted else '新增'} {name} → file_token={str(d.get('file_token'))[:16]}...")

    print(f"\n=== 云端目录终验 (v{ver}) ===")
    groups = R.list_children_all(token, ver_folder)
    ok = True
    for name, _ in results:
        got = [f for f in groups.get(name, []) if f.get("type") == "file"]
        if not got:
            ok = False
            print(f"  x {name} 未在云端发现")
        elif len(got) > 1:
            ok = False
            print(f"  x {name} 有 {len(got)} 份同名副本(应唯一)")
        else:
            print(f"  ok {name}")

    print(f"\n[{'完成' if ok else '存在缺失'}] {len(results)} 份文档 → 飞书 "
          f"{R.DATA_FOLDER_NAME}/{DOC_FOLDER_NAME}/v{ver}/")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
