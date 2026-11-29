#!/usr/bin/env node
// CLI 薄封装：实际实现由 tsc 编译到 dist/index.js。
// node:sqlite 在 Node 22 仍为实验特性，需要显式开关；Node 24+ 可省略。
const { emitWarning } = process;
process.emitWarning = (warning, ...rest) => {
  const msg = typeof warning === 'string' ? warning : warning?.toString?.() ?? '';
  if (msg.includes('SQLite is an experimental feature')) return;
  return emitWarning.call(process, warning, ...rest);
};
process.env.NODE_NO_WARNINGS = '1';
require('../dist/index.js');
