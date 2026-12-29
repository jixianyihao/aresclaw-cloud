#!/usr/bin/env python3
"""Build the offline API catalog from the two OpenAPI documents and curated examples."""
from collections import defaultdict
from copy import deepcopy
from pathlib import Path
import argparse
import csv
import io
import json
import re

CORE = 'aresclaw-gateway.openapi.json'
DSH = 'dsh.openapi.json'
ALL = 'aresclaw-all.openapi.json'
POST = 'aresclaw-gateway.postman_collection.json'


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, indent=2)


def request_key(request):
    path = request['url']['raw'].removeprefix('{{baseUrl}}').split('?', 1)[0]
    aliases = {'archiveSessionId': 'sessionId', 'adminUser': 'user'}
    path = re.sub(r'\{\{(\w+)\}\}', lambda m: '{' + aliases.get(m[1], m[1]) + '}', path)
    return request['method'], path


def requests(items):
    for item in items:
        if 'request' in item:
            yield item
        else:
            yield from requests(item['item'])


def resolve(doc, ref):
    if '$ref' not in ref:
        return ref
    item = doc
    for name in ref['$ref'].removeprefix('#/').split('/'):
        item = item[name]
    return item


def verify_refs(doc, label):
    missing = []
    def walk(node):
        if isinstance(node, dict):
            ref = node.get('$ref')
            if isinstance(ref, str) and ref.startswith('#/'):
                try:
                    resolve(doc, {'$ref': ref})
                except (KeyError, TypeError):
                    missing.append(ref)
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)
    walk(doc)
    assert not missing, f'Broken $ref in {label}: {sorted(set(missing))}'


def parameters(core, op):
    parts = []
    labels = {'header': '请求头', 'path': '路径', 'query': '查询'}
    for parameter in op.get('parameters', []):
        p = resolve(core, parameter)
        parts.append(labels[p['in']] + ' ' + p['name'] + ('' if p.get('required') else '（可选）'))
    if 'requestBody' in op:
        content = op['requestBody']['content']
        if 'application/json' in content:
            schema = resolve(core, content['application/json']['schema'])
            required = list(schema.get('required', []))
            if 'oneOf' in schema:
                options = ['、'.join(s['required']) for s in schema['oneOf']]
                required.append(' 或 '.join(options))
            if required:
                parts.append('JSON 必填 ' + '，'.join(required))
            elif 'sandbox_id' in schema.get('properties', {}):
                parts.append('JSON 对象，sandbox_id 可选' if op['requestBody'].get('required')
                             else '可选 JSON 字段 sandbox_id')
            else:
                parts.append('JSON 对象')
        elif 'application/octet-stream' in content:
            parts.append('原始文件字节')
        else:
            parts.append('表单 user、pass')
    return '，'.join(parts) or '无必填参数'


def gateway_item(core, verb, path, op, item):
    """Keep hand-written Postman examples and scripts, but derive catalog text from OpenAPI."""
    security = op['security']
    scheme = next(iter(security[0])) if security else ''
    auth = {'AdminToken': '管理员 Bearer 令牌', 'AgentToken': '业务客户端 Bearer 令牌',
            'WebSession': '网站登录', 'OAuthFlow': '同一浏览器的临时 Cookie', '': '无需登录'}[scheme]
    if 'x-required-scope' in op:
        auth += ' · ' + op['x-required-scope']
    request = item['request']
    item['name'] = op['summary']
    request['description'] = op['description']
    if {'$ref': '#/components/parameters/IdempotencyKey'} in op.get('parameters', []):
        key = core['components']['parameters']['IdempotencyKey']
        headers = request.setdefault('header', [])
        if not any(h['key'] == key['name'] for h in headers):
            headers.insert(0, {'key': key['name'], 'value': '{{idempotencyKey}}',
                               'disabled': True, 'description': key['description']})
    # An empty sandbox_id is invalid. Keep optional selectors off in new examples.
    if {'$ref': '#/components/parameters/WebSandbox'} in op.get('parameters', []):
        selector = core['components']['parameters']['WebSandbox']
        query = request['url'].setdefault('query', [])
        if not any(q['key'] == selector['name'] for q in query):
            query.append({'key': selector['name'], 'value': '{{sandbox_id}}',
                          'description': selector['description'], 'disabled': True})
    if scheme in ('AgentToken', 'AdminToken'):
        token = 'adminToken' if scheme == 'AdminToken' else 'agentToken'
        assert request['auth']['bearer'][0]['value'] == '{{' + token + '}}', path
    else:
        assert request['auth']['type'] == 'noauth', path
    body = request.get('body', {})
    example = body.get('raw', '')
    if body.get('mode') == 'urlencoded':
        example = '&'.join(v['key'] + '=' + v['value'] for v in body['urlencoded'])
    codes = '/'.join(sorted(c for c in op['responses'] if c.startswith(('2', '3'))))
    return dict(key=op['operationId'], sub=op['x-use-case'], title=op['summary'], verb=verb, path=path,
                auth=auth, note=op['description'], example=example, params=parameters(core, op), codes=codes)


def refresh_gateway(core, dsh, viewer, table):
    folders = defaultdict(list)
    for path, methods in core['paths'].items():
        for method, op in methods.items():
            key = method.upper(), path
            folders[op['x-apifox-folder']].append(gateway_item(core, *key, op, table[key]))
    # DSH examples are tied to a specific plugin snapshot. Preserve their payloads and WS subscriptions.
    keys = set()
    for area in viewer['areas']:
        for section in area['sections']:
            native = [r for r in section['items'] if r['verb'] == 'WS' or r['path'] in dsh['paths']]
            rows = []
            for sub in section['sub']:
                folder = '/'.join([area['name'], section['name'], sub])
                rows.extend(folders.pop(folder, []))
                rows.extend(r for r in native if r['sub'] == sub)
            section['items'] = rows
            for row in rows:
                assert row['key'] not in keys, row['key']
                keys.add(row['key'])
    assert not folders, list(folders)
    for flow in viewer['flows']:
        assert set(flow['keys']) <= keys, flow


def serialize(core, dsh, postman, viewer, table):
    all_doc = deepcopy(core)
    all_doc['info']['title'] = 'AresClaw 接口手册'
    all_doc['x-websocket'] = dsh['x-websocket']
    all_doc['x-dsh-version'] = dsh['info']['version']
    for group, objects in dsh['components'].items():
        all_doc['components'].setdefault(group, {})
        for name, obj in objects.items():
            if name in all_doc['components'][group]:
                assert all_doc['components'][group][name] == obj, name
            all_doc['components'][group][name] = obj
    api = {}
    for doc in [core, dsh]:
        for path, ops in doc['paths'].items():
            for verb, operation in ops.items():
                key = (verb.upper(), path)
                assert key not in api, key
                api[key] = operation, doc
    all_doc['paths'] = {}
    all_doc['tags'] = []
    all_doc['x-tagGroups'] = []
    postman['item'] = []
    sheet = io.StringIO(newline='')
    writer = csv.writer(sheet, quoting=csv.QUOTE_ALL, lineterminator='\n')
    writer.writerow(['使用场景','功能','操作分组','我要做什么','请求方法','接口路径','WebSocket 订阅名','身份验证',
                     '必填参数或请求体','成功状态','调用说明','处理方','operationId'])
    seen = set()
    ws = set()
    md = []
    for ai, area in enumerate(viewer['areas'], 1):
        a = area['name']
        md += [f'<a id="area{ai}"></a>', '## ' + a, '', area['desc'], '']
        area_post = {'name': a, 'description': area['desc'], 'item': []}
        postman['item'].append(area_post)
        tags = {'name': a, 'tags': []}
        all_doc['x-tagGroups'].append(tags)
        for si, section in enumerate(area['sections'], 1):
            s = section['name']
            tag = a + ' / ' + s
            tags['tags'].append(tag)
            all_doc['tags'].append({'name': tag, 'description': section['desc']})
            assert section['anchor'] == f's{ai}-{si}'
            md += [f'<a id="s{ai}-{si}"></a>', '### ' + s, '', section['desc'], '']
            sec_post = {'name': s, 'description': section['desc'], 'item': []}
            area_post['item'].append(sec_post)
            for sub in section['sub']:
                items = [r for r in section['items'] if r['sub'] == sub]
                if not items:
                    continue
                md += ['**' + sub + '**', '', '| 我要做什么 | 请求或订阅名 | 参数 |','| --- | --- | --- |']
                folder = {'name': sub, 'item': []}
                for r in items:
                    k = (r['verb'], r['path'])
                    isws = k[0] == 'WS'
                    opid, src = '', '沙盒'
                    if isws:
                        assert r['key'] not in ws
                        ws.add(r['key'])
                    else:
                        assert k not in seen, k
                        seen.add(k)
                        op, doc = api[k]
                        assert op['x-apifox-folder'] == '/'.join([a, s, sub]), k
                        assert table[k]['name'] == op['summary'] == r['title'], k
                        folder['item'].append(table[k])
                        opid = op['operationId']
                        src = '网关' if doc is core else '沙盒'
                        all_doc['paths'].setdefault(k[1], {})[k[0].lower()] = op
                    writer.writerow([a,s,sub,r['title'],*k,r['key'] if isws else '',r['auth'],r['params'],
                                     r['codes'],r['note'],src,opid])
                    address = 'WS ' + r['key'] if isws else ' '.join(k)
                    md.append('| ' + r['title'] + ' | `' + address + '` | ' + r['params'].replace('|', r'\|') + ' |')
                md.append('')
                if folder['item']:
                    sec_post['item'].append(folder)
        md += ['[回到目录](#top)', '']
    assert seen == set(api) == set(table), (set(api)-seen, set(table)-seen)
    assert ws == set(dsh['x-websocket']['endpoints'])
    print('Verified', len(seen), 'HTTP,', len(ws), 'WebSocket')
    return all_doc, '\ufeff' + sheet.getvalue(), '\n'.join(md)


def generate(source):
    def read(name):
        return (source / name).read_text(encoding='utf-8')

    core, dsh, postman = (json.loads(read(n)) for n in (CORE, DSH, POST))
    post = {}
    for item in requests(postman['item']):
        key = request_key(item['request'])
        assert key not in post, key
        post[key] = item
    prefix, payload = read('index.html').split('id="data">', 1)
    data, suffix = payload.split('</script>', 1)
    viewer = json.loads(data)
    refresh_gateway(core, dsh, viewer, post)
    verify_refs(core, CORE)
    combined, sheet, tables = serialize(core, dsh, postman, viewer, post)
    verify_refs(combined, ALL)

    def count(doc):
        return sum(len(methods) for methods in doc['paths'].values())

    counts = (f"网关 {count(core)} 个 HTTP 操作，DSH 模板 {dsh['info']['version']} "
              f"{count(dsh)} 个 HTTP 操作，合计 {count(combined)} 个 HTTP 操作。"
              f"另有 {len(dsh['x-websocket']['endpoints'])} 个 WebSocket 逻辑流。")
    start, end = '<!-- API:BEGIN -->', '<!-- API:END -->'
    before, remaining = read('README.md').split(start, 1)
    _, after = remaining.split(end, 1)
    md = before + start + '\n\n' + counts + '\n\n' + tables + '\n' + end + after
    html = prefix + 'id="data">' + encode(viewer).replace('<', r'\u003c') + '</script>' + suffix
    return {ALL: encode(combined) + '\n', POST: encode(postman) + '\n',
            'README.md': md, 'index.html': html, 'gateway-api.csv': sheet}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', type=Path, default=Path('docs/api'))
    parser.add_argument('--output', type=Path)
    parser.add_argument('--check', action='store_true', help='Report stale exports without modifying files')
    args = parser.parse_args()
    result = generate(args.input)
    dest = args.output or args.input
    if args.check:
        stale = [name for name, data in result.items()
                 if not (dest / name).exists() or (dest / name).read_bytes() != data.encode('utf-8')]
        if stale:
            raise SystemExit('Outdated exports: ' + ', '.join(stale))
        return
    dest.mkdir(parents=True, exist_ok=True)
    for name, data in result.items():
        (dest / name).write_bytes(data.encode('utf-8'))
    if dest.resolve() != args.input.resolve():
        for name in (CORE, DSH, 'dsh-catalog.json'):
            (dest / name).write_bytes((args.input / name).read_bytes())


if __name__ == '__main__':
    main()
