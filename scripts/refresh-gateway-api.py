#!/usr/bin/env python3
"""Refresh OAuth contracts and regenerate the checked-in offline catalog; no access to a live gateway needed."""
from pathlib import Path
from copy import deepcopy
import argparse
import csv
import io
import json
import re

CORE = 'aresclaw-gateway.openapi.json'
DSH = 'dsh.openapi.json'
ALL = 'aresclaw-all.openapi.json'
POST = 'aresclaw-gateway.postman_collection.json'
CAT = 'dsh-catalog.json'
BASE = 'http://127.0.0.1:14318'
LOGIN = '/_ac/login'
CALLBACK = '/_ac/oauth/callback'
WEB = ('网站功能', '登录与沙盒', '登录与退出')
SSO = '网关在建立或重建 DSH 登录态时通过 Cookie: w3-sso=<access_token> 传给沙盒认证插件。后续 HTTP 和 WebSocket 请求只使用 DSH 会话 Cookie。'
AUTH = '网页先访问 GET /_ac/login。启用 OAuth 2.0 时在浏览器完成 OIDC 授权码登录，否则使用表单。后续网页请求使用网关 Cookie。外部系统的 /v1 接口另用 Bearer 令牌。'
OIDC = '仅 OAuth 模式启用。由认证中心重定向到同一浏览器，保留发起登录时的临时 Cookie。网关校验 state、PKCE 和 ID Token 的签名、签发方、受众及 nonce，再按 issuer 与 sub 显式匹配已有账号。成功设置网站 Cookie 并跳转到 /_ac/。请勿在 Postman 手填或重放授权码。'
WAKE = '等待 state=running 后再调用 DSH。复用在线沙盒，已暂停时先尝试连接原实例。' + SSO
PASSWORD = '仅在未启用 OAuth 时提交 user、pass 表单。成功返回 303，后续请求沿用网站 Cookie。启用 OAuth 后返回 405，请从 GET /_ac/login 开始。'
START = '未登录时，OAuth 模式返回 302，浏览器转到认证中心，临时 Cookie 有效期为 300 秒。密码模式返回 200 登录页。已有网站会话时返回 303，前往 /_ac/。'
LOGOUT = '清除当前站点会话并跳转。最后一个网站会话退出时异步尝试保存工作区并回收沙盒。此操作不注销上游认证中心会话。'


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, indent=2)


def request_key(request):
    path = request['url']['raw'].removeprefix('{{baseUrl}}').split('?', 1)[0]
    path = re.sub(r'\{\{(\w+)\}\}', r'{\1}', path).replace('{archiveSessionId}', '{sessionId}')
    return request['method'], path


def requests(items):
    for item in items:
        if 'request' in item:
            yield item
        else:
            yield from requests(item['item'])


def err(text, value):
    return {'description': text, 'content': {'application/json': {
        'schema': {'$ref': '#/components/schemas/Error'}, 'example': {'error': value}}}}


def update_auth(core, dsh, catalog, postman, viewer, table):
    paths = core['paths']
    schemes = core['components']['securitySchemes']
    for key, name in [('OAuthFlow', 'ac-oauth'), ('SecureOAuthFlow', '__Host-ac-oauth')]:
        schemes[key] = {'type': 'apiKey', 'in': 'cookie', 'name': name,
                        'description': '发起 OIDC 登录的浏览器自动携带，仅限回调使用。'}
    core['info'].update(version='0.1.0', description=AUTH + ' ' + SSO)
    dsh['info']['description'] = '在网关登录且 POST /_ac/api/wake 成功后调用。' + SSO + ' DSH 清单取自默认 Linux Web 模板，实际可用方法由插件和权限决定。'
    catalog['gatewayAuthentication'] = {'login': 'GET ' + LOGIN, 'callback': 'GET ' + CALLBACK,
                                        'wake': 'POST /_ac/api/wake', 'handoff': SSO}
    for doc in (core, dsh):
        doc['servers'] = [{'url': BASE, 'description': '内网部署端口转发示例。使用站点域名时替换为实际网关源地址。'}]
    postman['info']['description'] = AUTH + ' OAuth 回调仅供查阅。请逐条发送，集合包含删除、休眠、退出及执行任务等操作。'
    login_page = paths[LOGIN]['get']
    login_post = paths[LOGIN]['post']
    login_page['responses']['302'] = {'description': '启动 OIDC 授权码流程，设置临时 Cookie 并转向认证中心',
                                     'headers': deepcopy(login_post['responses']['303']['headers'])}
    login_page['responses']['502'] = err('认证服务暂时不可用', 'oauth-provider-unavailable')
    login_post['responses']['405'] = err('网站已启用 OAuth，无法提交密码', 'oauth-login-required')
    paths['/_ac/logout']['post']['responses']['303']['description'] = '清除网关 Cookie，跳转至登录入口或自动登录的门户'
    query = [
        {'name': name, 'in': 'query', 'required': name != 'iss',
         'schema': {'type': 'string', 'minLength': 1}, 'description': desc}
        for name, desc in [('code', '认证中心返回的一次性授权码，仅允许一个值。'),
                           ('state', '原样返回发起登录时的 state，仅允许一个值。'),
                           ('iss', '如提供，须与已配置的 issuer 一致。')]]
    paths[CALLBACK] = {'get': {'operationId': 'oauthCallback',
        'security': [{'OAuthFlow': []}, {'SecureOAuthFlow': []}], 'parameters': query,
        'responses': {'303': {'description': '清除临时 Cookie，创建网站会话并转到 /_ac/',
                             'headers': deepcopy(login_post['responses']['303']['headers'])},
                      '401': err('授权失败、已过期、重复回调或身份未映射', 'oauth-login-failed')}}}
    for key in ['oauthCode', 'oauthState', 'oauthIssuer', 'provider', 'model']:
        if not any(v['key'] == key for v in postman['variable']):
            postman['variable'].append({'key': key, 'type': 'string', 'value': ''})
    request = {'method': 'GET', 'header': [], 'auth': {'type': 'noauth'}, 'url': {
        'raw': '{{baseUrl}}' + CALLBACK + '?code={{oauthCode}}&state={{oauthState}}',
        'host': ['{{baseUrl}}'], 'path': CALLBACK.strip('/').split('/'), 'query': [
            {'key': c['name'], 'value': '{{' + value + '}}', 'description': c['description'],
             **({} if c['required'] else {'disabled': True})}
            for c, value in zip(query, ['oauthCode', 'oauthState', 'oauthIssuer'])]}}
    table['GET', CALLBACK] = {'request': request, 'protocolProfileBehavior': {'followRedirects': False}}
    web_rows = []
    for key, title, verb, path, auth, params, codes, note, example in [
        ('loginPage', '打开登录页或发起 OAuth 登录', 'GET', LOGIN, '无需登录', '无必填参数', '200/302/303', START, ''),
        ('oauthCallback', '接收 OAuth 登录回调', 'GET', CALLBACK, '同一浏览器的临时 Cookie',
         '查询 code、state，iss 可选', '303', OIDC, ''),
        ('login', '使用账号和密码登录', 'POST', LOGIN, '无需登录', '表单 user、pass', '303', PASSWORD,
         'user={{user}}&pass={{pass}}'),
        ('logout', '退出网站并清除 Cookie', 'POST', '/_ac/logout', '网站登录', '无请求体', '303', LOGOUT, '')
    ]:
        web_rows.append(dict(key=key, sub=WEB[2], title=title, verb=verb, path=path, auth=auth, note=note,
                             params=params, codes=codes, example=example))
        op = paths[path][verb.lower()]
        op.update(summary=title, description=note, tags=[' / '.join(WEB[:2])])
        op['x-apifox-folder'] = '/'.join(WEB)
        op['x-use-case'] = WEB[2]
        if key == 'login':
            op['description'] += ' 使用 URL 编码表单，最多 4096 字节。默认会话有效期 12 小时，可通过配置调整。'
        item = table[verb, path]
        item['name'] = title
        item['request']['description'] = op['description']
    web_keys = {r['key'] for r in web_rows}
    for area in viewer['areas']:
        if area['name'] == '外部系统接入':
            area['desc'] = '业务客户端使用独立的 Bearer 令牌。网站登录和 DSH 插件的凭据不用于这些操作。'
        for section in area['sections']:
            section['items'] = [r for r in section['items'] if r['key'] not in web_keys]
            if (area['name'], section['name']) == WEB[:2]:
                section['items'][:0] = web_rows
                section['desc'] = '先通过浏览器登录。OAuth 模式由认证中心回调，密码模式提交表单。查看上次同步的内容无需唤醒。'
            for r in section['items']:
                if r['key'] == 'wake':
                    r['note'] = WAKE
    wake = paths['/_ac/api/wake']['post']
    wake['description'] = WAKE
    table['POST', '/_ac/api/wake']['request']['description'] = WAKE
    viewer['flows'] = [
        {'name': '首次对话 · OAuth', 'keys': ['loginPage', 'oauthCallback', 'wake', 'session/create', 'session/prompt', 'session/wait']},
        {'name': '首次对话 · 密码', 'keys': ['login', 'wake', 'session/create', 'session/prompt', 'session/wait']}
    ] + [f for f in viewer['flows'] if not f['name'].startswith('首次对话')]


def serialize(core, dsh, catalog, postman, viewer, table):
    all_doc = deepcopy(core)
    all_doc['info'].update(title='AresClaw 接口手册', description=AUTH + ' ' + SSO)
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
        doc['paths'] = {}
    all_doc['paths'] = {}
    all_doc['tags'] = []
    all_doc['x-tagGroups'] = []
    postman['item'] = []
    sheet = io.StringIO(newline='')
    writer = csv.writer(sheet, quoting=csv.QUOTE_ALL)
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
            for doc in [core, dsh]:
                for t in doc['tags']:
                    if t['name'] == tag:
                        t['description'] = section['desc']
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
                        for out in [doc, all_doc]:
                            out['paths'].setdefault(k[1], {})[k[0].lower()] = op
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


def instructions(src, tables, core, dsh):
    top = src.split('## 常用调用顺序')[0]
    purposes = src.split('| 目的 | 顺序 | 要点 |', 1)[1].split('<a id="area1">', 1)[0].strip()
    examples = '3. 发起 `POST /api/session/create`' + src.split('3. 发起 `POST /api/session/create`',1)[1].split('## 导入与版本',1)[0]
    examples = re.sub(r'^当前网关已经挂载 14 个 .*$', '`/v1` 使用独立注册的客户端凭据。网站登录 Cookie 和传给 DSH 认证插件的 `w3-sso` 都不用于这些接口。', examples, flags=re.M)
    examples = examples.replace('当前任务和计划不接受 `code`、`template` 或 `model`，网关尚无 `business_templates` 查询或选择接口。','任务和计划按服务端配置分配沙盒。当前接口不接受 `code`、`template` 或 `model` 参数。')
    examples = re.sub(r'^4\. 如需指定模型，.*$', '4. 由企业 DSH 插件提供模型。可先调 `POST /api/models/catalog` 查询当前账号可用模型，再调 `POST /api/session/selectModel` 更改会话选择。集合中模型标识仅作示例。', examples, flags=re.M)
    count = lambda doc: sum(map(len, doc['paths'].values()))
    return top + """## 常用调用顺序

将 `baseUrl` 设为实际网关地址。`http://127.0.0.1:14318` 是内网端口转发示例。本地开发默认使用 `http://127.0.0.1:4318`。浏览器同源请求的 Origin 需匹配站点地址。外部系统单独配置 `agentToken`。

| 目的 | 顺序 | 要点 |
""" + purposes + """

""" + tables + """
<a id="chat"></a>
## 示例一 · 登录后发消息

1. 用浏览器访问 `GET /_ac/login`。按站点启用的方式完成登录。

   - **OAuth 2.0 / OIDC**　网关返回 302 并写入临时 HttpOnly Cookie，浏览器前往认证中心。认证完成后，由同一浏览器在 300 秒内回到 `GET /_ac/oauth/callback`，携带 `code` 和 `state`。如传 `iss`，它应匹配配置的发行方。网关通过 PKCE 授权码流程校验身份，按 `issuer + sub` 映射已有账号，成功后返回 303，跳转到 `/_ac/`。认证中心不可用时登录入口可返回 502，回调失败或账号未映射时返回 401。Postman 中的回调条目只供查阅，请勿复制或重放真实授权码。
   - **账号密码**　未启用 OAuth 时返回登录页。可在 Postman 设置 `user` 和 `pass`，以 URL 编码表单发送 `POST /_ac/login`，成功返回 303。OAuth 启用时此接口返回 405。

   两种登录方式都使用网关会话 Cookie。HTTP 回环环境使用 `acaccess`，启用安全 Cookie 时使用 `__Host-acaccess`。门户退出调用 `POST /_ac/logout`，上游登录状态由认证中心管理。

2. 发送 `POST /_ac/api/wake`，等待 `state=running`。采用 OAuth 时，网关在建立或重新建立 DSH 登录态时向认证插件发送 `Cookie: w3-sso=<access_token>`。业务调用方无需提交该 Cookie。后续 HTTP 与 WebSocket 代理仅使用 DSH 登录后签发的会话 Cookie。手动休眠调用 `POST /_ac/api/sleep`，再用 `wake` 恢复。

""" + examples + f"""## 导入与版本

导入 [完整 OpenAPI](aresclaw-all.openapi.json) 或 [Postman 集合](aresclaw-gateway.postman_collection.json)。也可单独导入 [网关部分](aresclaw-gateway.openapi.json) 或 [DSH 部分](dsh.openapi.json)。请按需逐条发送请求，集合含删除、休眠和运行模型等操作。

网关 `{core['info']['version']}` 包含 {count(core)} 个 HTTP 操作。DSH `{dsh['info']['version']}` 默认模板声明 {count(dsh)} 个 HTTP 操作，共 {count(core)+count(dsh)} 个 HTTP 操作。另有 {len(dsh['x-websocket']['endpoints'])} 个 WebSocket 逻辑流。

- 网关路由依据 `src/server/app.ts`、`src/server/portal-api.ts`、`src/server/web-assets.ts`、`src/agent/http.ts` 与 `src/agent/tasks.ts`。登录与代理逻辑见 `src/auth/web-oauth.ts`、`src/runtime/pool.ts` 及 `src/proxy/dsh-client.ts`。
- [DSH 方法目录](dsh-catalog.json) 按默认 Linux Web 模板静态分类。可选插件、桌面专用和未启用的方法不计入默认清单。企业插件和实际权限会影响可用方法及模型。
- 本目录已按源码整理，具体上线状态需在内网核对。`GET /_ac/api/web-assets` 可查询预缓存网页资源。模型代理、CubeAPI、envd、运维平台不在网站外部 API 范围内。
"""


def generate(source, dest):
    read = lambda n: (source / n).read_text(encoding='utf-8')
    core, dsh, catalog, postman = [json.loads(read(n)) for n in (CORE,DSH,CAT,POST)]
    post = {request_key(item['request']): item for item in requests(postman['item'])}
    prefix, data = read('index.html').split('id="data">',1)
    data, suffix = data.split('</script>',1)
    viewer = json.loads(data)
    update_auth(core, dsh, catalog, postman, viewer, post)
    # Only the examples use variables; the plugin's request and response schemas stay authoritative.
    for method in ('session/selectModel','subagents/selectModelByUser'):
        path = '/api/' + method
        values = {'provider': '{{provider}}', 'model': '{{model}}'}
        request = dsh['paths'][path]['post']['requestBody']['content']['application/json']
        request['example']['payload']['args']['request'].update(values)
        next(o for o in catalog['methods'] if o['method'] == method)['example']['payload']['args']['request'].update(values)
        payload = post['POST', path]['request']['body']
        example = json.loads(payload['raw'])
        example['payload']['args']['request'].update(values)
        payload['raw'] = encode(example)
        next(item for a in viewer['areas'] for sec in a['sections'] for item in sec['items']
             if item['key'] == method)['example'] = payload['raw']
    combined, sheet, tables = serialize(core,dsh,catalog,postman,viewer,post)
    md = instructions(read('README.md'),tables,core,dsh)
    suffix = suffix.replace("const short={login:'登录网站'", "const short={loginPage:'发起登录',oauthCallback:'完成回调',login:'密码登录'")
    suffix = suffix.replace("'M4 MiniMax'", "'模型提供方 provider model'")
    html = prefix + 'id="data">' + encode(viewer).replace('<',r'\u003c') + '</script>' + suffix
    output = {CORE:core, DSH:dsh, CAT:catalog, POST:postman, ALL:combined,
              'README.md':md, 'index.html':html, 'gateway-api.csv':sheet}
    dest.mkdir(parents=True,exist_ok=True)
    for name, data in output.items():
        s = data if isinstance(data,str) else encode(data) + '\n'
        (dest / name).write_bytes(s.encode('utf-8'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', type=Path, default=Path('docs/api'))
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    generate(args.input, args.output or args.input)
