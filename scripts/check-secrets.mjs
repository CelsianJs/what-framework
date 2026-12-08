#!/usr/bin/env node
// Static secret scanner over tracked repository files.
// Detects high-confidence leaked credentials (AWS keys, GitHub tokens, npm
// tokens, API keys, private key blocks) without external binaries so CI and
// local release gates can run it deterministically on every checkout.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svg',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.pdf', '.zip', '.tgz', '.gz', '.node', '.wasm', '.so', '.dylib', '.dll',
]);

export const SECRET_RULES = [
  { id: 'aws-access-key', description: 'AWS Access Key ID', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'github-token', description: 'GitHub Personal Access Token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/ },
  { id: 'github-fine-grained-token', description: 'GitHub Fine-Grained Token', pattern: /\bgithub_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}\b/ },
  { id: 'npm-token', description: 'npm Access Token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { id: 'slack-token', description: 'Slack Token', pattern: /\bxox[baprs]-[0-9]{10,13}-[0-9]{10,13}-[A-Za-z0-9]{24,}\b/ },
  { id: 'stripe-live-key', description: 'Stripe Live Secret Key', pattern: /\bsk_live_[0-9a-zA-Z]{24,}\b/ },
  { id: 'anthropic-key', description: 'Anthropic API Key', pattern: /\bsk-ant-api03-[A-Za-z0-9_-]{32,}\b/ },
  { id: 'openai-key', description: 'OpenAI API Key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{48,}\b/ },
  { id: 'private-key', description: 'PEM Private Key', pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
];

export function scanText(content, filePath = '<input>') {
  const findings = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes('secret-scan-ignore')) continue;
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(line)) {
        findings.push({ file: filePath, line: i + 1, rule: rule.id, description: rule.description });
      }
    }
  }
  return findings;
}

export function scanRepo(repoRoot = root) {
  const tracked = execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);

  const findings = [];
  for (const rel of tracked) {
    if (rel === 'scripts/check-secrets.mjs') continue;
    const dot = rel.lastIndexOf('.');
    if (dot !== -1 && BINARY_EXTENSIONS.has(rel.slice(dot).toLowerCase())) continue;
    let content;
    try {
      content = readFileSync(resolve(repoRoot, rel), 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\0')) continue;
    findings.push(...scanText(content, rel));
  }
  return { filesScanned: tracked.length, findings };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { filesScanned, findings } = scanRepo(root);
  if (findings.length > 0) {
    console.error(`[check-secrets] FAIL: found ${findings.length} potential secret(s):`);
    for (const f of findings) {
      console.error(`  - ${f.file}:${f.line} [${f.rule}] ${f.description}`);
    }
    process.exit(1);
  }
  console.log(`[check-secrets] OK: ${filesScanned} tracked files scanned, 0 secrets found.`);
}
