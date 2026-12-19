#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
scripts/deploy_cos_sts.py — 打包 sts-service 并更新到腾讯云 SCF (只换代码, 不动配置)

为什么需要它: 本地与 CI 都没有 serverless/tcb/scf CLI, 而 cos-ops 的修复(x-cos-copy-source
去协议前缀、中文/空格 key 签名重试)只落在仓库里没上云时, 线上函数仍是旧版:
App 改名 400、删中文 key 403, 只能走客户端降级。此脚本把「改代码 → 打包 → 上云 → 复测」
收敛成一条命令。

打包复用 scripts/pack_sts_service.py:
  · sts-service/cos-list.js、cos-ops.js 是转发壳, 打包时用 cloudfunctions/cos-sts/ 的
    真实实现覆盖(否则云上 init require 失败, 表现为 443 / 0 code exit unexpected);
  · 线上函数 InstallDependency=FALSE, node_modules 必须自包含。

用法:
  export TENCENTCLOUD_SECRET_ID=... TENCENTCLOUD_SECRET_KEY=...
  python3 scripts/deploy_cos_sts.py [--function cos-sts] [--region ap-shanghai]
                                    [--namespace default] [--dry-run]

退出码: 0 成功; 1 失败
"""
import argparse
import base64
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PACK = os.path.join(ROOT, 'scripts', 'pack_sts_service.py')
ZIP = os.path.join(ROOT, 'build', 'sts-service.zip')
HANDLER = 'index.main_handler'


def log(msg):
    print(msg, flush=True)


def pack(zip_path=ZIP):
    r = subprocess.run([sys.executable, PACK, '--out', zip_path],
                       cwd=ROOT, capture_output=True, text=True)
    out = (r.stdout or '') + (r.stderr or '')
    log(out.rstrip()[-3000:])
    if r.returncode != 0:
        raise SystemExit('[deploy] 打包失败, 已中止(未上传任何文件)')
    if not os.path.isfile(zip_path):
        raise SystemExit('[deploy] 打包产物不存在: ' + zip_path)
    return zip_path


def _obj_get(obj, name, default=None):
    """腾讯云 SDK 响应对象: 优先属性访问(对象无 to_json), 兼容 dict"""
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _resp_dict(resp):
    """把 GetFunction 响应收敛成脚本需要的字段, 避免依赖 to_json"""
    env = _obj_get(resp, 'Environment')
    raw = _obj_get(env, 'Variables') or {}
    variables = {}
    if isinstance(raw, dict):
        variables = dict(raw)
    else:
        # SDK 返回 [{'Key':..,'Value':..}] 列表
        for item in raw:
            k = _obj_get(item, 'Key')
            if k is not None:
                variables[k] = _obj_get(item, 'Value')
    return {
        'Handler': _obj_get(resp, 'Handler'),
        'Runtime': _obj_get(resp, 'Runtime'),
        'ModTime': _obj_get(resp, 'ModTime'),
        'Status': _obj_get(resp, 'Status'),
        'Environment': {'Variables': variables},
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--function', default='cos-sts')
    ap.add_argument('--region', default='ap-shanghai')
    ap.add_argument('--namespace', default='default')
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()

    sid = os.environ.get('TENCENTCLOUD_SECRET_ID') or os.environ.get('COS_SECRET_ID') \
        or os.environ.get('TCG_COS_SECRET_ID')
    skey = os.environ.get('TENCENTCLOUD_SECRET_KEY') or os.environ.get('COS_SECRET_KEY') \
        or os.environ.get('TCG_COS_SECRET_KEY')
    if not sid or not skey:
        log('[deploy] 缺少 TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY')
        return 1

    zip_path = pack()
    size = os.path.getsize(zip_path)
    log('[deploy] 代码包 %.1f KB: %s' % (size / 1024.0, zip_path))
    if size > 50 * 1024 * 1024:
        log('[deploy] 代码包超过 50MB, UpdateFunctionCode 直传会失败, 需先上传 COS 再引用')
        return 1
    if args.dry_run:
        log('[deploy] dry-run: 不调用云 API')
        return 0

    try:
        from tencentcloud.common import credential
        from tencentcloud.common.profile.client_profile import ClientProfile
        from tencentcloud.common.profile.http_profile import HttpProfile
        from tencentcloud.scf.v20180416 import scf_client, models
    except ImportError:
        log('[deploy] 安装 tencentcloud-sdk-python-scf ...')
        r = subprocess.run([sys.executable, '-m', 'pip', 'install', '-q',
                            'tencentcloud-sdk-python-scf'], capture_output=True, text=True)
        if r.returncode != 0:
            log('[deploy] pip 安装失败:\n' + (r.stderr or '')[-1500:])
            return 1
        from tencentcloud.common import credential
        from tencentcloud.common.profile.client_profile import ClientProfile
        from tencentcloud.common.profile.http_profile import HttpProfile
        from tencentcloud.scf.v20180416 import scf_client, models

    client = scf_client.ScfClient(
        credential.Credential(sid, skey), args.region,
        ClientProfile(httpProfile=HttpProfile(endpoint='scf.tencentcloudapi.com', reqTimeout=120)))

    # 1) 读线上函数: 记录改动前的 handler / 环境变量键, 用于最终核对配置未被覆盖
    try:
        q = models.GetFunctionRequest()
        q.FunctionName = args.function
        q.Namespace = args.namespace
        cfg = _resp_dict(client.GetFunction(q))
    except Exception as e:
        log('[deploy] GetFunction 失败(检查密钥是否有 SCF 读权限, 或函数名/地域是否匹配): %s' % e)
        return 1

    envs = (cfg.get('Environment') or {}).get('Variables') or {}
    before_keys = sorted(envs.keys())
    log('[deploy] 线上: handler=%s runtime=%s modTime=%s 环境变量=%d 个' % (
        cfg.get('Handler'), cfg.get('Runtime'), cfg.get('ModTime'), len(before_keys)))
    log('[deploy] 线上变量键: %s' % ', '.join(before_keys))
    required = ('TCG_COS_SECRET_ID', 'TCG_COS_SECRET_KEY', 'TCG_COS_BUCKET', 'TCG_COS_REGION')
    missing = [k for k in required if k not in envs]
    if missing:
        log('[deploy] 警告: 线上缺少 %s —— 代码更新不会补配置, 需在控制台补齐' % missing)

    # 2) 更新代码包(不带 Environment 字段, 配置保持原样)
    try:
        req = models.UpdateFunctionCodeRequest()
        req.FunctionName = args.function
        req.Namespace = args.namespace
        req.Handler = cfg.get('Handler') or HANDLER
        req.ZipFile = base64.b64encode(open(zip_path, 'rb').read()).decode('utf-8')
        req.Publish = 'false'  # SCF API 要求 string
        r = client.UpdateFunctionCode(req)
        log('[deploy] UpdateFunctionCode 已提交: RequestId=%s' % _obj_get(r, 'RequestId', 'n/a'))
    except Exception as e:
        log('[deploy] UpdateFunctionCode 失败: %s' % e)
        return 1

    # 3) 校验: 函数回到 Active, 且环境变量键未丢失
    import time
    for i in range(12):
        time.sleep(5)
        try:
            q2 = models.GetFunctionRequest()
            q2.FunctionName = args.function
            q2.Namespace = args.namespace
            cfg2 = _resp_dict(client.GetFunction(q2))
        except Exception as e:
            log('[deploy] 回读失败: %s' % e)
            continue
        st = cfg2.get('Status')
        log('[deploy] 等待 %ds: status=%s modTime=%s' % ((i + 1) * 5, st, cfg2.get('ModTime')))
        if st == 'Active':
            after_keys = sorted(((cfg2.get('Environment') or {}).get('Variables') or {}).keys())
            lost = [k for k in before_keys if k not in after_keys]
            if lost:
                log('[deploy] 严重: 环境变量丢失 %s, 请在控制台立即补回' % lost)
                return 1
            log('[deploy] 配置核对通过, 环境变量键仍为 %d 个' % len(after_keys))
            break
    else:
        log('[deploy] 函数在 60s 内未回到 Active, 请到控制台查看')
        return 1

    log('[deploy] 完成。线上冒烟: node scripts/check_sts_proxy_deploy.js --link-key <linkKey>')
    return 0


if __name__ == '__main__':
    sys.exit(main())
