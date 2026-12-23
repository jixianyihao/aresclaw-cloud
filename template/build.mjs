import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Template, defaultBuildLogger } from 'e2b'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TEMPLATE_NAME = process.env.E2B_TEMPLATE_NAME || 'aresclaw-dsh-0-3-0-rc-3'
const BASE_IMAGE = 'node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530'

function buildTemplate() {
  return Template({ fileContextPath: ROOT })
    .fromImage(BASE_IMAGE)
    .setUser('root')
    .runCmd(
      'test "$(node -v)" = "v24.22.3" && ' +
      'apt-get update && ' +
      'DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ' +
      'bash bubblewrap build-essential ca-certificates curl python3 python3-venv ripgrep tar util-linux zstd && ' +
      'rm -rf /var/lib/apt/lists/* && mkdir -p /opt/dsh /opt/aresclaw',
    )
    .copy('template/package.json', '/opt/dsh/package.json', { mode: 0o644 })
    .runCmd(
      'cd /opt/dsh && npm_config_nodedir=/usr/local npm install --omit=dev --no-audit --no-fund && ' +
      'npm cache clean --force',
    )
    .copy('guest/web.patch.yml', '/opt/aresclaw/', { mode: 0o644 })
    .runCmd(
      '(id user >/dev/null 2>&1 || useradd -m -s /bin/bash user) && ' +
      'ln -s /usr/local /opt/node && install -d -m 0700 -o user -g user /workspace/project /home/user/.dsh-cloud /opt/dsh-compile && ' +
      '/opt/dsh/node_modules/.bin/dsh --version | grep -qx "0.3.0-rc.3"',
    )
    .setEnvs({ DSH_TELEMETRY_DISABLED: '1' })
    .setWorkdir('/workspace/project')
}

async function main() {
  const checkOnly = process.argv.includes('--check')
  const requiredFiles = [
    'template/package.json',
    'template/Dockerfile',
    'guest/web.patch.yml',
  ]
  for (const rel of requiredFiles) {
    const full = path.join(ROOT, rel)
    if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
      throw new Error(`Missing required template input: ${rel}`)
    }
  }

  if (!checkOnly && (process.env.E2B_DOMAIN || 'cn-beijing.sandbox.aliyuncs.com').endsWith('.sandbox.aliyuncs.com')) {
    await import('./aliyun.mjs')
    return
  }

  const template = buildTemplate()
  if (checkOnly) {
    const spec = JSON.parse(await Template.toJSON(template, false))
    const stepTypes = (spec.steps ?? []).map((s) => s.type)
    console.log(JSON.stringify({
      ok: true,
      name: TEMPLATE_NAME,
      baseImage: BASE_IMAGE,
      steps: stepTypes.length,
      stepTypes,
      requiredFiles,
    }, null, 2))
    return
  }

  if (!process.env.E2B_API_KEY) {
    throw new Error('E2B_API_KEY is required to build the E2B template')
  }
  const domain = process.env.E2B_DOMAIN || 'cn-beijing.sandbox.aliyuncs.com'
  const apiUrl = process.env.E2B_API_URL || `https://api.${domain}`
  const result = await Template.build(template, TEMPLATE_NAME, {
    apiKey: process.env.E2B_API_KEY,
    domain,
    apiUrl,
    cpuCount: Number(process.env.E2B_TEMPLATE_CPU || '2'),
    memoryMB: Number(process.env.E2B_TEMPLATE_MEMORY_MB || '2048'),
    onBuildLogs: defaultBuildLogger(),
  })
  console.log(JSON.stringify({ ok: true, name: TEMPLATE_NAME, templateId: result.templateId, buildId: result.buildId }))
}

main().catch((err) => {
  console.error('TEMPLATE_BUILD_ERROR', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
