// The devtools bridge's WebSocket port when WHAT_MCP_PORT or a `port` option
// names none; pairing listens on the next port. It was 9229, the port of
// `node --inspect`, so a process being debugged kept the bridge from starting.
// 9428 spells WHAT on a phone keypad.
export const DEFAULT_BRIDGE_PORT = 9428;
