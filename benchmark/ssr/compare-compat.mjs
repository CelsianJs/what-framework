import { loadavg } from 'node:os';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { buildCards, buildRows, SELECTED_ID } from './shared/data.mjs';

const candidates = await Promise.all(['react', 'what-react'].map(async (name) => ({
  name,
  plain: await import(`./dist/${name}.plain.mjs`),
  hydratable: await import(`./dist/${name}.hydratable.mjs`),
})));
const samples = Number(process.argv[2] ?? 30);
if (!Number.isSafeInteger(samples) || samples < 1) throw new Error('Supply a positive integer sample count.');
const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
console.log({ node: process.version, samples, load: loadavg(), string: "wall / CPU ms", pipeable: "first / done ms" });

for (const size of [1000, 10000, 200]) {
  const cards = size === 200;
  const data = cards ? buildCards(size) : buildRows(size);
  for (const mode of ['hydratable', 'plain', 'pipeable']) {
    const observations = [[], []];
    for (let i = -10; i < samples; i++) {
      for (const j of (i % 2 === 0 ? [0, 1] : [1, 0])) {
        const candidate = candidates[j];
        if (mode === 'pipeable') {
          let first;
          const sink = new Writable({ write(_chunk, _encoding, callback) { first ??= performance.now(); callback(); } });
          const done = finished(sink);
          const start = performance.now();
          if (cards) candidate.hydratable.streamCards(data, sink);
          else candidate.hydratable.stream(data, SELECTED_ID, sink);
          await done;
          if (i >= 0) observations[j].push([first - start, performance.now() - start]);
        } else {
          const bundle = candidate[mode];
          const cpu = process.cpuUsage();
          const start = performance.now();
          Buffer.from(cards ? bundle.renderCards(data) : bundle.renderString(data, SELECTED_ID));
          if (i >= 0) {
            const elapsed = performance.now() - start;
            const usage = process.cpuUsage(cpu);
            observations[j].push([elapsed, (usage.user + usage.system) / 1000]);
          }
        }
      }
    }
    console.log(size, mode, candidates.map(({ name }, i) => [name, observations[i][0].map((_, j) => median(observations[i].map((row) => row[j])).toFixed(3))]));
  }
}
