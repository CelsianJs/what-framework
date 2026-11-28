// @react-pdf/renderer's renderToBuffer: a document whose text, from state
// and from a list, is in the PDF it writes.
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import React, { useState } from 'react';
import { Document, Page, Text, View, renderToBuffer } from '@react-pdf/renderer';

const h = React.createElement;

// The text a PDF shows: its content streams inflated, the strings of their
// text operators read back (react-pdf writes each glyph run as hex).
function pdfText(buffer) {
  const raw = buffer.toString('latin1');
  let text = '';
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let content;
    try { content = inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1'); } catch { continue; }
    for (const run of content.matchAll(/<([0-9a-fA-F]+)>|\(((?:\\.|[^\\)])*)\)/g)) {
      if (run[1] !== undefined) {
        const hex = run[1];
        for (let i = 0; i < hex.length; i += 2) text += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      } else text += run[2];
    }
    text += '\n';
  }
  return text;
}

function Title() {
  const [title] = useState('Quarterly report');
  return h(Text, null, title);
}

function Report({ rows }) {
  return h(Document, { title: 'what-react' },
    h(Page, { size: 'A4' },
      h(View, null, h(Title), rows.map((row) => h(Text, { key: row }, `Row ${row}`)))));
}

export async function run(check) {
  await check('@react-pdf/renderer renderToBuffer', async () => {
    const buffer = await renderToBuffer(h(Report, { rows: ['alpha', 'beta'] }));
    assert.equal(buffer.subarray(0, 5).toString(), '%PDF-');
    const text = pdfText(buffer);
    for (const expected of ['Quarterly report', 'Row alpha', 'Row beta']) {
      assert.ok(text.replace(/\s+/g, ' ').includes(expected) || text.includes(expected), `${expected} in the PDF text: ${JSON.stringify(text.slice(0, 300))}`);
    }
  });
}
