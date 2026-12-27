// X4: one JSON output mode — stable key ordering helper + CLI audit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalize, stableStringify, stableJsonLine, emitJson, wantsJson, splitJsonFlag,
} from '../harness/cli/json-output.mjs';
import {
  hasSortedKeys, keyStructure, auditJsonOutput, auditCliJsonOutputs, cmdJsonAudit,
} from '../harness/cli/json-audit.mjs';

test('stableStringify sorts keys recursively, including nested objects in arrays', () => {
  const value = {
    z: { b: 1, a: [{ d: 4, c: 3 }, { y: 2, x: 1 }] },
    a: 'first',
    m: [{ n: [{ q: 1, p: 2 }] }],
  };
  const text = stableStringify(value);
  assert.equal(text, [
    '{',
    '  "a": "first",',
    '  "m": [',
    '    {',
    '      "n": [',
    '        {',
    '          "p": 2,',
    '          "q": 1',
    '        }',
    '      ]',
    '    }',
    '  ],',
    '  "z": {',
    '    "a": [',
    '      {',
    '        "c": 3,',
    '        "d": 4',
    '      },',
    '      {',
    '        "x": 1,',
    '        "y": 2',
    '      }',
    '    ],',
    '    "b": 1',
    '  }',
    '}',
  ].join('\n'));
  assert.ok(hasSortedKeys(JSON.parse(text)));
});

test('stableStringify is identical regardless of insertion order', () => {
  const a = { b: 1, a: { d: 2, c: 3 }, list: [{ z: 1, y: 2 }] };
  const b = { list: [{ y: 2, z: 1 }], a: { c: 3, d: 2 }, b: 1 };
  assert.equal(stableStringify(a), stableStringify(b));
});

test('array order is preserved and not sorted', () => {
  const value = { items: ['z', 'a', 'm'] };
  assert.deepEqual(JSON.parse(stableStringify(value)), { items: ['z', 'a', 'm'] });
});

test('JSON value semantics hold: undefined object props dropped, array gaps become null', () => {
  const value = { keep: 1, drop: undefined, arr: [1, undefined, 3] };
  assert.equal(stableStringify(value, 0), '{"arr":[1,null,3],"keep":1}');
});

test('circular structures throw instead of hanging', () => {
  const value = { a: 1 };
  value.self = value;
  assert.throws(() => stableStringify(value), /circular/i);
});

test('stableJsonLine is compact, single-line, newline-terminated', () => {
  const line = stableJsonLine({ b: 2, a: 1 });
  assert.equal(line, '{"a":1,"b":2}\n');
  assert.equal(line.trimEnd().includes('\n'), false);
});

test('emitJson writes stable pretty JSON through the supplied writer', () => {
  const chunks = [];
  emitJson({ z: 1, a: 2 }, { write: (s) => chunks.push(s) });
  assert.equal(chunks.join(''), '{\n  "a": 2,\n  "z": 1\n}\n');
});

test('--json flag helpers recognize --json and --json=...', () => {
  assert.equal(wantsJson(['done', 'verify', '--json']), true);
  assert.equal(wantsJson(['--json=1']), true);
  assert.equal(wantsJson(['done', 'verify']), false);
  assert.deepEqual(splitJsonFlag(['--json', '--only', 'lint']), { json: true, rest: ['--only', 'lint'] });
  assert.deepEqual(splitJsonFlag(['status']), { json: false, rest: ['status'] });
});

test('auditJsonOutput accepts sorted JSON and rejects invalid, primitive and unsorted reports', () => {
  const good = auditJsonOutput(stableStringify({ b: { d: 1, c: 2 }, a: [3] }));
  assert.equal(good.ok, true);
  assert.equal(good.sortedKeys, true);
  assert.equal(good.canonical, true);

  const unsorted = auditJsonOutput('{"b":1,"a":2}');
  assert.equal(unsorted.ok, true);
  assert.equal(unsorted.sortedKeys, false);

  const bad = auditJsonOutput('{oops');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /invalid JSON/);

  const scalar = auditJsonOutput('42');
  assert.equal(scalar.ok, false);
  assert.match(scalar.error, /object or array/);
});

test('keyStructure ignores values but tracks keys and array shapes', () => {
  assert.deepEqual(keyStructure({ b: 1, a: ['x', { d: 2, c: 3 }] }), { b: 'number', a: ['string', { d: 'number', c: 'number' }] });
});

function fakeRunner(handler) {
  return (args, env) => handler(args.join(' '), env);
}

test('auditCliJsonOutputs passes on deterministic, sorted JSON output', () => {
  const runner = fakeRunner(() => ({ status: 0, stdout: stableStringify({ b: 2, a: 1 }), stderr: '' }));
  const report = auditCliJsonOutputs({ runner, commands: [['demo', '--json']] });
  assert.equal(report.ok, true);
  assert.equal(report.canonical, true);
  assert.equal(report.commands[0].stableOrder, true);
  assert.equal(report.commands[0].sortedKeys, true);
  assert.equal(report.schema, 'steroids.json-audit.v1');
});

test('auditCliJsonOutputs fails on invalid JSON, non-zero exit or unstable key order', () => {
  const invalid = auditCliJsonOutputs({
    runner: fakeRunner(() => ({ status: 0, stdout: 'not json', stderr: '' })),
    commands: [['bad']],
  });
  assert.equal(invalid.ok, false);
  assert.match(invalid.commands[0].problems[0], /invalid JSON/);

  const exit = auditCliJsonOutputs({
    runner: fakeRunner(() => ({ status: 2, stdout: '{}', stderr: 'nope' })),
    commands: [['bad']],
  });
  assert.equal(exit.ok, false);
  assert.match(exit.commands[0].problems[0], /exit 2/);

  let call = 0;
  const unstable = auditCliJsonOutputs({
    runner: fakeRunner(() => ({ status: 0, stdout: call++ === 0 ? '{"a":1,"b":2}' : '{"b":2,"a":1}', stderr: '' })),
    commands: [['flappy']],
  });
  assert.equal(unstable.ok, false);
  assert.ok(unstable.commands[0].problems.includes('key order changed between runs'));
});

test('cmdJsonAudit prints a report and returns non-zero on failure', async () => {
  const okReport = await cmdJsonAudit([], {
    runner: fakeRunner(() => ({ status: 0, stdout: stableStringify({ a: 1 }), stderr: '' })),
  });
  assert.equal(okReport, 0);
  const bad = await cmdJsonAudit(['--json'], {
    runner: fakeRunner(() => ({ status: 1, stdout: '', stderr: 'boom' })),
  });
  assert.equal(bad, 1);
});

test('real CLI JSON commands are parseable and keep stable key order across runs', () => {
  const report = auditCliJsonOutputs({
    commands: [
      ['mcp:capabilities'],
      ['tools', 'stats'],
      ['rag', 'maxsim', '--query', '[[1,0]]', '--doc', '[[1,0]]'],
    ],
  });
  assert.equal(report.ok, true, JSON.stringify(report.commands, null, 2));
  for (const row of report.commands) assert.equal(row.stableOrder, true, row.command);
});
