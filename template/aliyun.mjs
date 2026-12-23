import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { setTimeout as wait } from 'node:timers/promises'

const version = '2026-08-20'
const region = 'cn-beijing'
const image = 'fc-e2b-registry.cn-beijing.cr.aliyuncs.com/runtime-v2/code-interpreter-v1-jupyter:v0.0.55'
const templateName = process.env.E2B_TEMPLATE_NAME || 'aresclaw-dsh-rc3-web'
const teamID = process.env.SANDBOX_TEAM_ID
const read = (file) => readFileSync(new URL(file, import.meta.url))
const dsh = JSON.parse(read('./package.json')).dependencies['@deepseek-ai/dsh']
if (!/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(dsh)) throw new Error('Pin the DSH version')
const nodeVersion = '24.22.3'
const nodeSha256 = '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2'
const run = cmd => ({ type: 'RUN', args: ['set -eu; ' + cmd, 'root'] })

// Only ship the three guest files. Never send a project directory or a runtime environment.
function fileSteps(input, dest, mode) {
  const data = gzipSync(read(input)).toString('base64')
  const chunks = data.match(/.{1,3000}/g)
  return [
    ...chunks.map((s, i) => run(`printf %s '${s}' ${i ? '>>' : '>'} ${dest}.b64`)),
    run(`base64 -d ${dest}.b64 | gzip -dc > ${dest}; chmod ${mode} ${dest}; rm ${dest}.b64`),
  ]
}

// Compile only the stock Web profile in a fresh, disposable home. Persist no running server.
const warmup = [
  'set -eu',
  'home=$(mktemp -d)',
  `trap 'rm -rf -- "$home"' EXIT`,
  'cd "$home"',
  'env -i HOME="$home" DSH_HOME="$home/.dsh" PATH=/opt/node/bin:/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 DSH_TELEMETRY_DISABLED=1 CI=1 NODE_COMPILE_CACHE=/opt/dsh-compile /usr/bin/setpriv --no-new-privs /opt/node/bin/node /opt/dsh/node_modules/.bin/dsh --profile web --patch /opt/aresclaw/web.patch.yml --no-open --host 127.0.0.1 --port 3081 > web.log 2>&1 &',
  'pid=$!',
  'for i in $(seq 1 400); do grep -q "^dsh web:" web.log && break; kill -0 "$pid"; sleep 0.1; done',
  'kill -TERM "$pid"',
  'wait "$pid" || true',
  'grep -q "^dsh web:" web.log',
  'test -n "$(find /opt/dsh-compile -type f -print -quit)"',
].join('\n')

const steps = [
  run('id user; install -d -m 755 /opt/dsh /opt/aresclaw /opt/node; ' +
      'install -d -m 700 -o user -g user /workspace/project /home/user/.dsh-cloud; ' +
      'command -v tar; command -v python3'),
  run(`file=node-v${nodeVersion}-linux-x64.tar.gz; ` +
      `for base in https://npmmirror.com/mirrors/node https://nodejs.org/dist; do ` +
      `curl -fsSL --max-time 100 --retry 1 "$base/v${nodeVersion}/$file" -o /opt/node.tar.gz && ` +
      `echo "${nodeSha256}  /opt/node.tar.gz" | sha256sum -c - && break; done; ` +
      `echo "${nodeSha256}  /opt/node.tar.gz" | sha256sum -c -; ` +
      'tar xzf /opt/node.tar.gz --strip-components=1 --no-same-owner -C /opt/node; rm /opt/node.tar.gz; ' +
      'for bin in node npm npx; do ln -sf /opt/node/bin/$bin /usr/local/bin/$bin; done; ' +
      `test "$(/opt/node/bin/node -v)" = v${nodeVersion}`),
  run('cd /opt/dsh; export PATH=/opt/node/bin:$PATH npm_config_nodedir=/opt/node npm_config_cache=/opt/dsh-npm-cache; ' +
      `npm install --omit=dev --no-fund --no-audit --fetch-retries=1 --registry=https://registry.npmmirror.com @deepseek-ai/dsh@${dsh} || ` +
      `npm install --omit=dev --no-fund --no-audit --fetch-retries=1 --registry=https://registry.npmjs.org @deepseek-ai/dsh@${dsh}; ` +
      `npm cache clean --force; test "$(node -p "require('./node_modules/@deepseek-ai/dsh/package.json').version")" = "${dsh}"`),
  ...fileSteps('../guest/web.patch.yml', '/opt/aresclaw/web.patch.yml', '644'),
  run('test -s /opt/aresclaw/web.patch.yml; ' +
      'test -x /opt/dsh/node_modules/.bin/dsh; test -z "$(ls -A /workspace/project /home/user/.dsh-cloud | grep -vE \'^(/|$)\' || true)"'),
  run('install -d -m 700 -o user -g user /opt/dsh-compile; test -x /usr/bin/setpriv'),
  { type: 'RUN', args: [warmup, 'user'] },
  { type: 'USER', args: ['user'] },
  { type: 'WORKDIR', args: ['/workspace/project'] },
]
const runtimeConfig = {
  cpu: 2, memorySize: 2048, diskSize: 15360, internetAccess: true,
  sandboxConfig: { generation: 2, image, steps },
}

function request(method, id = '', body) {
  const args = ['sandbox', method, '/pop/' + version + '/templates' + (id ? '/' + id : ''),
    '--region', region, '--version', version, '--endpoint', 'sandbox.' + region + '.aliyuncs.com', '--force']
  if (method !== 'POST') args.push('--teamID', teamID)
  if (body) args.push('--header', 'Content-Type=application/json', '--body', JSON.stringify(body))
  if (process.env.ALIYUN_PROFILE) args.push('--profile', process.env.ALIYUN_PROFILE)
  if (process.env.ALIYUN_CONFIG_PATH) args.push('--config-path', process.env.ALIYUN_CONFIG_PATH)
  const result = execFileSync('aliyun', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
  return JSON.parse(result)
}

async function build() {
  if (process.argv.includes('--check')) {
    console.log({ image, dsh, nodeVersion, templateName, steps: steps.length, bytes: JSON.stringify(runtimeConfig).length })
    return
  }
  if (!teamID) throw new Error('Set SANDBOX_TEAM_ID for the target team in Beijing')
  let id = process.env.ARES_BUILD_ID
  if (id && !/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('Invalid template ID')
  if (!id) {
    const result = request('POST', '', { teamID, name: templateName, runtimeConfig })
    id = result.templateID
    if (!id) throw new Error('CreateTemplate returned no templateID. Check ListTemplates before retrying.')
    console.log('Created', id)
  } else if (process.argv.includes('--update')) {
    const existing = request('GET', id)
    if (existing.name !== templateName || !['error', 'updateFailed', 'ready'].includes(existing.status?.state)) throw new Error('Refusing to replace a busy or unrelated template')
    request('PUT', id, { runtimeConfig })
    await wait(4000)
  }
  const deadline = Date.now() + 1_200_000
  let previous
  do {
    const info = request('GET', id)
    const state = info.status?.state
    if (!state) throw new Error('Missing build status')
    if (previous !== state) console.log('Template', id, state)
    previous = state
    if (state === 'ready') return
    if (state === 'error' || state === 'updateFailed') throw new Error(info.status?.reason?.message || state)
    await wait(6000)
  } while (Date.now() < deadline)
  throw new Error('Build pending. Set ARES_BUILD_ID to resume polling.')
}

build().catch(err => {
  console.error(String(err.stderr || err.message).replace(/[A-Za-z0-9+/=_-]{60,}/g, '[omitted]').slice(0, 1200))
  process.exitCode = 1
})
