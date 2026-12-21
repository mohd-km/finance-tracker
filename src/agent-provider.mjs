import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

// One small adapter for every way the Input Engine can think.
// Order in auto mode: custom command, API key, installed coding CLI, then the
// deterministic local engine, which always works and never leaves the machine.

export const CLI_AGENTS = {
  claude: { label: 'Claude CLI', args: () => ['-p', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence'], stdin: true },
  codex: { label: 'Codex CLI', args: () => ['--ask-for-approval', 'never', 'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '-'], stdin: true },
  gemini: { label: 'Gemini CLI', args: () => ['--approval-mode', 'plan', '--output-format', 'text'], stdin: true },
  agy: { label: 'Antigravity CLI', args: (prompt) => ['--mode', 'plan', '--sandbox', '-p', prompt], stdin: false },
};

const API_LABELS = { openai: 'OpenAI API', anthropic: 'Anthropic API', 'gemini-api': 'Gemini API', ollama: 'Ollama' };

export function findExecutable(command, env = process.env) {
  const names = process.platform === 'win32' ? [`${command}.exe`, `${command}.cmd`] : [command];
  for (const dir of String(env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const file = join(dir, name);
      try {
        accessSync(file, constants.X_OK);
        if (statSync(file).isFile()) return file;
      } catch {
        // keep looking through PATH
      }
    }
  }
  return '';
}

function runCli(file, args, prompt, { env, shell = false, stdin = true, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      env, shell, timeout: timeoutMs, maxBuffer: 256 * 1024, killSignal: 'SIGKILL', windowsHide: true,
    }, (error, stdout) => {
      if (error) return reject(new Error('The CLI agent did not answer'));
      const text = String(stdout || '').trim();
      return text ? resolve(text) : reject(new Error('The CLI agent returned an empty answer'));
    });
    child.stdin?.on('error', () => {});
    if (stdin) child.stdin?.end(prompt);
    else child.stdin?.end();
  });
}

async function postJson(fetcher, url, headers, body, timeoutMs = 45_000) {
  const response = await fetcher(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Provider request failed (${response.status})`);
  return response.json();
}

function apiProvider(kind, env, fetcher) {
  if (kind === 'openai' && env.OPENAI_API_KEY?.trim()) {
    return async (prompt, opts = {}) => {
      const model = opts.tier === 'think'
        ? (env.OPENAI_THINK_MODEL || env.OPENAI_MODEL || 'gpt-4o')
        : (env.OPENAI_FAST_MODEL || env.OPENAI_MODEL || 'gpt-4o-mini');
      const data = await postJson(fetcher, 'https://api.openai.com/v1/chat/completions',
        { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
        { model, messages: [{ role: 'user', content: prompt }], temperature: 0.2 });
      return data.choices?.[0]?.message?.content?.trim();
    };
  }
  if (kind === 'anthropic' && env.ANTHROPIC_API_KEY?.trim()) {
    return async (prompt, opts = {}) => {
      const model = opts.tier === 'think'
        ? (env.ANTHROPIC_THINK_MODEL || env.ANTHROPIC_MODEL || 'claude-3-5-sonnet-latest')
        : (env.ANTHROPIC_FAST_MODEL || env.ANTHROPIC_MODEL || 'claude-3-5-haiku-latest');
      const data = await postJson(fetcher, 'https://api.anthropic.com/v1/messages',
        { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        { model, max_tokens: 500, messages: [{ role: 'user', content: prompt }] });
      return data.content?.filter((p) => p.type === 'text').map((p) => p.text).join('\n').trim();
    };
  }
  if (kind === 'gemini-api' && env.GEMINI_API_KEY?.trim()) {
    return async (prompt, opts = {}) => {
      const rawModel = opts.tier === 'think'
        ? (env.GEMINI_THINK_MODEL || env.GEMINI_MODEL || 'gemini-2.5-pro')
        : (env.GEMINI_FAST_MODEL || env.GEMINI_MODEL || 'gemini-2.5-flash');
      const model = encodeURIComponent(rawModel);
      const data = await postJson(fetcher, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        { 'x-goog-api-key': env.GEMINI_API_KEY },
        { contents: [{ role: 'user', parts: [{ text: prompt }] }] });
      return data.candidates?.[0]?.content?.parts?.filter((p) => !p.thought).map((p) => p.text || '').join('').trim();
    };
  }
  if (kind === 'ollama') {
    return async (prompt) => {
      const base = env.OLLAMA_URL || 'http://127.0.0.1:11434';
      const data = await postJson(fetcher, `${base}/api/generate`, {},
        { model: env.OLLAMA_MODEL || 'qwen2.5:7b', prompt, stream: false });
      return String(data.response || '').trim();
    };
  }
  return null;
}

function cliProvider(name, env) {
  const spec = CLI_AGENTS[name];
  const file = spec && findExecutable(name, env);
  if (!file) return null;
  return (prompt) => runCli(file, spec.args(prompt), prompt, { env, stdin: spec.stdin });
}

/**
 * Returns { mode, kind, label, explicit, answer(prompt) } where answer is null for
 * the deterministic local engine. FINANCE_AGENT_BACKEND accepts:
 * auto (default) | local | claude | codex | gemini | agy | openai | anthropic | gemini-api | ollama
 */
export function createProvider(env = process.env, fetcher = globalThis.fetch) {
  const requested = String(env.FINANCE_AGENT_BACKEND || 'auto').trim().toLowerCase();
  const local = { mode: 'local', kind: 'local', label: 'Local engine', explicit: requested === 'local', answer: null };
  if (requested === 'local') return local;

  if (env.FINANCE_AGENT_CMD?.trim() && (requested === 'auto' || requested === 'custom')) {
    const cmd = env.FINANCE_AGENT_CMD.trim();
    return { mode: 'cli', kind: 'custom', label: 'CLI agent', explicit: requested === 'custom', answer: (prompt) => runCli(cmd, [], prompt, { env, shell: true }) };
  }

  if (requested !== 'auto') {
    if (CLI_AGENTS[requested]) {
      const answer = cliProvider(requested, env);
      return answer
        ? { mode: 'cli', kind: requested, label: CLI_AGENTS[requested].label, explicit: true, answer }
        : { ...local, label: `Local engine (${CLI_AGENTS[requested].label} not found)` };
    }
    const kind = requested === 'gemini_api' ? 'gemini-api' : requested;
    const answer = apiProvider(kind, env, fetcher);
    return answer
      ? { mode: kind === 'ollama' ? 'local-model' : 'api', kind, label: API_LABELS[kind] || kind, explicit: true, answer }
      : { ...local, label: 'Local engine (no API key set)' };
  }

  for (const kind of ['openai', 'anthropic', 'gemini-api']) {
    const answer = apiProvider(kind, env, fetcher);
    if (answer) return { mode: 'api', kind, label: API_LABELS[kind], explicit: false, answer };
  }
  if (env.FINANCE_AGENT_AUTO_CLI !== '0') {
    for (const name of Object.keys(CLI_AGENTS)) {
      const answer = cliProvider(name, env);
      if (answer) return { mode: 'cli', kind: name, label: CLI_AGENTS[name].label, explicit: false, answer };
    }
  }
  return local;
}
