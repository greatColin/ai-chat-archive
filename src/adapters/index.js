import hermes from './hermes.js';
import dsh from './dsh.js';
import claudeCode from './claude-code.js';
import pi from './pi.js';
import codex from './codex.js';
import opencode from './opencode.js';
import gemini from './gemini.js';
import copilot from './copilot.js';
import cursor from './cursor.js';
import cline from './cline.js';
import roocode from './roocode.js';
import kilocode from './kilocode.js';
import kiro from './kiro.js';
import amp from './amp.js';
import goose from './goose.js';
import grok from './grok.js';
import kimi from './kimi.js';
import qwen from './qwen.js';
import zed from './zed.js';
import droid from './droid.js';

/** All 20 supported sources (tier 1 first, then tier 2). */
export const adapters = [
  hermes, dsh, claudeCode, pi,
  codex, opencode, gemini, copilot, cursor, cline, roocode, kilocode, kiro, amp, goose, grok, kimi, qwen, zed, droid,
];

export const adapterById = new Map(adapters.map((a) => [a.id, a]));
export default adapters;
