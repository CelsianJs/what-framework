// The packages whose root is a program (a bin) type a TypeScript import too:
// what-framework-cli gives the helpers its commands are built from, and the
// MCP servers' roots give no values. Without declarations each import was a
// TS7016 under `strict`.
import * as builder from 'what-framework-cli';
import { minifyJS, safePath, hostAllowance } from 'what-framework-cli';
import * as devtools from 'what-devtools-mcp';
import * as legacy from 'what-mcp';

const minified: string = minifyJS('const a = 1; // tail', false);
const served: string | null = safePath('/srv/app', '/index.html');
const allowed: boolean = hostAllowance('localhost', { allowedHosts: ['example.test'] })('example.test');

export { builder, devtools, legacy, minified, served, allowed };
