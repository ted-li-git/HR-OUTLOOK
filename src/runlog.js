const fs = require('fs');
const path = require('path');

const LEVELS = { info: 'INFO', warn: 'WARNING', warning: 'WARNING', error: 'ERROR' };
const MAX_SIZE = 10 * 1024 * 1024;

let logFile = null;
let enabled = false;

function timestamp() {
  const now = new Date();
  const pad = (value, length = 2) => String(value).padStart(length, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
}

function rotateIfNeeded(incomingBytes) {
  try {
    if (!fs.existsSync(logFile)) return;
    const size = fs.statSync(logFile).size;
    if (size + incomingBytes <= MAX_SIZE) return;
    fs.renameSync(logFile, `${logFile}.old`);
  } catch (err) {
    // 轮转失败不影响应用运行
  }
}

/** 直接落盘一行，不判断开关，供开启/关闭提示使用 */
function writeLine(type, message) {
  if (!logFile) return;
  try {
    const line = `[${timestamp()}] [${LEVELS[type] || 'INFO'}] ${String(message)}\n`;
    rotateIfNeeded(Buffer.byteLength(line, 'utf8'));
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, line, 'utf8');
  } catch (err) {
    // 日志写入失败不应影响应用运行
  }
}

function setup({ file, on }) {
  const nextEnabled = Boolean(on) && Boolean(file);
  const wasEnabled = enabled;
  // 关闭提示写入旧文件，避免在未开启调试时创建日志文件
  if (wasEnabled && !nextEnabled) writeLine('info', '调试模式已关闭，停止记录运行日志');
  logFile = file || null;
  enabled = nextEnabled;
  if (!wasEnabled && enabled) writeLine('info', '调试模式已开启，开始记录完整运行日志');
}

function write(type, message) {
  if (!enabled) return;
  writeLine(type, message);
}

module.exports = {
  setup,
  write,
  getFile: () => logFile,
  isEnabled: () => enabled
};
