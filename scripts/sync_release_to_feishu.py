#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
V10.14.0 发版产物同步到飞书云空间(发版工具链)
【用途】
  将发版产物(APK/IPA/SHA256/发版说明)同步到飞书APP数据目录, 供团队成员在飞书端直接下载:
    APP数据备份/发版产物/v{version}/
  与 scripts/push_github_final.sh(GitHub Release侧) 互补, 构成"GitHub+飞书"双通道发版产物分发。
【用法】
    export FEISHU_APP_ID=cli_xxx
    export FEISHU_APP_SECRET=xxx
    export FEISHU_FOLDER_TOKEN=CeT0fYNgalU4fQdW9etcJLJGn1b   # 可选,默认读 version.json.feishuConfig.folderToken
    python scripts/sync_release_to_feishu.py [产物目录]       # 默认 release/
【设计对齐】
  - 目录列举端点用 GET /drive/v1/files?folder_token= (APP端 feishu-api.js 生产验证形态;
    注意 /drive/v1/files/{token}/children 路径形态对该应用返回404, 勿改回)
  - 飞书云空间**单文件硬上限 20MB**(应用身份, upload_prepare 同样受此限):
    ≤16MB upload_all; 16~20MB 分片上传(提高成功率); **>20MB 自动拆卷** +
    上传 `*.合并说明.txt`(V10.34.2, 此前 21.7MB IPA 预上传直接
    `file size beyond limit.` 拖红 Sync Release to Feishu)
  - 220ms QPS门控 + 1061021事务过期整段重传 + 1061045频控退避(与APP端一致)
  - 同名文件先删后传(幂等, 重复执行不产生副本)
"""
import os, sys, json, time, zlib, tempfile, math, shutil
try:
    import requests
except ImportError:
    print("[错误] 缺少 requests 依赖,请先安装: pip install requests")
    sys.exit(1)

# ------------- 配置读取(与 backup_to_feishu.py 同模式) -------------
PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VERSION_FILE = os.path.join(PROJECT_ROOT, "version.json")
APP_VERSION, APP_FOLDER_DEFAULT = "unknown", ""
if os.path.exists(VERSION_FILE):
    try:
        with open(VERSION_FILE, "r", encoding="utf-8") as f:
            v = json.load(f)
        APP_VERSION = v.get("version", APP_VERSION)
        APP_FOLDER_DEFAULT = (v.get("feishuConfig") or {}).get("folderToken", "") or (v.get("feishuConfig") or {}).get("folder", "")
    except Exception as e:
        print(f"[WARN] version.json 读取失败: {e}")

APP_ID = os.environ.get("FEISHU_APP_ID", "")
APP_SECRET = os.environ.get("FEISHU_APP_SECRET", "")
FOLDER_TOKEN = os.environ.get("FEISHU_FOLDER_TOKEN", "") or APP_FOLDER_DEFAULT or "CeT0fYNgalU4fQdW9etcJLJGn1b"

DATA_FOLDER_NAME = "APP数据备份"       # 与 00-bootstrap.js DEFAULT_FEISHU_CONFIG.dataFolder 对齐
RELEASE_FOLDER_NAME = "发版产物"
UPDATED_AT = "2026-09-04 V10.14.0"

FEISHU_API = "https://open.feishu.cn/open-apis"
UPLOAD_ALL_LIMIT = 20 * 1024 * 1024
MULTIPART_THRESHOLD = 16 * 1024 * 1024
# V10.34.2: 云空间单文件硬上限就是 20MB —— 分片上传只解决"单次带宽/成功率",
# 不突破体积上限(v10.34.1 实测: 21,767,986 B 的 IPA 调 upload_prepare 直接返回
# `file size beyond limit.`)。所以 >20MB 的产物必须拆卷, 不能指望分片。
FEISHU_SINGLE_LIMIT = UPLOAD_ALL_LIMIT
SPLIT_PART_SIZE = 19 * 1024 * 1024      # 每卷 19MB, 留 1MB 余量防边界判定
SPLIT_NOTE_SUFFIX = ".合并说明.txt"
QPS_INTERVAL = 0.22

if not APP_ID or not APP_SECRET:
    print("[错误] 缺少飞书应用凭据。请设置:")
    print("  export FEISHU_APP_ID=cli_xxx")
    print("  export FEISHU_APP_SECRET=xxx")
    sys.exit(1)

_last_ts = 0.0
def qps_gate():
    global _last_ts
    wait = _last_ts + QPS_INTERVAL - time.time()
    if wait > 0:
        time.sleep(wait)
    _last_ts = time.time()


def get_token():
    resp = requests.post(f"{FEISHU_API}/auth/v3/tenant_access_token/internal",
                         json={"app_id": APP_ID, "app_secret": APP_SECRET}, timeout=30)
    data = resp.json()
    if data.get("code") != 0:
        print(f"获取 token 失败: {data}")
        sys.exit(1)
    return data["tenant_access_token"]


def list_children(token, folder_token):
    """列出目录子项(APP端生产验证的查询参数形态, 含分页)"""
    files, page_token = {}, None
    while True:
        params = {"folder_token": folder_token, "page_size": 200}
        if page_token:
            params["page_token"] = page_token
        resp = requests.get(f"{FEISHU_API}/drive/v1/files", headers={"Authorization": f"Bearer {token}"},
                            params=params, timeout=30)
        d = resp.json()
        if d.get("code") != 0:
            raise Exception(f"列出文件失败(folder={folder_token}): code={d.get('code')} {d.get('msg')}")
        data = d.get("data") or {}
        for f in data.get("files", []):
            files[f.get("name")] = f
        if not data.get("has_more"):
            break
        page_token = data.get("page_token")
    return files


def list_children_all(token, folder_token):
    """列出目录子项, **按名字分组保留全部同名项**(list_children 用 name 做键会把副本吞掉)。

    V10.27.7: 飞书允许同名文件共存, 而覆盖式上传在"两个同步任务并发"时会各传一份,
    产生[同名副本](v10.27.2 曾一对四)。用 dict 聚合时副本只会剩一条,
    于是 delete_if_exists 每次只删一条、副本永远清不干净 —— 这里改成 name -> [全部项]。
    """
    groups, page_token = {}, None
    while True:
        params = {"folder_token": folder_token, "page_size": 200}
        if page_token:
            params["page_token"] = page_token
        resp = requests.get(f"{FEISHU_API}/drive/v1/files", headers={"Authorization": f"Bearer {token}"},
                            params=params, timeout=30)
        d = resp.json()
        if d.get("code") != 0:
            raise Exception(f"列出文件失败(folder={folder_token}): code={d.get('code')} {d.get('msg')}")
        data = d.get("data") or {}
        for f in data.get("files", []):
            groups.setdefault(f.get("name"), []).append(f)
        if not data.get("has_more"):
            break
        page_token = data.get("page_token")
    return groups


def get_or_create_folder(token, parent_token, name):
    children = list_children(token, parent_token)
    existing = children.get(name)
    if existing and existing.get("type") == "folder":
        return existing["token"]
    qps_gate()
    resp = requests.post(f"{FEISHU_API}/drive/v1/files/create_folder",
                         headers={"Authorization": f"Bearer {token}"},
                         json={"name": name, "folder_token": parent_token}, timeout=30)
    d = resp.json()
    if d.get("code") != 0:
        raise Exception(f"创建文件夹失败[{name}]: code={d.get('code')} {d.get('msg')}")
    return d["data"]["token"]


def delete_if_exists(token, folder_token, name):
    """同名文件先删后传,保证幂等。删除**全部**同名文件(含并发留下的副本)。

    V10.27.7: 旧实现只删一条 —— 一旦目录里已经有两个同名文件,
    每次同步删一个补一个, 副本数量永远不降。返回值改为删除条数。
    """
    olds = [f for f in list_children_all(token, folder_token).get(name, []) if f.get("type") == "file"]
    if not olds:
        return 0
    if len(olds) > 1:
        print(f"  [清理] {name} 有 {len(olds)} 个同名文件(历史并发遗留), 全部删除后重传")
    deleted = 0
    for old in olds:
        qps_gate()
        resp = requests.delete(f"{FEISHU_API}/drive/v1/files/{old['token']}",
                               headers={"Authorization": f"Bearer {token}"},
                               params={"type": "file"}, timeout=30)
        d = resp.json()
        if d.get("code") != 0:
            print(f"  [WARN] 删除旧文件[{name}]失败: {d.get('msg')}(将继续上传,可能出现同名副本)")
        else:
            deleted += 1
    if deleted:
        # V10.31.0: 同名删除后若立即 upload_all 重建, 飞书偶发 code=9499 Bad Request
        # (实测 v10.31.0 发版: IPA 走分片覆盖成功, 紧随其后的 version.json 走
        #  upload_all 覆盖失败, 直接拖红了整个飞书同步)。给服务端 1.5s 收敛窗口。
        time.sleep(1.5)
    return deleted


def safe_json(resp, what):
    """响应体可能不是 JSON(V10.27.8 实测: 上传被网关中断, 返回空体 → resp.json() 抛
    JSONDecodeError, 整个发版同步直接红)。把非 JSON 也变成带上下文的普通异常,
    好让上层的重试逻辑能接手。"""
    try:
        return resp.json()
    except ValueError:
        body = (resp.text or "")[:200].replace("\n", " ")
        raise Exception(f"{what} 响应非 JSON(http={getattr(resp, 'status_code', '?')}): {body!r}")


def post_json(url, what, **kwargs):
    """POST 并安全解析 JSON —— 网络抖动返回空体时不要抛 JSONDecodeError。"""
    return safe_json(requests.post(url, **kwargs), what)


def upload_all_once(token, folder_token, path, name):
    """单请求上传(<=16MB)。网络抖动时会返回空体/非 2xx, 这里重试 2 次再放弃 ——
    APK 15.7MB 正好落在这条路径上, 偶发一次就把整个发版同步拖红不值得。"""
    size = os.path.getsize(path)
    last = None
    for attempt in range(1, 3):
        qps_gate()
        try:
            with open(path, "rb") as f:
                resp = requests.post(
                    f"{FEISHU_API}/drive/v1/files/upload_all",
                    headers={"Authorization": f"Bearer {token}"},
                    data={"file_name": name, "parent_type": "explorer",
                          "parent_node": folder_token, "size": str(size)},
                    files={"file": (name, f, "application/octet-stream")},
                    timeout=600)
            if getattr(resp, "status_code", 200) >= 500:
                raise Exception(f"服务端 {resp.status_code}")
            return safe_json(resp, f"上传[{name}]")
        except Exception as e:  # 网络/网关/非 JSON 一律重试
            last = e
            print(f"  [WARN] 上传[{name}] 第 {attempt} 次失败: {str(e)[:160]}")
    raise Exception(f"上传[{name}] 连续 2 次失败: {str(last)[:200]}")


def upload_multipart(token, folder_token, path, name):
    """分片上传:>16MB或upload_all返回1061043时启用(与APP端driveUploadFileMultipart对齐)"""
    size = os.path.getsize(path)
    if size > FEISHU_SINGLE_LIMIT:
        # V10.34.2: 走到这里说明调用方漏了拆卷分支, 直接给可操作结论, 而不是把
        # 服务端的 `file size beyond limit.` 原样抛上去。
        raise Exception(
            f"文件超过飞书单文件 20MB 上限, 需拆卷上传: {name} ({size:,} B)"
            f" —— 请调用 upload_file(会自动拆卷), 不要直接调 upload_multipart")
    for session in range(2):  # 1061021事务过期允许整段重传1次
        qps_gate()
        prep = post_json(f"{FEISHU_API}/drive/v1/files/upload_prepare", f"分片预上传[{name}]",
                         headers={"Authorization": f"Bearer {token}",
                                  "Content-Type": "application/json; charset=utf-8"},
                         json={"file_name": name, "parent_type": "explorer",
                               "parent_node": folder_token, "size": size},
                         timeout=60)
        if prep.get("code") != 0:
            raise Exception(f"预上传失败[{name}]: {prep.get('msg')}")
        p = prep["data"]
        upload_id, block_size = str(p["upload_id"]), p.get("block_size") or 4194304
        block_num = p.get("block_num") or ((size + block_size - 1) // block_size)
        expired = False
        with open(path, "rb") as f:
            for seq in range(block_num):
                chunk = f.read(block_size)
                checksum = zlib.adler32(chunk) & 0xFFFFFFFF
                ok, last_err = False, None
                for attempt in range(3):
                    try:
                        qps_gate()
                        f.seek(seq * block_size)
                        chunk = f.read(block_size)
                        resp = requests.post(
                            f"{FEISHU_API}/drive/v1/files/upload_part",
                            headers={"Authorization": f"Bearer {token}"},
                            data={"upload_id": upload_id, "seq": str(seq),
                                  "size": str(len(chunk)), "checksum": str(checksum)},
                            files={"file": (f"chunk_{seq}", chunk)}, timeout=600)
                        d = resp.json()
                        if d.get("code") == 0:
                            ok = True
                        elif d.get("code") == 1061021:
                            expired = True
                            break
                        else:
                            last_err = Exception(f"分片{seq}失败: {d.get('msg')}")
                    except Exception as e:
                        last_err = e
                    if not ok and not expired:
                        time.sleep(0.5 * (attempt + 1))
                if expired:
                    break
                if not ok:
                    raise last_err or Exception(f"分片上传失败 seq={seq}")
                print(f"    分片 {seq + 1}/{block_num}")
        if expired:
            if session == 0:
                print(f"  [WARN] 事务过期,重新预上传整段重传: {name}")
                continue
            raise Exception(f"分片事务两次过期,上传失败: {name}")
        qps_gate()
        fin = post_json(f"{FEISHU_API}/drive/v1/files/upload_finish", f"分片完成[{name}]",
                        headers={"Authorization": f"Bearer {token}",
                                 "Content-Type": "application/json; charset=utf-8"},
                        json={"upload_id": upload_id, "block_num": block_num},
                        timeout=60)
        if fin.get("code") != 0:
            raise Exception(f"完成上传失败[{name}]: {fin.get('msg')}")
        return fin["data"]
    raise Exception(f"分片上传失败: {name}")


# ---------------- V10.34.2: 超 20MB 产物拆卷上传 ----------------


def split_part_names(name, size):
    """一个本地产物在飞书目录里应出现的分卷名。≤20MB 就是它自己。"""
    if size <= FEISHU_SINGLE_LIMIT:
        return [name]
    n = int(math.ceil(size / float(SPLIT_PART_SIZE)))
    width = max(2, len(str(n)))
    return ["%s.part%0*d" % (name, width, i + 1) for i in range(n)]


def expected_feishu_names(path):
    """本地产物 → 飞书侧应齐全的文件名集合(供 sync_release_both_roots 终验用)。

    >20MB 的产物在飞书里是"若干分卷 + 一份合并说明", 不是原始文件名 ——
    终验如果还按原名找, 会把成功当失败(v10.34.1 就是这样把 IPA 判空的)。
    """
    name, size = os.path.basename(path), os.path.getsize(path)
    parts = split_part_names(name, size)
    if len(parts) == 1:
        return parts
    return parts + [name + SPLIT_NOTE_SUFFIX]


def build_merge_note(name, size, part_names, part_sizes):
    """合并说明正文: 让下载者不用问人就能把安装包拼回来。"""
    lines = [
        "【%s 分卷说明】" % name,
        "",
        "原始文件: %s" % name,
        "原始大小: %s 字节" % f"{size:,}",
        "分卷原因: 飞书云空间单文件上限 20MB, 本文件超出, 已拆为 %d 卷。" % len(part_names),
        "",
        "分卷清单:",
    ]
    for pn, ps in zip(part_names, part_sizes):
        lines.append("  %s  (%s B)" % (pn, f"{ps:,}"))
    lines += [
        "",
        "合并方法(把所有分卷下载到同一目录后执行):",
        "  macOS / Linux:",
        "    cat " + " ".join(part_names) + " > " + name,
        "  Windows CMD:",
        "    copy /b " + "+".join(part_names) + " " + name,
        "",
        "合并后文件大小应为 %s 字节。逐字节拼接, 未重新打包, 安装包签名不受影响。" % f"{size:,}",
    ]
    return "\n".join(lines) + "\n"


def cleanup_split_residue(token, folder_token, name, drop_self=False):
    """清掉同名产物的旧形态残留(上一版是单文件 / 上一版分卷数不同)。

    drop_self=True 时连原名单文件一起删(拆卷上传前必须清掉, 否则目录里会同时
    存在"原始 IPA"和"分卷", 下载者会拿错); 单文件上传时只需要清分卷残留。
    """
    children = list_children_all(token, folder_token)
    stale = [name + SPLIT_NOTE_SUFFIX]
    if drop_self:
        stale.append(name)
    stale += [n for n in children if n.startswith(name + ".part")]
    for n in sorted(set(stale)):
        delete_if_exists(token, folder_token, n)


def split_file_to_parts(path, outdir, part_names, part_size=SPLIT_PART_SIZE):
    """把 path 按 part_size 逐字节切成 len(part_names) 份, 返回每份字节数。

    抽成纯函数(不碰网络)有两个好处: 单测能直接断言"切完再拼回来 == 原文件",
    upload_split 只负责上传, 出错时也好判断是切分问题还是接口问题。
    """
    sizes = []
    with open(path, "rb") as f:
        for idx, pname in enumerate(part_names):
            written = 0
            limit = part_size
            # 卷数由 ceil(size/part_size) 决定, 末卷自然 <= part_size。
            with open(os.path.join(outdir, pname), "wb") as o:
                while written < limit:
                    buf = f.read(min(1024 * 1024, limit - written))
                    if not buf:
                        break
                    o.write(buf)
                    written += len(buf)
            if written <= 0:
                raise Exception(f"分卷内容为空, 源文件读取异常: {pname}")
            sizes.append(written)
    return sizes


def upload_split(token, folder_token, path):
    """把 >20MB 的产物拆成 19MB 分卷逐卷上传, 并补一份合并说明。"""
    name, size = os.path.basename(path), os.path.getsize(path)
    part_names = split_part_names(name, size)
    note_name = name + SPLIT_NOTE_SUFFIX
    print(f"  [SPLIT] {name} {size:,} B 超过飞书单文件 20MB 上限, 拆为 {len(part_names)} 卷")

    cleanup_split_residue(token, folder_token, name, drop_self=True)

    tmpdir = tempfile.mkdtemp(prefix="feishu_split_")
    first_data = None
    try:
        part_sizes = split_file_to_parts(path, tmpdir, part_names)
        if sum(part_sizes) != size:
            raise Exception(f"切分后总字节 {sum(part_sizes):,} != 原文件 {size:,}, 拒绝上传")
        for idx, (pname, psize) in enumerate(zip(part_names, part_sizes)):
            d = upload_all_once(token, folder_token, os.path.join(tmpdir, pname), pname)
            if d.get("code") != 0:
                raise Exception(f"分卷上传失败[{pname}]: code={d.get('code')} {d.get('msg')}")
            if idx == 0:
                first_data = d.get("data") or {}
            print(f"    分卷 {idx + 1}/{len(part_names)}: {pname} ({psize:,} B) OK")

        note_path = os.path.join(tmpdir, note_name)
        with open(note_path, "w", encoding="utf-8") as fh:
            fh.write(build_merge_note(name, size, part_names, part_sizes))
        d = upload_all_once(token, folder_token, note_path, note_name)
        if d.get("code") != 0:
            raise Exception(f"合并说明上传失败[{note_name}]: code={d.get('code')} {d.get('msg')}")
        print(f"    合并说明: {note_name} OK")
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

    data = dict(first_data or {})
    data["_split_parts"] = part_names
    data["_split_note"] = note_name
    data["_original_size"] = size
    return data


def upload_file(token, folder_token, path):
    name = os.path.basename(path)
    size = os.path.getsize(path)
    if size > FEISHU_SINGLE_LIMIT:
        return upload_split(token, folder_token, path)
    # 若上一版同名产物是分卷形态, 这里要把它清掉, 否则目录里会同时留两种形态
    cleanup_split_residue(token, folder_token, name)
    if size <= MULTIPART_THRESHOLD:
        d = upload_all_once(token, folder_token, path, name)
        if d.get("code") == 1061043:  # 服务端判定超限,升级分片
            print(f"  [WARN] upload_all超限,自动升级分片上传: {name}")
            return upload_multipart(token, folder_token, path, name)
        if d.get("code") == 9499:
            # V10.31.0: 覆盖同名文件时 upload_all 偶发 9499 Bad Request
            # (删除后节点状态未收敛)。等 2s 重试一次, 仍失败就升级分片 ——
            # 分片路径的同名覆盖已实测可成功(同批次 19MB IPA 覆盖正常)。
            print(f"  [WARN] upload_all 覆盖返回 9499, 2s 后重试: {name}")
            time.sleep(2)
            d = upload_all_once(token, folder_token, path, name)
            if d.get("code") == 1061043:
                print(f"  [WARN] upload_all超限,自动升级分片上传: {name}")
                return upload_multipart(token, folder_token, path, name)
            if d.get("code") == 9499:
                print(f"  [WARN] upload_all 仍返回 9499, 升级分片上传覆盖: {name}")
                return upload_multipart(token, folder_token, path, name)
        if d.get("code") != 0:
            raise Exception(f"上传失败[{name}]: code={d.get('code')} {d.get('msg')}")
        return d["data"]
    return upload_multipart(token, folder_token, path, name)


def main():
    assets_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(PROJECT_ROOT, "release")
    if not os.path.isdir(assets_dir):
        print(f"[错误] 产物目录不存在: {assets_dir}")
        print("  Android本地构建: scripts/build_android.sh 产物在 release/")
        print("  或从GitHub Release下载: tcg_poweroff_v{ver}.apk / *_ios.ipa / *.sha256")
        sys.exit(1)
    files = sorted(f for f in os.listdir(assets_dir)
                   if os.path.isfile(os.path.join(assets_dir, f)) and not f.startswith("."))
    if not files:
        print(f"[错误] 产物目录为空: {assets_dir}")
        sys.exit(1)

    print(f"[{time.strftime('%H:%M:%S')}] 发版产物同步(脚本:{UPDATED_AT})")
    print(f"  版本: v{APP_VERSION} | 产物数: {len(files)} | 目录: {assets_dir}")
    for f in files:
        print(f"    - {f} ({os.path.getsize(os.path.join(assets_dir, f)):,} B)")

    token = get_token()
    app_folder = get_or_create_folder(token, FOLDER_TOKEN, DATA_FOLDER_NAME)
    rel_folder = get_or_create_folder(token, app_folder, RELEASE_FOLDER_NAME)
    ver_folder = get_or_create_folder(token, rel_folder, f"v{APP_VERSION}")
    print(f"  目标: {DATA_FOLDER_NAME}/{RELEASE_FOLDER_NAME}/v{APP_VERSION} (folder={ver_folder[:12]}...)")

    results = []
    for name in files:
        path = os.path.join(assets_dir, name)
        deleted = delete_if_exists(token, ver_folder, name)
        d = upload_file(token, ver_folder, path)
        results.append((name, os.path.getsize(path), d.get("file_token", "")))
        if d.get("_split_parts"):
            print(f"  [OK] {name} 超 20MB, 已拆为 {len(d['_split_parts'])} 卷 + "
                  f"`{d['_split_note']}`(首卷 file_token={str(d.get('file_token'))[:16]}...)")
        else:
            print(f"  [OK] {'覆盖' if deleted else '新增'} {name} → file_token={str(d.get('file_token'))[:16]}...")

    # 终验: 重新列举目标目录 —— "在" 且 "唯一"(V10.27.7 起同名副本也算失败)
    print(f"\n=== 云端目录终验 (v{APP_VERSION}) ===")
    groups = list_children_all(token, ver_folder)
    ok = True
    for name, size, _ in results:
        # V10.34.2: >20MB 的产物在云端是"分卷 + 合并说明", 按 expected_feishu_names
        # 校验; 仍按原名找会把拆卷成功误判成缺失。
        expect = expected_feishu_names(os.path.join(assets_dir, name))
        parts_ok = True
        for en in expect:
            got = [f for f in groups.get(en, []) if f.get("type") == "file"]
            if not got:
                parts_ok = False
                ok = False
                print(f"  ✗ {en} 未在云端发现!")
            elif len(got) > 1:
                parts_ok = False
                ok = False
                print(f"  ✗ {en} 有 {len(got)} 份同名副本(应唯一)")
        if parts_ok:
            if len(expect) == 1:
                print(f"  ✓ {name}")
            else:
                print(f"  ✓ {name} (拆卷 {len(expect) - 1} 份 + 合并说明)")
    print(f"\n[{'完成 ✔' if ok else '存在缺失 ✗'}] 共 {len(results)} 个产物 → 飞书 {DATA_FOLDER_NAME}/{RELEASE_FOLDER_NAME}/v{APP_VERSION}/")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
