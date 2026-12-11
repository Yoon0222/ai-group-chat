// 멀티 AI 단톡방 서버 — 외부 패키지 없이 Node만으로 동작
// Claude는 Claude Code(claude -p), GPT는 Codex CLI(codex exec)를 통해
// 각자의 구독 로그인으로 호출한다.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const PORT = Number(process.env.PORT || 8787);
const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const WORK = path.join(DATA, 'work'); // AI CLI들이 실행되는 빈 폴더
const PUBLIC = path.join(ROOT, 'public');
const CALL_TIMEOUT_MS = 4 * 60 * 1000;
const HISTORY_LIMIT = 40; // AI에게 넘기는 최근 메시지 수

fs.mkdirSync(WORK, { recursive: true });
fs.mkdirSync(path.join(DATA, 'history'), { recursive: true });

// ---------- 설정 / 접속 토큰 ----------
const configFile = path.join(DATA, 'config.json');
let config = {};
try { config = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch {}
if (!config.token) {
  config.token = crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
}

// ---------- 참가자 ----------
const AGENTS = {
  claude: { name: 'Claude', maker: 'Anthropic', call: callClaude },
  gpt: { name: 'GPT', maker: 'OpenAI', call: callGPT },
  // muse: 공개 API가 생기면 여기에 추가
};

// ---------- 대화 저장 ----------
const chatFile = path.join(DATA, 'chat.json');
let chat = [];
try { chat = JSON.parse(fs.readFileSync(chatFile, 'utf8')); } catch {}
function saveChat() { fs.writeFileSync(chatFile, JSON.stringify(chat, null, 2)); }
function addMessage(from, text, extra = {}) {
  const msg = { id: crypto.randomUUID(), from, text, at: Date.now(), ...extra };
  chat.push(msg);
  saveChat();
  broadcast({ type: 'message', message: msg });
  return msg;
}

// ---------- 실시간 이벤트 (SSE) ----------
const clients = new Set();
function broadcast(ev) {
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) res.write(line);
}

// ---------- 프롬프트 ----------
function label(from) { return from === 'user' ? '사용자' : (AGENTS[from]?.name || from); }

function buildPrompt(agentId) {
  const me = AGENTS[agentId];
  const others = Object.entries(AGENTS).filter(([id]) => id !== agentId)
    .map(([, a]) => `${a.name}(${a.maker})`).join(', ');
  const recent = chat.filter(m => !m.error).slice(-HISTORY_LIMIT)
    .map(m => `[${label(m.from)}]\n${m.text}`).join('\n\n');
  return [
    `너는 ${me.name}(${me.maker})이다. 지금 단체 채팅방에 있다. 참가자: 사용자, ${others}, 그리고 너.`,
    '규칙:',
    `- ${me.name} 본인으로서 이번 차례에 한 번만 말한다. 다른 참가자의 대사를 대신 쓰지 않는다.`,
    '- 앞선 AI의 발언이 있으면 이름을 불러 동의, 반박, 보완하며 대화를 자연스럽게 이어간다. 같은 말을 반복하지 않는다.',
    '- 사용자가 쓴 언어로 답한다. 채팅답게 간결하게 쓰되, 필요하면 자세히 쓴다.',
    '- 이름표 없이 본문만 출력한다. 파일, 명령어 같은 도구는 쓰지 말고 바로 답한다.',
    '',
    '--- 대화 기록 ---',
    recent,
    '--- 끝 ---',
    '',
    `이제 ${me.name}의 차례다.`,
  ].join('\n');
}

// ---------- CLI 실행 ----------
const running = new Set();

function cleanEnv() {
  const env = { ...process.env };
  delete env.CLAUDECODE; // Claude Code 안에서 띄웠을 때의 중첩 실행 차단 해제용
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

function run(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: WORK, env: cleanEnv(), shell: process.platform === 'win32', windowsHide: true });
    running.add(child);
    let out = '', err = '';
    const timer = setTimeout(() => { killTree(child); reject(new Error('응답 시간이 초과됐어요.')); }, CALL_TIMEOUT_MS);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); running.delete(child); reject(e); });
    child.on('close', code => {
      clearTimeout(timer); running.delete(child);
      if (child.killedByUser) return reject(new Error('중지됨'));
      if (code !== 0) return reject(new Error((err || out).trim().slice(-800) || `종료 코드 ${code}`));
      resolve(out);
    });
    child.stdin.end(input, 'utf8');
  });
}

function killTree(child) {
  child.killedByUser = true;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  else child.kill('SIGTERM');
}

async function callClaude(prompt) {
  let out;
  try {
    out = await run('claude', ['-p', '--output-format', 'json', '--tools', '""', '--no-session-persistence'], prompt);
  } catch (e) {
    // 실패해도 JSON 결과가 오면 그 안의 메시지를 보여준다
    const m = /"result":"((?:[^"\\]|\\.)*)"/.exec(e.message);
    const msg = m ? JSON.parse(`"${m[1]}"`) : e.message;
    if (/authenticat|401|log ?in/i.test(msg)) throw new Error('Claude 로그인이 만료됐어요. 터미널에서 claude 를 실행하고 /login 으로 다시 로그인하세요.');
    throw new Error(msg);
  }
  const json = JSON.parse(out.slice(out.indexOf('{')));
  if (json.is_error) throw new Error(json.result || 'Claude 오류');
  return String(json.result || '').trim();
}

async function callGPT(prompt) {
  const file = path.join(os.tmpdir(), `gpt-${crypto.randomUUID()}.txt`);
  await run('codex', ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '--color', 'never', '-o', `"${file}"`, '-'], prompt);
  try { return fs.readFileSync(file, 'utf8').trim(); }
  finally { fs.rm(file, { force: true }, () => {}); }
}

// ---------- 대화 진행 ----------
let busy = false;
let stopRequested = false;

async function runTurn({ active, rounds }) {
  busy = true; stopRequested = false;
  broadcast({ type: 'busy', busy: true });
  try {
    for (let r = 0; r < rounds && !stopRequested; r++) {
      for (const id of active) {
        if (stopRequested) break;
        broadcast({ type: 'typing', agent: id });
        try {
          const text = await AGENTS[id].call(buildPrompt(id));
          addMessage(id, text || '(빈 답변)');
        } catch (e) {
          if (stopRequested) break;
          addMessage(id, `오류: ${e.message}`, { error: true });
        }
      }
    }
  } finally {
    busy = false;
    broadcast({ type: 'typing', agent: null });
    broadcast({ type: 'busy', busy: false });
  }
}

// @claude / @gpt 멘션이 있으면 그 AI만 답한다
function mentioned(text) {
  const found = [];
  for (const [id, a] of Object.entries(AGENTS)) {
    const re = new RegExp(`@(${id}|${a.name})\\b`, 'i');
    if (re.test(text)) found.push(id);
  }
  return found;
}

// ---------- HTTP ----------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', d => { b += d; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const MIME = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    const token = req.headers['x-token'] || url.searchParams.get('token');
    if (token !== config.token) return send(res, 401, { error: '접속 토큰이 올바르지 않아요.' });

    if (url.pathname === '/api/ping') return send(res, 200, { ok: true });
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify({ type: 'init', chat, busy, agents: Object.fromEntries(Object.entries(AGENTS).map(([k, a]) => [k, { name: a.name, maker: a.maker }])) })}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/send') {
      if (busy) return send(res, 409, { error: 'AI들이 아직 답하는 중이에요.' });
      const body = await readBody(req).catch(() => null);
      const text = String(body?.text || '').trim();
      if (!text) return send(res, 400, { error: '빈 메시지' });
      let active = (body.active || []).filter(id => AGENTS[id]);
      let rounds = Math.min(Math.max(parseInt(body.rounds) || 1, 1), 5);
      const m = mentioned(text);
      if (m.length) { active = m; rounds = 1; }
      addMessage('user', text);
      if (active.length) runTurn({ active, rounds });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/continue') {
      if (busy) return send(res, 409, { error: 'AI들이 아직 답하는 중이에요.' });
      const body = await readBody(req).catch(() => ({}));
      const active = (body.active || []).filter(id => AGENTS[id]);
      if (!active.length) return send(res, 400, { error: '켜진 AI가 없어요.' });
      runTurn({ active, rounds: Math.min(Math.max(parseInt(body.rounds) || 1, 1), 5) });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      stopRequested = true;
      for (const c of running) killTree(c);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/new') {
      if (busy) return send(res, 409, { error: '답변이 끝난 뒤에 새 대화를 시작하세요.' });
      if (chat.length) fs.writeFileSync(path.join(DATA, 'history', `${Date.now()}.json`), JSON.stringify(chat, null, 2));
      chat = []; saveChat();
      broadcast({ type: 'reset' });
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'not found' });
  }

  // 정적 파일
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const addrs = Object.values(os.networkInterfaces()).flat()
    .filter(a => a && a.family === 'IPv4' && !a.internal).map(a => a.address);
  console.log('\n멀티 AI 단톡방이 켜졌어요.\n');
  console.log(`  이 PC에서:   http://localhost:${PORT}/?token=${config.token}`);
  for (const a of addrs) console.log(`  폰/다른 기기: http://${a}:${PORT}/?token=${config.token}`);
  console.log('\n  토큰이 들어간 주소는 다른 사람에게 알려주지 마세요.\n');
});
